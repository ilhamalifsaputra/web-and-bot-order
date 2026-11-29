import { emailTransaction, enqueueOrderTransitionEmails } from "./emailEvents";
/**
 * Centralized Order.status transition helper + the append-only
 * OrderStatusHistory audit trail it writes alongside every move.
 *
 * This table only encodes whether a FROM->TO shape is structurally sensible
 * (e.g. nothing leaves a terminal state). Finer business rules — like "a
 * customer can't self-cancel once payment proof is under review" — stay in
 * the calling crud function, checked BEFORE it calls transitionOrderStatus,
 * so this helper stays a dumb, reusable state machine rather than a place
 * where every caller's policy accumulates.
 *
 * PAYMENT_DETECTED/CONFIRMING/CONFIRMED are written ONLY by the Bybit BSC
 * deposit poller (bybitBscDeposit.ts) and confirmation tracker
 * (bybitBscConfirmationTracker.ts) — every other payment method's deliver
 * functions never pass those as `to`.
 */
import { OrderKind, OrderStatus } from "@app/core/enums";
import { ValidationError } from "@app/core/errors";
import { Decimal } from "@app/core/money";
import { expectedTokopayCharge } from "@app/core/payments/tokopayCharge";
import type { PrismaClient, Tx } from "../client";
import type { Db } from "./_types";
import { enqueueNotificationSafely } from "./notificationIsolation";
import { wakeFulfillmentMessage, ensureFulfillmentMessage } from "./fulfillmentMessages";

/** Statuses after which the buyer's Telegram progress message shows its last text. */
const FINAL_ORDER_STATUSES: ReadonlySet<string> = new Set([
  OrderStatus.DELIVERED,
  OrderStatus.PARTIALLY_DELIVERED,
  OrderStatus.CANCELLED,
  OrderStatus.REJECTED,
  OrderStatus.REFUNDED,
  OrderStatus.FAILED,
  OrderStatus.UNDERPAID,
]);

