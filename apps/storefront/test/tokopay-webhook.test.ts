// TokoPay webhook (POST /pay/tokopay/callback) — mirrors paydisini-webhook.test.ts
// EXCEPT for one deliberate hardening difference: TokoPay's signature
// (md5(merchantId:secret:refId)) doesn't cover amount/status (see the ⚠
// ASSUMPTION note in packages/core/src/payments/tokopay.ts), so the route
// re-confirms "paid" + amount live against TokoPay's API (`checkTransaction`)
// before trusting the callback body — checkTransaction is mocked here since it
// does a real network fetch. Pattern: apps/storefront/test/paydisini-webhook.test.ts.
import "./setup-env"; // FIRST import — sets env before @app/* load
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@app/core/mailer", () => ({
  sendMail: vi.fn().mockResolvedValue(undefined),
}));

let mockCheckTransaction = vi.fn();
vi.mock("@app/core/payments/tokopay", async () => {
  const actual = await vi.importActual<typeof import("@app/core/payments/tokopay")>("@app/core/payments/tokopay");
  return {
    ...actual,
    checkTransaction: (...args: unknown[]) => mockCheckTransaction(...args),
  };
});

import type { FastifyInstance } from "fastify";
import { cleanupTestDb } from "./setup-env";
import {
  prisma,
  initDb,
  setSetting,
  deleteSetting,
  createCatalogProduct,
  createDenomination,
  triggerDigiflazzDispatch,
} from "@app/db";
import { routeOrderToDigiflazz } from "../../../tests/helpers/digiflazzRouting";
import { Decimal } from "@app/core/money";

// The instant Digiflazz dispatch is observed, not run: the webhook tests check
// that it is started for a PROCESSING settlement, not what Digiflazz answers.
vi.mock("@app/db", async (orig) => ({
  ...(await orig<typeof import("@app/db")>()),
  triggerDigiflazzDispatch: vi.fn(),
}));
import { buildApp } from "../src/server";

const MERCHANT_ID = "m-test-tokopay";
const SECRET = "s-test-tokopay";

async function enableTokopay() {
  await setSetting(prisma, "tokopay_merchant_id", MERCHANT_ID);
  await setSetting(prisma, "tokopay_secret", SECRET);
  await setSetting(prisma, "tokopay_default_channel", "QRIS");
}
async function disableTokopay() {
  await deleteSetting(prisma, "tokopay_merchant_id");
  await deleteSetting(prisma, "tokopay_secret");
  await deleteSetting(prisma, "tokopay_default_channel");
}

/** Build a callback payload + a REAL signature (md5(merchantId:secret:refId), per packages/core/src/payments/tokopay.ts). Deliberately does NOT cover amount/status. */
function signedPayload(args: { refId: string; amount: string; trxId?: string; status?: string }) {
  const signature = createHash("md5").update(`${MERCHANT_ID}:${SECRET}:${args.refId}`).digest("hex");
  return {
    ref_id: args.refId,
    trx_id: args.trxId ?? `TRX-${args.refId}`,
    nominal: args.amount,
    status: args.status ?? "success",
    signature,
  };
}

/** Default live-status stub: agrees with whatever the callback body claimed. */
function liveAgrees(args: { amount: string; trxId?: string; paid?: boolean }) {
  return {
    paid: args.paid ?? true,
    amount: new Decimal(args.amount),
    trxId: args.trxId ?? null,
  };
}

let app: FastifyInstance;
let userId: number;
let denomId: number;

beforeAll(async () => {
  await initDb();
  app = await buildApp();

  const cat = await prisma.category.create({
    data: { name: "TokopayCat", slug: "tokopay-cat", sortOrder: 1 },
  });
  const product = await createCatalogProduct(prisma, { categoryId: cat.id, name: "Webhook Test Product" });
  const denom = await createDenomination(prisma, {
    productId: product.id,
    name: "Webhook Test Product",
    type: "SHARED",
    durationLabel: "1 month",
    price: "50000",
  });
  denomId = denom.id;
  await prisma.stockItem.createMany({
    data: Array.from({ length: 10 }, () => ({
      productId: denom.id,
      credentials: "user@mail.com:pass",
      status: "AVAILABLE",
    })),
  });

  const user = await prisma.user.create({
    data: { telegramId: null, referralCode: "TPWH01" },
  });
  userId = user.id;

  await setSetting(prisma, "setup_completed", "true");
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  cleanupTestDb();
});