export const LEGAL_TRANSITIONS: Record<string, readonly string[]> = {
  [OrderStatus.PENDING_PAYMENT]: [
    OrderStatus.PAYMENT_DETECTED,
    OrderStatus.PENDING_VERIFICATION,
    OrderStatus.PAID,
    OrderStatus.UNDERPAID,
    OrderStatus.CANCELLED,
    OrderStatus.REJECTED,
    OrderStatus.FAILED,
  ],
  // The PENDING_PAYMENT edge on the three on-chain milestones below is a
  // WALLET_TOPUP-only edge (WALLET_TOPUP_ONLY_TRANSITIONS): a Bybit BSC top-up
  // is normalized back to PENDING_PAYMENT right before settleWalletTopup
  // claims it (settleClaimedBybitBscDeposit, bybit_bsc_deposit.ts).
  [OrderStatus.PAYMENT_DETECTED]: [
    OrderStatus.CONFIRMING,
    OrderStatus.PENDING_VERIFICATION,
    OrderStatus.CANCELLED,
    OrderStatus.FAILED,
    OrderStatus.PENDING_PAYMENT,
  ],
  [OrderStatus.CONFIRMING]: [
    OrderStatus.CONFIRMED,
    OrderStatus.PENDING_VERIFICATION,
    OrderStatus.CANCELLED,
    OrderStatus.FAILED,
    OrderStatus.PENDING_PAYMENT,
  ],
  [OrderStatus.CONFIRMED]: [
    OrderStatus.PENDING_VERIFICATION,
    OrderStatus.CANCELLED,
    OrderStatus.FAILED,
    OrderStatus.PENDING_PAYMENT,
  ],
  [OrderStatus.PENDING_VERIFICATION]: [
    OrderStatus.DELIVERED,
    // Manual-delivery SKUs branch here (settlePaidOrder): payment is confirmed
    // but the order awaits hand-fulfilment instead of an instant stock deliver.
    OrderStatus.PROCESSING,
    OrderStatus.REJECTED,
    OrderStatus.CANCELLED,
    OrderStatus.FAILED,
    // Legal in shape only — nothing reaches it yet. `recomputeOrderStatus`
    // (orders.ts) is the sole writer, and it can only derive
    // PARTIALLY_DELIVERED from an order whose items ended with a split
    // outcome, which no current code path can produce. Listed so the future
    // plan that does produce one is not blocked by this table. See
    // OrderStatus.PARTIALLY_DELIVERED in @app/core/enums.
    OrderStatus.PARTIALLY_DELIVERED,
  ],
  // Manual fulfilment queue: an admin either delivers the typed content
  // (fulfillManualOrder → DELIVERED) or rejects/cancels the order.
  [OrderStatus.PROCESSING]: [
    OrderStatus.DELIVERED,
    OrderStatus.REJECTED,
    OrderStatus.CANCELLED,
    OrderStatus.FAILED,
    // Same "shape-legal, unreachable today" note as above.
    OrderStatus.PARTIALLY_DELIVERED,
  ],
  // Legacy/transitional value — kept for any historical or edge writer.
  [OrderStatus.PAID]: [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.REFUNDED],
  [OrderStatus.UNDERPAID]: [
    OrderStatus.PENDING_VERIFICATION,
    OrderStatus.REFUNDED,
    OrderStatus.CANCELLED,
    // Only `reopenUnderpaidTokopayOrder` (tokopay.ts) takes this edge: a TokoPay
    // order flagged UNDERPAID whose live status later shows the full charge
    // paid goes back to PENDING_PAYMENT so the normal delivery path settles it.
    OrderStatus.PENDING_PAYMENT,
  ],
  // A delivered order is otherwise terminal, but it can still be refunded:
  // the buyer got the goods and the money is then given back (a dead account,
  // a goodwill refund). REFUNDED is the only outgoing edge — nothing un-delivers
  // an order. Added by the Financial Ledger milestone, which introduces
  // RefundExecution (the row that records an actual payout); before it, no code
  // path could pay a delivered order's buyer back, so the edge had no caller.
  [OrderStatus.DELIVERED]: [OrderStatus.REFUNDED],
  // Still terminal, unlike DELIVERED above: the order's lines have all reached
  // an outcome, some good and some not. What a buyer is owed for the failed
  // half is a partial-refund question — how much of a part-delivered order to
  // give back is a per-item calculation over RefundItem, not the whole-order
  // refund DELIVERED now allows — and that path has no caller yet, so the
  // outgoing edge stays unlisted until one exists.
  [OrderStatus.PARTIALLY_DELIVERED]: [],
  // Terminal for every order except a wallet top-up whose money arrived after
  // it was cancelled: settleWalletTopup credits it and claims CANCELLED ->
  // DELIVERED (see isLateSettleableWalletTopup, wallet_topup.ts). That edge is
  // WALLET_TOPUP-only (WALLET_TOPUP_ONLY_TRANSITIONS), so a cancelled PRODUCT
  // order — whose stock went back to the pool — still cannot be delivered.
  [OrderStatus.CANCELLED]: [OrderStatus.DELIVERED],
  // Terminal states — no outgoing transitions.
  [OrderStatus.REJECTED]: [],
  [OrderStatus.REFUNDED]: [],
  [OrderStatus.FAILED]: [OrderStatus.CANCELLED, OrderStatus.REFUNDED],
};

/**
 * Edges in LEGAL_TRANSITIONS that only a WALLET_TOPUP order may take.
 * `transitionOrderStatus` adds `kind = WALLET_TOPUP` to its atomic claim for
 * these, so the same shape on any other order fails exactly like a stale
 * caller does (`error.illegal_status_transition`, nothing written).
 */
export const WALLET_TOPUP_ONLY_TRANSITIONS: ReadonlySet<string> = new Set([
  `${OrderStatus.CANCELLED}->${OrderStatus.DELIVERED}`,
  `${OrderStatus.PAYMENT_DETECTED}->${OrderStatus.PENDING_PAYMENT}`,
  `${OrderStatus.CONFIRMING}->${OrderStatus.PENDING_PAYMENT}`,
  `${OrderStatus.CONFIRMED}->${OrderStatus.PENDING_PAYMENT}`,
]);

/**
 * Move an order from `from` to `to`: validates the shape against
 * LEGAL_TRANSITIONS, atomically claims the row (`updateMany` with the
 * expected current status in the WHERE clause — same pattern as
 * approveOrder's own claim) so a stale/duplicate caller fails safely instead
 * of overwriting an order that already moved on, then writes exactly one
 * OrderStatusHistory row in the same call.
 *
 * NOT used by approveOrder's own PENDING_VERIFICATION->DELIVERED claim
 * (packages/db/src/crud/orders.ts) — that keeps its own `updateMany` (it
 * also sets paidAt/deliveredAt in the same write, and the stock-allocation
 * race it guards against predates this helper) and just adds its own
 * `orderStatusHistory.create()` right after a successful claim instead of
 * routing through this function.
 *
 * Does NOT set paidAt/deliveredAt/firstDetectedAt/confirmedAt — those stay
 * the calling function's responsibility, since only it knows their exact
 * semantics (e.g. whether a timestamp should only be stamped the first time
 * a status is reached).
 */