beforeEach(async () => {
  await enableTokopay();
  mockCheckTransaction = vi.fn();
  vi.mocked(triggerDigiflazzDispatch).mockReset();
});

/** Create a PENDING_PAYMENT TOKOPAY order directly (bypassing checkout/cart) for webhook-only tests.
 * `subtotalAmount` defaults to `totalAmount` (no discount); pass it explicitly to model a
 * discounted order (voucher/bulk) where the two diverge. */
async function createPendingTokopayOrder(orderCode: string, totalAmount: string, subtotalAmount?: string) {
  return prisma.order.create({
    data: {
      orderCode,
      userId,
      subtotalAmount: subtotalAmount ?? totalAmount,
      totalAmount,
      status: "PENDING_PAYMENT",
      currency: "IDR",
      paymentMethod: "TOKOPAY",
      items: {
        create: [{ productId: denomId, quantity: 1, unitPrice: totalAmount, warrantyDaysSnapshot: 0 }],
      },
    },
  });
}

/** Store the fee-inclusive total TokoPay reported for this order, exactly as
 * the pay page does when it creates the transaction (commitTokopayGateway). */
async function setGatewayCharge(orderId: number, amount: string) {
  await prisma.order.update({ where: { id: orderId }, data: { gatewayChargeAmount: amount } });
}

/** Store a TokoPay total of the order total + Rp25 (an arbitrary fee — the
 * route holds no formula of its own) and return it as the amount to pay. */
async function snapshotGatewayCharge(order: { id: number; totalAmount: Decimal.Value }): Promise<string> {
  const charge = new Decimal(order.totalAmount).plus(25).toString();
  await setGatewayCharge(order.id, charge);
  return charge;
}