export async function transitionOrderStatus(
  db: Db,
  args: { orderId: number; from: string; to: string; meta?: string | null },
): Promise<void> {
  if ("$transaction" in db) return emailTransaction(db, (tx) => transitionOrderStatus(tx, args));
  const { orderId, from, to, meta } = args;

  if (!LEGAL_TRANSITIONS[from]?.includes(to)) {
    throw new ValidationError("error.illegal_status_transition", { from, to });
  }

  const claim = await db.order.updateMany({
    where: {
      id: orderId,
      status: from,
      ...(WALLET_TOPUP_ONLY_TRANSITIONS.has(`${from}->${to}`) ? { kind: OrderKind.WALLET_TOPUP } : {}),
    },
    data: {
      status: to,
      ...(to === OrderStatus.UNDERPAID ? { paymentState: "UNDERPAID" } : {}),
      ...(to === OrderStatus.PAYMENT_DETECTED ? { paymentState: "PAYMENT_DETECTED" } : {}),
      ...(to === OrderStatus.CONFIRMING || to === OrderStatus.CONFIRMED ? { paymentState: "VERIFYING" } : {}),
    },
  });
  if (claim.count !== 1) {
    // Either the order doesn't exist, or its actual current status no
    // longer matches `from` (race/staleness) — same error either way, since
    // both mean "this transition cannot be applied as requested".
    throw new ValidationError("error.illegal_status_transition", { from, to });
  }

  await db.orderStatusHistory.create({
    data: { orderId, status: to, meta: meta ?? null },
  });
  // A failed email enqueue is logged and skipped; it must never undo the
  // status move (enqueueNotificationSafely explains the savepoint).
  await enqueueNotificationSafely(db, { orderId, notification: `order ${to} transition email` }, () =>
    enqueueOrderTransitionEmails(db, orderId, to, meta, from));
  // A final status ends the buyer's progress message promptly; a manual
  // order's static WAITING line is not polled, so this is what moves it on.
  if (FINAL_ORDER_STATUSES.has(to) || to === OrderStatus.PAYMENT_DETECTED || to === OrderStatus.CONFIRMING || to === OrderStatus.CONFIRMED || to === OrderStatus.PROCESSING) {
    await wakeFulfillmentMessage(db, orderId);
  }
}

/**
 * Like `transitionOrderStatus`, but a lost race (the order's actual status no
 * longer matches `from`) is a benign no-op instead of a thrown error.
 * For callers where "another poller already moved this order past this
 * point" is an expected, harmless outcome — e.g. the Bybit BSC deposit
 * poller and confirmation tracker both touching the same order on
 * independent timers — not a bug to surface. Returns whether the
 * transition actually applied.
 */
export async function tryTransitionOrderStatus(
  db: Db,
  args: { orderId: number; from: string; to: string; meta?: string | null },
): Promise<boolean> {
  try {
    await transitionOrderStatus(db, args);
    return true;
  } catch (e) {
    if (e instanceof ValidationError && e.key === "error.illegal_status_transition") return false;
    throw e;
  }
}

/** Persist actual provider intermediate evidence without inventing milestones
 * on rails which only report pending/success. Monotonic within one attempt.
 */
export async function recordProviderPaymentObservation(
  db: Db,
  args: { orderId: number; method: string; state: "PAYMENT_DETECTED" | "VERIFYING" },
): Promise<boolean> {
  const prior = args.state === "VERIFYING" ? ["WAITING_PAYMENT", "PAYMENT_DETECTED"] : ["WAITING_PAYMENT"];
  const result = await db.order.updateMany({
    where: { id: args.orderId, paymentMethod: args.method, status: OrderStatus.PENDING_PAYMENT,
      OR: [{ paymentState: null }, { paymentState: { in: prior } }] },
    data: { paymentState: args.state },
  });
  if (result.count === 1) {
    await ensureFulfillmentMessage(db, args.orderId);
    await wakeFulfillmentMessage(db, args.orderId);
  }
  return result.count === 1;
}