describe("POST /pay/tokopay/callback", () => {
  it("403s when TokoPay is disabled (no creds configured)", async () => {
    await disableTokopay();
    const payload = signedPayload({ refId: "ORD-DISABLED", amount: "50000" });
    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ status: "disabled" });
  });

  it("403s on a bad signature (live status is never consulted)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/pay/tokopay/callback",
      payload: {
        ref_id: "ORD-BADSIG",
        trx_id: "TRX-BADSIG",
        nominal: "50000",
        status: "success",
        signature: "0000000000000000000000000000000",
      },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ status: "bad signature" });
    expect(mockCheckTransaction).not.toHaveBeenCalled();
  });

  it("happy path: delivers when the live status check confirms paid + matching amount (TokoPay's stored total)", async () => {
    const order = await createPendingTokopayOrder("ORD-TPHAPPY", "50000");
    const charge = await snapshotGatewayCharge(order);
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge, trxId: "TRX-HAPPY-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: charge, trxId: "TRX-HAPPY-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "delivered" });
    expect(mockCheckTransaction).toHaveBeenCalledTimes(1);

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("DELIVERED");

    const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-HAPPY-1" } });
    expect(ledger).not.toBeNull();
    expect(ledger!.outcome).toBe("matched");
    // Delivered from stock: nothing for Digiflazz to do.
    expect(triggerDigiflazzDispatch).not.toHaveBeenCalled();
  });

  it("starts the instant Digiflazz dispatch exactly once when the payment settles a Digiflazz order into PROCESSING", async () => {
    const order = await createPendingTokopayOrder("ORD-TPDIGIFLAZZ", "50000");
    await routeOrderToDigiflazz(prisma, order.id);
    const charge = await snapshotGatewayCharge(order);
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge, trxId: "TRX-DIGIFLAZZ-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: charge, trxId: "TRX-DIGIFLAZZ-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "processing" });

    expect((await prisma.order.findUnique({ where: { id: order.id } }))!.status).toBe("PROCESSING");
    expect(triggerDigiflazzDispatch).toHaveBeenCalledTimes(1);
    expect(triggerDigiflazzDispatch).toHaveBeenCalledWith(order.id);
  });

  // H-1 (backend audit 2026-07-31): TokoPay's createTransaction sends
  // order.totalAmount (net of discounts) as `nominal` and TokoPay adds its own
  // fee on top of THAT — never the pre-discount gross subtotal. A discounted
  // order must be accepted when the buyer pays exactly the total TokoPay
  // reported for that discounted nominal, even though it is below the gross.
  it("accepts a discounted order paid at exactly TokoPay's total for the discounted nominal — the gross subtotal plays no part", async () => {
    // Gross subtotal 100000, discount brings totalAmount down to 70000.
    const order = await createPendingTokopayOrder("ORD-TPDISCOUNT", "70000", "100000");
    const charge = await snapshotGatewayCharge(order);
    // TokoPay's total for the 70000 nominal actually sent: 70000 + 25 fee.
    expect(charge).toBe("70025");
    // Well below the pre-discount gross, which must never be demanded.
    expect(new Decimal(charge).lessThan(order.subtotalAmount)).toBe(true);

    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge, trxId: "TRX-DISCOUNT-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: charge, trxId: "TRX-DISCOUNT-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "delivered" }); // NOT "amount mismatch"

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("DELIVERED");
  });

  it("recovers an order flagged UNDERPAID when a later callback's live status shows the full charge", async () => {
    const order = await createPendingTokopayOrder("ORD-TPRECOVER", "50000");
    await snapshotGatewayCharge(order); // TokoPay asked for 50025

    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "50000", trxId: "TRX-RECOVER-1" }));
    const first = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload: signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-RECOVER-1" }) });
    expect(first.json()).toEqual({ status: true, result: "amount mismatch" });
    expect((await prisma.order.findUnique({ where: { id: order.id } }))!.status).toBe("UNDERPAID");

    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "50025", trxId: "TRX-RECOVER-1" }));
    const second = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload: signedPayload({ refId: order.orderCode, amount: "50025", trxId: "TRX-RECOVER-1" }) });
    expect(second.json()).toEqual({ status: true, result: "delivered" });
    expect((await prisma.order.findUnique({ where: { id: order.id } }))!.status).toBe("DELIVERED");
  });

  it("rejects a payment of the bare order total (no QRIS admin fee) as short-paid", async () => {
    const order = await createPendingTokopayOrder("ORD-TPNOFEE", "50000");
    await snapshotGatewayCharge(order); // TokoPay asked for 50025
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "50000", trxId: "TRX-NOFEE-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-NOFEE-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "amount mismatch" });

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("UNDERPAID");
    expect(updated!.paymentState).toBe("UNDERPAID");
  });

  it("a forged callback body (paid=success, fake high amount) is rejected when the live check disagrees", async () => {
    // This is the exact attack the fix closes: the signature only covers
    // merchantId:secret:refId, so an attacker who can replay/compute a valid
    // signature for a known refId could set nominal/status to anything. The
    // live status check (using the merchant secret server-to-server) must be
    // the actual source of truth, not the unsigned body fields.
    const order = await createPendingTokopayOrder("ORD-FORGED", "50000");
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "0", paid: false })); // gateway says: not actually paid
    const payload = signedPayload({ refId: order.orderCode, amount: "999999999", status: "success", trxId: "TRX-FORGED-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: false, result: "not confirmed live" });

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("PENDING_PAYMENT"); // never delivered
  });

  it("uses the LIVE amount for the short-payment check, not the (unsigned) callback body amount", async () => {
    const order = await createPendingTokopayOrder("ORD-LIVESHORT", "50000");
    // Callback body claims full payment, but the live gateway only confirms a
    // smaller amount — must not deliver on the inflated body value.
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "40000", trxId: "TRX-LIVESHORT-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-LIVESHORT-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "amount mismatch" });

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("UNDERPAID");
    expect(updated!.paymentState).toBe("UNDERPAID");

    const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-LIVESHORT-1" } });
    expect(ledger!.outcome).toBe("unmatched");
  });

  it("is idempotent: replaying the same trx id after delivery is a no-op (already_processed)", async () => {
    const order = await createPendingTokopayOrder("ORD-TPREPLAY", "50000");
    const charge = await snapshotGatewayCharge(order);
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge, trxId: "TRX-REPLAY-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: charge, trxId: "TRX-REPLAY-1" });

    const first = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(first.json()).toEqual({ status: true, result: "delivered" });

    const second = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(second.json()).toEqual({ status: true, result: "already_processed" });
  });

  // The ledger's UNIQUE `trxId` is the PRIMARY idempotency gate, and it only
  // works if this route and the bot's reconcile poller derive the same key
  // from the same payment. When TokoPay's live status call hands back no
  // trx_id of its own, both now fall back to the order code — the ref_id we
  // gave TokoPay when the transaction was created. The route deliberately
  // does NOT reach for the callback body's own `trx_id` here: the signature
  // (md5(merchantId:secret:refId)) does not cover it, and the poller has no
  // body to read it from at all.
  it("keys the ledger on the order code when the live status check returns no trx_id, ignoring the unsigned body field", async () => {
    const order = await createPendingTokopayOrder("ORD-TPNOLIVEID", "50000");
    const charge = await snapshotGatewayCharge(order);
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge })); // live call: no trxId
    const payload = signedPayload({ refId: order.orderCode, amount: charge, trxId: "TRX-BODY-ONLY" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.json()).toEqual({ status: true, result: "delivered" });

    const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: order.orderCode } });
    expect(ledger).not.toBeNull();
    expect(ledger!.outcome).toBe("matched");
    expect(await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-BODY-ONLY" } })).toBeNull();
  });

  // The other half of that convergence: the reconcile poller got there first
  // and already claimed the row. The webhook must land on THAT row — in the
  // ledger, the intended gate — rather than inserting a second one and
  // relying on the order-status check underneath it.
  it("collides on the ledger row the reconcile poller already claimed for the same payment", async () => {
    const order = await createPendingTokopayOrder("ORD-TPPOLLERFIRST", "50000");
    const charge = await snapshotGatewayCharge(order);
    // Exactly the row `deliverPaidTokopayOrder` writes when the poller settles
    // a payment TokoPay reported without a trx_id of its own.
    await prisma.processedTokopayTx.create({
      data: { trxId: order.orderCode, orderId: order.id, amount: charge, outcome: "matched" },
    });
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge }));
    const payload = signedPayload({ refId: order.orderCode, amount: charge });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });

    expect(res.json()).toEqual({ status: true, result: "already_processed" });
    expect(await prisma.processedTokopayTx.count({ where: { orderId: order.id } })).toBe(1);
  });

  it("records an unmatched tx when no TOKOPAY order matches the ref_id (live check is skipped — no order)", async () => {
    const payload = signedPayload({ refId: "ORD-NO-SUCH-ORDER", amount: "12345", trxId: "TRX-UNMATCHED-1" });
    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "unmatched" });
    expect(mockCheckTransaction).not.toHaveBeenCalled();

    const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-UNMATCHED-1" } });
    expect(ledger).not.toBeNull();
    expect(ledger!.outcome).toBe("unmatched");
    expect(ledger!.orderId).toBeNull();
  });

  it("records unmatched (not delivered) when the ref_id matches a non-TOKOPAY order", async () => {
    const order = await prisma.order.create({
      data: {
        orderCode: "ORD-WRONGMETHOD",
        userId,
        subtotalAmount: "50000",
        totalAmount: "50000",
        status: "PENDING_PAYMENT",
        currency: "IDR",
        paymentMethod: "PAYDISINI", // not TOKOPAY
      },
    });
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-WRONGMETHOD-1" });
    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "unmatched" });
    expect(mockCheckTransaction).not.toHaveBeenCalled();

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("PENDING_PAYMENT"); // untouched
  });

  // Payment-4 (security audit, 2026-06-23): paymentMethod implies currency in
  // normal operation (finalizeOrderPayment always stamps both together), but
  // the route now cross-checks currency explicitly so a future bug that
  // decouples them can never compare a TokoPay callback amount against a
  // USDT-denominated order.
  it("records unmatched (not delivered) when the ref_id matches a TOKOPAY-method order whose currency is somehow not IDR", async () => {
    const order = await prisma.order.create({
      data: {
        orderCode: "ORD-WRONGCURR",
        userId,
        subtotalAmount: "50000",
        totalAmount: "50000",
        status: "PENDING_PAYMENT",
        currency: "USDT", // contrived: paymentMethod/currency decoupled
        paymentMethod: "TOKOPAY",
      },
    });
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-WRONGCURR-1" });
    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "unmatched" });
    expect(mockCheckTransaction).not.toHaveBeenCalled();

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("PENDING_PAYMENT"); // untouched
  });

  it("ignores a non-paid (pending/failed) callback without ever calling the live status check", async () => {
    const order = await createPendingTokopayOrder("ORD-PENDINGCB", "50000");
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-PENDING-1", status: "pending" });
    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "ignored" });
    expect(mockCheckTransaction).not.toHaveBeenCalled();

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("PENDING_PAYMENT");
    const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-PENDING-1" } });
    expect(ledger).toBeNull();
  });

  it("gracefully handles a live-status-check failure (e.g. gateway timeout) without delivering", async () => {
    const order = await createPendingTokopayOrder("ORD-LIVEFAIL", "50000");
    mockCheckTransaction.mockRejectedValue(new Error("network timeout"));
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-LIVEFAIL-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: false, result: "status check failed" });

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("PENDING_PAYMENT");
  });

  // M-10 (backend audit 2026-07-31): the order left PENDING_PAYMENT (here,
  // simulating autoCancelExpiredOrders having already cancelled it) between
  // this webhook arriving and deliverPaidTokopayOrder's transaction running.
  // No poller can recover this either, so it must alert an admin rather than
  // silently doing nothing.
  it("logs a warning and enqueues an ADMIN_STALE_PAYMENT alert when the order left PENDING_PAYMENT before delivery ran", async () => {
    const order = await prisma.order.create({
      data: {
        orderCode: "ORD-TPSTALE",
        userId,
        subtotalAmount: "50000",
        totalAmount: "50000",
        status: "CANCELLED", // no longer PENDING_PAYMENT by the time the webhook's delivery transaction runs
        currency: "IDR",
        paymentMethod: "TOKOPAY",
      },
    });
    const charge = await snapshotGatewayCharge(order);
    mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: charge, trxId: "TRX-STALE-1" }));
    const payload = signedPayload({ refId: order.orderCode, amount: charge, trxId: "TRX-STALE-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "stale" });

    const rows = await prisma.notificationOutbox.findMany({
      where: { event: "ADMIN_STALE_PAYMENT", orderId: order.id },
    });
    expect(rows.length).toBeGreaterThan(0);
    const alert = JSON.parse(rows[0]!.payloadJson) as { order_code: string; gateway: string; trx_id: string };
    expect(alert.order_code).toBe("ORD-TPSTALE");
    expect(alert.gateway).toBe("TokoPay");
    expect(alert.trx_id).toBe("TRX-STALE-1");
  });

  // Fix round for Task B: a PAID status that carries no amount used to be
  // answered "not confirmed live" with nothing recorded, so a buyer whose money
  // had arrived was invisible to admins and the order could auto-cancel. It is
  // now parked in the unmatched manual-review queue (amount 0, no order link —
  // an unverified status is not proof of payment) and admins get one alert.
  // Nothing is delivered on it.
  it("parks a paid-but-amountless live status for manual review and alerts admins once, without delivering", async () => {
    const order = await createPendingTokopayOrder("ORD-TPUNV", "50000");
    const charge = await snapshotGatewayCharge(order);
    mockCheckTransaction.mockResolvedValue({ paid: false, amount: new Decimal(0), trxId: "TRX-TPUNV-1", unverified: true });
    const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-TPUNV-1" });

    const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: true, result: "unverified" });

    const updated = await prisma.order.findUnique({ where: { id: order.id } });
    expect(updated!.status).toBe("PENDING_PAYMENT"); // never delivered
    const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-TPUNV-1" } });
    expect(ledger!.outcome).toBe("unmatched");
    expect(ledger!.amount!.toFixed(0)).toBe("0");
    expect(ledger!.orderId).toBeNull();

    const alerts = await prisma.notificationOutbox.findMany({ where: { event: "ADMIN_UNCONFIRMABLE_PAYMENT", orderId: order.id } });
    expect(alerts.length).toBeGreaterThan(0);
    const alert = JSON.parse(alerts[0]!.payloadJson) as { order_code: string; gateway: string; reason?: string };
    expect(alert.order_code).toBe("ORD-TPUNV");
    expect(alert.gateway).toBe("TokoPay");
    expect(alert.reason).toBe("unverified_amount");

    // A retried callback with the same unverified status alerts nobody again.
    const again = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(again.json()).toEqual({ status: true, result: "unverified" });
    const alertsAfter = await prisma.notificationOutbox.count({ where: { event: "ADMIN_UNCONFIRMABLE_PAYMENT", orderId: order.id } });
    expect(alertsAfter).toBe(alerts.length);

    // Once the gateway does report the amount, the parked row is reclaimed and
    // the order is delivered normally.
    mockCheckTransaction.mockResolvedValue({ paid: true, amount: new Decimal(charge), trxId: "TRX-TPUNV-1", unverified: false });
    const later = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
    expect(later.json()).toEqual({ status: true, result: "delivered" });
    const reclaimed = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-TPUNV-1" } });
    expect(reclaimed!.outcome).toBe("matched");
  });

  // The webhook checks the live amount against what TokoPay itself said the
  // buyer must pay — the figure stored on the order when its transaction was
  // created — never against a fee formula of our own.
  describe("checks the payment against TokoPay's stored total", () => {
    it("delivers a payment of exactly the stored gateway charge and never marks it underpaid", async () => {
      const order = await createPendingTokopayOrder("ORD-TPSNAP-EXACT", "50000");
      await setGatewayCharge(order.id, "50025");
      mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "50025", trxId: "TRX-SNAP-EXACT-1" }));
      const payload = signedPayload({ refId: order.orderCode, amount: "50025", trxId: "TRX-SNAP-EXACT-1" });

      const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
      expect(res.statusCode).toBe(200);
      expect(["delivered", "processing"]).toContain(res.json().result);

      const updated = await prisma.order.findUnique({ where: { id: order.id } });
      expect(updated!.status).not.toBe("UNDERPAID");
      expect(updated!.paymentState).not.toBe("UNDERPAID");
      expect(await prisma.qrisUnderpaidTx.findUnique({ where: { orderId: order.id } })).toBeNull();
    });

    it("marks a payment of the bare order total underpaid against the stored gateway charge", async () => {
      const order = await createPendingTokopayOrder("ORD-TPSNAP-SHORT", "50000");
      await setGatewayCharge(order.id, "50025");
      mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "50000", trxId: "TRX-SNAP-SHORT-1" }));
      const payload = signedPayload({ refId: order.orderCode, amount: "50000", trxId: "TRX-SNAP-SHORT-1" });

      const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: true, result: "amount mismatch" });

      const updated = await prisma.order.findUnique({ where: { id: order.id } });
      expect(updated!.status).toBe("UNDERPAID");
      const underpaid = await prisma.qrisUnderpaidTx.findUnique({ where: { orderId: order.id } });
      expect(underpaid).not.toBeNull();
      expect(underpaid!.expectedAmount.toString()).toBe("50025");
      expect(underpaid!.receivedAmount.toString()).toBe("50000");
    });

    it("delivers a payment above the stored gateway charge and flags the ledger row overpaid", async () => {
      const order = await createPendingTokopayOrder("ORD-TPSNAP-OVER", "50000");
      await setGatewayCharge(order.id, "50025");
      mockCheckTransaction.mockResolvedValue(liveAgrees({ amount: "50100", trxId: "TRX-SNAP-OVER-1" }));
      const payload = signedPayload({ refId: order.orderCode, amount: "50100", trxId: "TRX-SNAP-OVER-1" });

      const res = await app.inject({ method: "POST", url: "/pay/tokopay/callback", payload });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: true, result: "delivered" });

      const updated = await prisma.order.findUnique({ where: { id: order.id } });
      expect(updated!.status).toBe("DELIVERED");
      const ledger = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-SNAP-OVER-1" } });
      expect(ledger!.outcome).toBe("overpaid");
    });
  });
});