/**
 * Flag a QRIS/IDR order UNDERPAID (idempotent) — the shared counterpart of
 * the three crypto rails' own `markUnderpaid`/`markUnderpaidBybit`/
 * `markUnderpaidBybitBsc` (packages/db/src/crud/binance_internal.ts and its
 * Bybit siblings), used by tokopayReconcile.ts, paydisiniReconcile.ts, and
 * nowpaymentsReconcile.ts.
 *
 * Unlike the crypto rails, which scan a blockchain and need a separate
 * per-gateway ledger table (`processed_binance_tx` etc.) to dedupe deposits
 * with no natural "already handled" marker, each of these three pollers
 * re-checks the SAME `order.id` every cycle via its gateway's
 * `checkTransaction`-equivalent — so the order's own status IS the natural
 * idempotency guard, and this function needs no ledger table to dedupe with.
 * The `tryTransitionOrderStatus` call below IS that guard: once the order has
 * left PENDING_PAYMENT (this call already flagged it, or a webhook/another
 * poller settled it first), it returns false and this function is a no-op —
 * exactly how the crypto rails already treat their own idempotent-`false`
 * case.
 *
 * It nevertheless writes one `QrisUnderpaidTx` row per applied flag, for a
 * different reason than dedup: the amount that actually arrived has to be
 * readable later. Every path that pays an underpaid buyer back what they sent
 * (`refundUnderpaidOrder`, `creditUnderpaidTopupAnyway`) resolves it through
 * `findUnderpaidReceived` (crud/orders.ts), which reads structured ledger
 * rows — so while the received amount lived only in the `adminNote` free text
 * below, a QRIS-flagged order read back as "received 0" and the buyer got
 * nothing. The row is written only on the applied path, never on the
 * idempotent no-op, so a poller re-checking the same order cannot append a
 * second, conflicting record of what arrived.
 *
 * The transition, the `adminNote` write and the ledger row run as one
 * `$transaction` so a crash or thrown error between them can never leave a
 * torn state, mirroring `markUnderpaid`'s own transaction shape.
 */
export async function markOrderUnderpaid(
  db: PrismaClient,
  args: { orderId: number; gateway: string; receivedAmount: Decimal.Value; expectedAmount: Decimal.Value },
): Promise<boolean> {
  let received: Decimal, expected: Decimal;
  try { received = new Decimal(args.receivedAmount); expected = new Decimal(args.expectedAmount); }
  catch { return false; }
  if (!received.isFinite() || !expected.isFinite() || !received.greaterThan(0) || !expected.greaterThan(received)) return false;
  const gateway = args.gateway.trim().toUpperCase();
  if (!["TOKOPAY", "PAYDISINI", "NOWPAYMENTS"].includes(gateway)) return false;
  return db.$transaction(async (tx: Tx) => {
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${args.orderId} FOR NO KEY UPDATE`;
    const order = await tx.order.findUnique({ where: { id: args.orderId }, select: { status: true, paymentMethod: true, currency: true, totalAmount: true, gatewayChargeAmount: true, paidAt: true, paymentState: true } });
    if (!order || order.status !== OrderStatus.PENDING_PAYMENT || order.paidAt || order.paymentState === "PAID" || order.paymentMethod !== gateway) return false;
    if (order.currency !== (gateway === "NOWPAYMENTS" ? "USDT" : "IDR")) return false;
    // Legacy callers recorded the base principal on TokoPay; current invoice
    // reconciliation records the fee-inclusive charge. Both demonstrate a
    // real shortfall, but an unrelated expected amount must never flag it.
    if (!expected.equals(order.totalAmount) && !(gateway === "TOKOPAY" && expected.equals(expectedTokopayCharge(order)))) return false;
    const applied = await tryTransitionOrderStatus(tx, {
      orderId: args.orderId,
      from: OrderStatus.PENDING_PAYMENT,
      to: OrderStatus.UNDERPAID,
      meta: `gateway=${args.gateway}`,
    });
    if (!applied) return false;

    await tx.order.update({
      where: { id: args.orderId },
      data: {
        adminNote: `[underpaid] received ${received.toString()} via ${args.gateway}, expected ${expected.toString()}`,
      },
    });
    await tx.qrisUnderpaidTx.create({
      data: {
        orderId: args.orderId,
        gateway: args.gateway,
        receivedAmount: received,
        expectedAmount: expected,
      },
    });
    return true;
  }, { timeout: 15000 });
}
