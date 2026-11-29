/**
 * Checkout flow — port of checkout.py (navigation + the auto-confirm payment
 * rails). The voucher conversation lives in src/conversations/ (it needs
 * @grammyjs/conversations).
 *
 * Flow: browse product → pick qty → show_order_confirmation → pick a gateway
 * (QRIS/PayDisini/USDT) → buyNow<Rail> creates the order and shows that rail's
 * instructions. Every rail auto-confirms and delivers on its own; the legacy
 * manual Binance-Pay proof/verification path is retired.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { InlineKeyboard } from "grammy";
import { FulfillmentMessageWorker } from "@app/outbox-dispatcher";
import { config } from "@app/core/config";
import { Decimal } from "@app/core/money";
import { canonicalProduct } from "@app/core/canonicalProduct";
import { usesLocalInventory } from "@app/core/productAvailability";
import { boundedCanonicalName } from "../util/canonicalPresenter";
import { effectiveUnitPrice } from "@app/core/flash";
import { quantizeMoney } from "@app/core/formatters";
import { localize } from "@app/core/datetime";
import {
  DeliveryType,
  CategoryGroup,
  NotificationEvent,
  OrderCurrency,
  OrderStatus,
  PaymentExpiryReason,
  PaymentMethod,
  StockActorType,
  UserRole,
  parseDisplayCurrency,
} from "@app/core/enums";
import { ValidationError } from "@app/core/errors";
import { MAX_GAME_ACCOUNT_UNITS } from "@app/core/accountInput";
import { logger } from "@app/core/logger";
import { parseAdditionalFields, parseCustomerData } from "@app/core/deliveryFields";
import { serviceForCategoryGroup } from "@app/core/services";
import {
  prisma,
  getOrder,
  getOrderRaw,
  getDenomination,
  getDenominationWithProduct,
  buildNicknameProviderEntries,
  resolveNicknameGate,
  countAvailableStock,
  quoteBulkForLines,
  getVoucherByCode,
  applyVoucherToSubtotal,
  computeEligibleAmounts,
  type EligibilityLine,
  getUser,
  countUserPendingOrders,
  createOrderDirect,
  DuplicateCheckoutIntentError,
  QuoteMismatchError,
  type ExpectedTotal,
  createInternalOrder,
  createBybitOrder,
  createBybitBscOrder,
  resolveBybitConfig,
  resolveBybitBscConfig,
  resolveBinanceInternalConfig,
  cancelOrder,
  finalizeOrderPayment,
  getTokopayCreds,
  getPaydisiniCreds,
  getNowpaymentsCreds,
  completeOrderWithWalletCredit,
  settleFullyDiscountedOrder,
  orderTotalClearsRailMinimum,
  usdIdrQuoteIsFresh,
  enqueueNotification,
  claimGatewaySlot,
  commitGatewayResult,
  commitTokopayGateway,
  TokopayChargeUnavailableError,
  releaseGatewaySlot,
  logCustomerAction,
  setOrderPaymentRail,
  createPaymentAttempt,
  expirePaymentAttempt,
  getPendingPaymentAttempt,
  type Db,
  isServiceActive,
  triggerDigiflazzDispatch,
  adoptTransactionMessage,
  ownsTransactionMessageAt,
} from "@app/db";
import { createTransaction } from "@app/core/payments/tokopay";
import { estimateQrisFee } from "@app/core/payments/tokopayCharge";
import { qrisCaptionAmounts } from "../util/qrisCaption";
import { createTransaction as createPaydisiniTransaction } from "@app/core/payments/paydisini";
import { createInvoice as createNowpaymentsInvoice } from "@app/core/payments/nowpayments";
import { reconcileOneOrder as tokopayReconcileOne } from "../payments/tokopayReconcile";
import { alertAdminsOfGatewayFailure, recordGatewayCreateFailure, recordGatewayCreateSuccess } from "../payments/gatewayFailureAlert";
import { pollOnce as paydisiniPoll } from "../payments/paydisiniReconcile";
import { pollOnce as internalPoll, triggerImmediatePoll as internalImmediatePoll } from "../payments/binanceInternal";
import { pollOnce as bybitPoll, triggerImmediatePoll as bybitImmediatePoll } from "../payments/bybitDeposit";
import { pollOnce as bybitBscPoll, triggerImmediatePoll as bybitBscImmediatePoll } from "../payments/bybitBscDeposit";
import { triggerImmediatePoll as bybitBscTrackerImmediatePoll } from "../payments/bybitBscConfirmationTracker";
import { pollOnce as nowpaymentsPoll } from "../payments/nowpaymentsReconcile";
import type { MyContext } from "../context";
import { smartEdit, menuAnchor, MAX_CAPTION_LEN } from "../util/chat";
import { fitSections } from "../util/tierDisplay";
import { anchorPaymentMessage, checkoutScreenOf, menuBubbleKind, qrScreenKind } from "../util/paymentAnchor";
import { sendAccountFile } from "../util/delivery";
import { flipSettledOrderBubble } from "../jobs";
import { TELEGRAM_MESSAGE_TIMEOUT_MS } from "../payments/telegramTimeout";
import { coreT, t } from "../util/i18n";
import { logErrorRef } from "../util/errors";
import {
  esc,
  formatIdrFor,
  formatUsdtAmount,
  usdtFromIdr,
  ctxPriceFormatter,
  payAlongsidePriceLine,
  displayValidationArgs,
  type UserPriceFormatter,
} from "../util/format";
import { currentUsdtRate } from "../util/rate";
import { nudgeOutboxDispatcher } from "@app/core/nudge";
import * as ckb from "../keyboards/customer";
import * as customer from "./customer";

const MAX_PENDING_ORDERS = 10;
// USDT figures only (the charged total of Binance orders). Catalog/confirmation
// amounts are central Rupiah rendered in the buyer's display currency — use
// ctxPriceFormatter(ctx, rate).price(v). Payment payables stay in the rail's
// own currency.
const price = (v: Decimal.Value) => formatUsdtAmount(v);

/**
 * A ValidationError's localized text, with any IDR-canonical money in its
 * args (a voucher's minimum purchase) shown in the buyer's display currency.
 */
async function validationText(ctx: MyContext, e: ValidationError): Promise<string> {
  return t(ctx, e.key, displayValidationArgs(e.key, e.formatArgs, ctxPriceFormatter(ctx, await currentUsdtRate())));
}

/**
 * Per-method minimum-payment note, appended to a rail's instructions when an
 * admin has configured one in web-admin Settings (blank = no note). Returns
 * "" when unset, so callers can always do `text + minAmountNote(...)`.
 */
function minAmountNote(ctx: MyContext, minAmount: Decimal.Value | null, currency: "USDT" | "IDR"): string {
  if (!minAmount) return "";
  const formatted = currency === "USDT" ? price(minAmount) : formatIdrFor(minAmount, ctx.session.lang);
  return "\n\n" + t(ctx, "checkout.min_amount_note", { min: formatted });
}

/** Which payment rails this shop has switched on AND this order's total can
 *  actually be finalized on. */
interface OfferableRails {
  binance: boolean;
  bybit: boolean;
  bybitBsc: boolean;
  tokopay: boolean;
  paydisini: boolean;
  nowpayments: boolean;
  /** False when the total clears no configured rail at all. */
  any: boolean;
}

/**
 * Resolve the rails to offer for an order totalling `total` Rupiah (M11).
 *
 * Two questions, answered together because the confirmation screen, its
 * re-render and the USDT submenu all need both and used to repeat the first
 * one verbatim: is the rail configured at all, and can this total clear its
 * minimum? The minimum half reads `orderTotalClearsRailMinimum` — the SAME
 * helper `finalizeOrderPayment` throws from — so a button can never be offered
 * for a rail that would refuse the order the moment it was tapped.
 *
 * A total of zero is never filtered: such an order needs no rail at all (it is
 * settled from the shop's own books), and `orderConfirmKb` has already
 * collapsed the screen to its single Complete Order button by then anyway.
 *
 * The USDT rails carry a THIRD condition beyond "configured" and "clears the
 * minimum": the saved exchange rate must still be inside its quote lifetime
 * (`usdIdrQuoteIsFresh`, the same read `finalizeOrderPayment`'s
 * `assertFxQuoteIsFresh` throws from). A rate is only null here once
 * `fx_rate_max_age_hours` has passed — two days by default — so between the
 * quote TTL and that outer horizon a shop whose auto-update had died used to
 * advertise every USDT button and refuse every single tap with
 * `error.fx_quote_expired`. Hiding them instead gives the buyer the same
 * "pay in Rupiah" screen an expired rate already produces, one lever earlier.
 *
 * `total` is the subtotal AFTER any wallet credit (`computeConfirmation`
 * subtracts it before returning), which is what keeps this list on the same side
 * of whole-branch review D6 as the finalize-time guard: both judge what is left
 * to collect, not the total before the credit. The bot's credit is
 * all-or-nothing — `toggleWalletCredit` refuses a balance that does not cover
 * the whole order — so `total` here is either the full subtotal or exactly zero,
 * and zero is the case this function never filters anyway. The gateway
 * handlers never spend credit at all (a bubble with gateway buttons was always
 * rendered without it — see `refuseGatewayTapOverWalletCredit`), so the total
 * these rails are judged on is the total the gateway is asked for.
 */
async function offerableRails(total: Decimal, rate: Decimal | null): Promise<OfferableRails> {
  const [binanceCfg, bybitCfg, bybitBscCfg, tokopay, paydisini, nowpayments] = await Promise.all([
    resolveBinanceInternalConfig(prisma),
    resolveBybitConfig(prisma),
    resolveBybitBscConfig(prisma),
    getTokopayCreds(prisma),
    getPaydisiniCreds(prisma),
    getNowpaymentsCreds(prisma),
  ]);
  const usdtTotal = rate ? usdtFromIdr(total, rate) : null;
  // A zero total never reaches finalizeOrderPayment, so no freshness check can
  // refuse it — same non-filter as `clears` applies to the minimums below.
  const usdtOfferable =
    rate !== null && (!total.greaterThan(0) || (await usdIdrQuoteIsFresh(prisma)));
  const clears = async (method: string, currency: typeof OrderCurrency.IDR | typeof OrderCurrency.USDT) => {
    if (!total.greaterThan(0)) return true;
    if (currency === OrderCurrency.USDT && !usdtTotal) return true;
    return orderTotalClearsRailMinimum(prisma, {
      method,
      currency,
      idrAmount: total,
      railAmount: currency === OrderCurrency.IDR ? total : usdtTotal!,
    });
  };
  const rails = {
    binance: binanceCfg.enabled && usdtOfferable && (await clears(PaymentMethod.BINANCE_INTERNAL, OrderCurrency.USDT)),
    bybit: bybitCfg.enabled && usdtOfferable && (await clears(PaymentMethod.BYBIT, OrderCurrency.USDT)),
    bybitBsc: bybitBscCfg.enabled && usdtOfferable && (await clears(PaymentMethod.BYBIT_BSC, OrderCurrency.USDT)),
    tokopay: tokopay != null && (await clears(PaymentMethod.TOKOPAY, OrderCurrency.IDR)),
    paydisini: paydisini != null && (await clears(PaymentMethod.PAYDISINI, OrderCurrency.IDR)),
    nowpayments: nowpayments != null && usdtOfferable && (await clears(PaymentMethod.NOWPAYMENTS, OrderCurrency.USDT)),
  };
  return { ...rails, any: Object.values(rails).some(Boolean) };
}

function requireUser(ctx: MyContext) {
  const u = ctx.session.dbUser;
  if (!u) throw new Error("checkout handler reached without a registered user");
  return u;
}

/**
 * Records a customer-audit trail row (Phase H) for a checkout action that has
 * already fully succeeded — every call site below only reaches this after the
 * order is genuinely created/cancelled from the buyer's point of view (never
 * on a gateway-create-failure cleanup, which isn't a customer-visible
 * success). `db` may be `prisma` (call sites that only know success after an
 * external gateway call) or the enclosing `tx` (call sites whose success is
 * fully decided inside one `$transaction`, mirroring the existing
 * `logAdminAction` convention for those — see e.g. conversations/reject.ts).
 * See docs/LOGGING.md for the `details` sentence convention.
 */
async function logCheckoutAudit(
  db: Db,
  ctx: MyContext,
  args: { action: string; customerId: number; targetId: number; details: string },
): Promise<void> {
  await logCustomerAction(db, {
    customerId: args.customerId,
    telegramUserId: ctx.from ? BigInt(ctx.from.id) : null,
    channel: "BOT",
    correlationId: String(ctx.update.update_id),
    action: args.action,
    targetType: "order",
    targetId: args.targetId,
    details: args.details,
  });
}

// Double-tap / grammY-retry window: a second tap on the same payment button
// within this many ms must not create a second ghost order for the same
// product+rail (Checkout-1 fix, security audit 2026-06-23).
const DUPLICATE_CHECKOUT_WINDOW_MS = 30_000;

/**
 * Refuses to proceed if the user already has a PENDING_PAYMENT order for the
 * same (productId, paymentMethod) created within the last
 * DUPLICATE_CHECKOUT_WINDOW_MS — the common double-tap/network-retry case.
 * Different rails for the same product are NOT blocked (the user may be
 * deliberately switching gateways after a stuck attempt). Answers/edits the
 * screen itself and returns true when a duplicate is found; the caller must
 * stop. Returns false when it's safe to create a new order.
 */
/**
 * Toast + edit-to-backToMain shown whenever a checkout attempt is refused as
 * a duplicate — whether caught by {@link refuseDuplicateCheckout}'s
 * best-effort pre-check or by a caller catching a
 * `DuplicateCheckoutIntentError` from the atomic `checkoutIntentId`
 * constraint (createOrderDirect/createOrderFromCart,
 * packages/db/src/crud/orders.ts). Same copy either way — the buyer can't
 * tell which guard caught it, and shouldn't need to.
 */
async function notifyDuplicateCheckout(ctx: MyContext): Promise<void> {
  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: t(ctx, "checkout.duplicate_pending"), show_alert: true });
  } else {
    await smartEdit(ctx, t(ctx, "checkout.duplicate_pending"), ckb.backToMain(ctx.session.lang));
  }
}

async function refuseDuplicateCheckout(
  ctx: MyContext,
  userId: number,
  productId: number,
  paymentMethod: PaymentMethod,
): Promise<boolean> {
  const dupe = await prisma.order.findFirst({
    where: {
      userId,
      paymentMethod,
      status: OrderStatus.PENDING_PAYMENT,
      items: { some: { productId } },
      createdAt: { gt: new Date(Date.now() - DUPLICATE_CHECKOUT_WINDOW_MS) },
    },
  });
  if (!dupe) return false;
  await notifyDuplicateCheckout(ctx);
  return true;
}

// ---------------------------------------------------------------------------
// Order confirmation (summary before creating the order)
// ---------------------------------------------------------------------------

interface ConfirmRender {
  productName: string;
  unitPriceText: string;
  unitPrice: Decimal;
  subtotal: Decimal;
  /** The IDR subtotal before any wallet credit is applied — the amount a credit
   *  must fully cover (wallet credit is all-or-nothing). Used by
   *  toggleWalletCredit to decide whether a currency's balance is enough. */
  subtotalBeforeWallet: Decimal;
  voucherLine: string;
  voucherCode: string;
  walletLine: string;
  idrBalance: Decimal;
  usdtBalance: Decimal;
  useWalletIdr: boolean;
  useWalletUsdt: boolean;
  /** Which currency's credit is active and how much it deducted — drives the
   *  entry button's "Applied" label. Null when no credit is toggled on. */
  walletDeduction: { currency: "IDR" | "USDT"; amount: string } | null;
  /** True once the active credit brings subtotal to exactly (or below) zero —
   *  the signal to swap the gateway buttons for "Complete Order". */
  fullyCovered: boolean;
  /** The trailing line of the confirmation bubble — "Proceed to payment?" or,
   *  when wallet credit fully covers the order, the "tap Complete Order" prompt. */
  closingLine: string;
}

/** Callback queries this update already answered. Telegram accepts one answer
 *  per query and rejects the second (the throw would skip the edit that
 *  follows), so a stale-tap toast followed by a re-render whose early branch
 *  toasts again must answer once. Keyed by the query object: one per update. */
const answeredCallbackQueries = new WeakSet<object>();

/** Answer the tapped callback query unless this update already did. */
async function answerCallbackOnce(ctx: MyContext, other: Parameters<MyContext["answerCallbackQuery"]>[0]): Promise<void> {
  const query = ctx.callbackQuery;
  if (!query || answeredCallbackQueries.has(query)) return;
  answeredCallbackQueries.add(query);
  await ctx.answerCallbackQuery(other);
}

type CheckoutDenomination = NonNullable<Awaited<ReturnType<typeof getDenominationWithProduct>>>;

/** Resolve a still-buyable denomination and replace stale checkout UI on failure. */
async function availableCheckoutDenomination(ctx: MyContext, productId: number): Promise<CheckoutDenomination | null> {
  const product = await getDenominationWithProduct(prisma, productId);
  let key: "error.try_again" | "error.service_unavailable";
  if (!product || !product.isActive || !product.product.isActive || product.product.isArchived || !product.product.category.isActive) {
    key = "error.try_again";
  } else if (!(await isServiceActive(prisma, product.product.category.group as CategoryGroup | null, "bot"))) {
    key = "error.service_unavailable";
  } else {
    return product;
  }
  await answerCallbackOnce(ctx, { text: t(ctx, key), show_alert: true });
  // menuAnchor: at the end of a typed wizard step this edits the wizard
  // bubble instead of sending a new one (a tap still edits the tapped bubble).
  await menuAnchor(ctx, t(ctx, key), ckb.backToMain(ctx.session.lang));
  return null;
}

/** Compute the confirmation totals (shared by the inline path + voucher conv). */
async function computeConfirmation(
  ctx: MyContext,
  productId: number,
  quantity: number,
  rate: Decimal | null,
  loadedProduct?: CheckoutDenomination,
): Promise<ConfirmRender | null> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  const [product, user] = await Promise.all([
    loadedProduct ? Promise.resolve(loadedProduct) : availableCheckoutDenomination(ctx, productId),
    getUser(prisma, info.id),
  ]);
  if (product === null || user === null) return null;
  // Voucher amounts are IDR-canonical; shown in the buyer's display currency.
  const prices = ctxPriceFormatter(ctx, rate);

  // The role just read from the database, as createOrderDirect reads it — not
  // the session's cached copy (`info`, the warm user snapshot, up to five
  // minutes old). A role changed from web-admin inside that window used to
  // price this screen at the old role, and with the quote now bound to the
  // order, every pay tap was refused against a re-render quoting the same
  // stale figure.
  const isReseller = user.role === UserRole.RESELLER;
  // Same helper createOrderDirect prices with, so the confirmation screen can
  // never quote a figure the order itself won't charge.
  // One instant for the unit and the tiers, as createOrderDirect prices them.
  const pricedAt = new Date();
  const unitPrice = effectiveUnitPrice(product, isReseller, pricedAt);
  const canonical = canonicalProduct({ denomination: { ...product, createdAt: product.createdAt.toISOString() }, product: product.product, category: product.product.category }, { effectivePriceIDR: unitPrice.toString(), preferredCurrency: parseDisplayCurrency(ctx.session.dbUser?.preferredCurrency) ?? "IDR", rate: rate?.toString(), locale: lang });
  const productName = await boundedCanonicalName(canonical, (html) => ctx.api.sendMessage(ctx.chat!.id, html, { parse_mode: "HTML" }), { includeProductName: true });
  // Quantized and bulk-reduced exactly the way createOrderDirect does it (q4
  // subtotal, then subtract the volume-tier discount from quoteBulkForLines,
  // the one helper every preview and order path prices tiers with) — this
  // screen once multiplied by (1 − percent/100) instead, which is the same
  // value only up to rounding and is the kind of second spelling that drifts
  // into quoting a figure the order won't charge.
  const grossSubtotal = quantizeMoney(unitPrice.times(quantity), 4);
  const bulkQuote = await quoteBulkForLines(
    prisma,
    [{ denominationId: productId, quantity, denomination: product }],
    isReseller,
    pricedAt,
  );
  const bulkDiscountAmt = bulkQuote.bulkDiscount;
  let subtotal = grossSubtotal.minus(bulkDiscountAmt);

  let voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? "";
  let voucherLine = "";
  if (voucherCode) {
    try {
      const voucherObj = await getVoucherByCode(prisma, voucherCode);
      if (voucherObj) {
        // Single-SKU screen (mirrors createOrderDirect): a SELECTED-scope
        // voucher either matches this one product entirely or not at all.
        // ALL-scope (the default) is always eligible, byte-identical to the
        // pre-scope confirmation screen.
        const eligibilityLines: EligibilityLine[] = [
          { catalogProductId: product.productId, lineSubtotal: grossSubtotal, lineBulkDiscount: bulkDiscountAmt },
        ];
        const { eligibleSubtotal, eligibleBulkDiscount } = await computeEligibleAmounts(
          prisma,
          voucherObj,
          eligibilityLines,
          grossSubtotal,
          bulkDiscountAmt,
        );
        // The same instant as the unit and the tiers, as createOrderDirect pins it.
        const discount = applyVoucherToSubtotal(voucherObj, subtotal, eligibleSubtotal.minus(eligibleBulkDiscount), pricedAt);
        voucherLine = coreT("checkout.confirm_voucher_line", lang, {
          code: voucherCode,
          discount: prices.price(discount),
        });
        subtotal = subtotal.minus(discount);
      } else {
        delete ctx.session.scratch.appliedVoucherCode;
        voucherCode = "";
      }
    } catch (e) {
      // The voucher was valid when first applied but no longer is (expired /
      // used up / minimum purchase no longer met after a quantity or wallet-
      // toggle change) — this is EXPECTED, so surface the *specific* reason
      // instead of silently dropping the discount (the customer would
      // otherwise just see the total jump with zero explanation). Reuses the
      // same slot checkout.confirm_order's {voucher_line} already renders
      // into on success — matches how the first-apply path
      // (conversations/checkout.ts:81-87) surfaces the same ValidationError.
      if (e instanceof ValidationError) {
        voucherLine = `${coreT(e.key, lang, displayValidationArgs(e.key, e.formatArgs, prices))}\n`;
      } else {
        // Anything else (DB error, etc.) is unexpected — log it under a ref
        // so a customer report maps to the stack trace, same convention as
        // customer.ts's browse_denomination catch block.
        const ref = logErrorRef(e, `computeConfirmation: voucher re-validation failed for code=${voucherCode}`, {
          userId: info.id,
          productId,
        });
        voucherLine = `${coreT("error.generic_ref", lang, { ref })}\n`;
      }
      delete ctx.session.scratch.appliedVoucherCode;
      voucherCode = "";
    }
  }

  const idrBalance = new Decimal(user.walletBalance);
  const usdtBalance = new Decimal(user.walletBalanceUsdt);
  // Mutually exclusive — enforced by the walletm callback dispatcher
  // (callbacks.ts), which clears the other flag whenever one is turned on.
  const useWalletIdr = Boolean(ctx.session.scratch.useWalletIdr);
  const useWalletUsdt = Boolean(ctx.session.scratch.useWalletUsdt);

  // Wallet credit is all-or-nothing: a currency's balance is only applied when
  // it covers the *entire* order (no partial deduction, no gateway remainder).
  // When it covers, the order is paid in full from credit and the total drops
  // to exactly zero, surfacing the "Complete Order" confirm button. When it
  // doesn't, nothing is applied here — toggleWalletCredit refuses to turn the
  // toggle on in that case (rejection popup), so this branch only ever fires
  // for a genuinely-covering balance; the >= guards stay as a defensive net
  // against a balance that moved after the toggle was set.
  //
  // Clamped at zero exactly as createOrderDirect clamps its `afterDiscount`
  // (packages/db/src/crud/orders.ts): the voucher cap makes a negative
  // unreachable today, but if a discount's own guard ever slipped, this screen
  // would quote a negative total the order can never match, and every pay tap
  // would loop on "the price changed".
  subtotal = Decimal.max(0, subtotal);
  const subtotalBeforeWallet = subtotal;
  let walletLine = "";
  let walletDeduction: ConfirmRender["walletDeduction"] = null;
  if (useWalletIdr && idrBalance.greaterThanOrEqualTo(subtotal) && subtotal.greaterThan(0)) {
    const amount = formatIdrFor(subtotal, lang);
    walletLine = coreT("checkout.confirm_wallet_line", lang, { amount });
    walletDeduction = { currency: "IDR", amount };
    subtotal = new Decimal(0);
  } else if (useWalletUsdt && usdtBalance.greaterThan(0) && rate && subtotal.greaterThan(0)) {
    // The USDT amount the crud layer (finalizeOrderPayment) will actually
    // charge — usdtFromIdr rounds UP to the next 0.01 USDT, and the WALLET
    // method carries no unique cents, so covering this exact figure zeroes the
    // order. Compare the balance against it (not against the IDR subtotal
    // converted back), which is what left a stray Rp-remainder before.
    const usdtTotal = usdtFromIdr(subtotal, rate);
    if (usdtBalance.greaterThanOrEqualTo(usdtTotal)) {
      walletLine = coreT("checkout.confirm_wallet_usdt_line", lang, {
        usdt_amount: formatUsdtAmount(usdtTotal),
        idr_amount: formatIdrFor(subtotal, lang),
      });
      walletDeduction = { currency: "USDT", amount: formatUsdtAmount(usdtTotal) };
      subtotal = new Decimal(0);
    }
  }

  const fullyCovered = subtotal.lessThanOrEqualTo(0);
  const closingLine = coreT(
    walletDeduction ? "checkout.confirm_closing_wallet" : "checkout.confirm_closing_default",
    lang,
  );

  return {
    productName,
    unitPriceText: canonical.formattedPrice,
    unitPrice,
    subtotal,
    subtotalBeforeWallet,
    voucherLine,
    voucherCode,
    walletLine,
    idrBalance,
    usdtBalance,
    useWalletIdr,
    useWalletUsdt,
    walletDeduction,
    fullyCovered,
    closingLine,
  };
}

// ---------------------------------------------------------------------------
// Price lock: the quote a pay tap is bound to
// ---------------------------------------------------------------------------

/**
 * Session key holding the IDR total the payment screen last showed: the
 * `subtotalBeforeWallet` of the render the buyer is looking at (after bulk
 * discount and voucher, before any wallet credit), as a plain Decimal string,
 * never a formatted or display-rounded one. Every pay handler sends it as
 * `expectedTotal`, so `createOrderDirect` refuses a price that moved between
 * the screen and the tap instead of charging it (packages/db/src/crud/orders.ts,
 * `assertQuotedTotal`). It is IDR on every rail; a moved USDT rate is left to
 * `finalizeOrderPayment`'s FX freshness guard. Cleared with `checkoutIntentId`
 * once an order exists, and by `clearPlayerInputScratch`.
 */
const QUOTE_KEY = "quotedTotalIdr";

/**
 * Session key holding the nonce of the render that stored the quote. Every pay
 * button of that render carries it as its last callback segment, and a tap is
 * paid only when its nonce is the stored one. Without it, a second tap queued
 * from the same screen (updates for one chat run one at a time,
 * `sequentialize` in main.ts) was processed after the first tap's mismatch had
 * stored the NEW total, found a valid quote and paid a price its sender never
 * saw. Each render issues a fresh nonce, so a tap can only pay from the screen
 * the stored quote describes.
 */
const QUOTE_NONCE_KEY = "quoteNonce";

/**
 * Session key holding which `productId:quantity` the stored quote prices. A tap
 * for another product or quantity has no quote, rather than a changed price.
 */
const QUOTE_FOR_KEY = "quoteFor";

/** Every scratch key of the price lock; cleared together. Read by
 *  `clearPlayerInputScratch` (conversations/nicknameCheck.ts). */
export const QUOTE_SCRATCH_KEYS = [QUOTE_KEY, QUOTE_NONCE_KEY, QUOTE_FOR_KEY] as const;

/** The paid wallet nonce marker (see `completeOrderWithWallet`). A new render
 *  never draws it as its own nonce (`newQuoteNonce`). */
const WALLET_PAID_NONCE_KEY = "walletPaidNonce";

/** Plain decimal notation, which is what `Decimal#toFixed()` writes. */
const QUOTE_SHAPE = /^\d+(\.\d+)?$/;

/** A quote nonce: six base-36 characters, short enough to keep every pay
 *  callback well under Telegram's 64-byte limit. */
const NONCE_SHAPE = /^[0-9a-z]{6}$/;
const NONCE_SPACE = 36 ** 6;

/** A fresh random quote nonce (a plain string, so the session stays JSON). */
function newQuoteNonce(...excluded: unknown[]): string {
  // Never repeat an excluded nonce: the stored one, so a button of the render
  // being replaced can never match the render that replaces it, and the
  // remembered paid wallet nonce, so a new pay button is never answered as a
  // second tap of the one that already paid.
  for (;;) {
    const nonce = (randomBytes(4).readUInt32BE(0) % NONCE_SPACE).toString(36).padStart(6, "0");
    if (!excluded.includes(nonce)) return nonce;
  }
}

function quoteKeyFor(productId: number, quantity: number): string {
  return `${productId}:${quantity}`;
}

/** Drop the stored quote, its nonce and its key. */
function clearQuote(ctx: MyContext): void {
  for (const key of QUOTE_SCRATCH_KEYS) delete ctx.session.scratch[key];
}

/** A confirmation render bound to the quote it stored: `nonce` goes into every
 *  pay button the render draws. */
type QuotedRender = ConfirmRender & { nonce: string };

/**
 * `computeConfirmation` for a screen that is about to be SHOWN: records its
 * total as the quote the next pay tap is bound to. Only the four renders of the
 * payment screen call this; the checks that price the order without showing it
 * (`refuseGatewayTapOverWalletCredit`, `toggleWalletCredit`'s coverage check,
 * the Complete Order re-price) call `computeConfirmation` directly, so the
 * quote always describes what the buyer saw. Callers render right after it,
 * past every early return, so no quote outlives a screen that was never shown.
 * Each call issues a fresh nonce, which retires the pay buttons of every older
 * render. Exported so a test that taps a pay button without rendering first can
 * record the quote that screen would have (apps/order-bot/test/helpers/quote.ts).
 *
 * It is also the one gate of the Game Top-up review: every payment render
 * (confirmation, USDT submenu, wallet menu, the end of a wizard or the voucher
 * conversation, the re-render after a stale pay tap) comes through here, so
 * account data the buyer has not yet confirmed on the review screen gets the
 * review instead, and no quote is minted. The caller then sees null and draws
 * nothing more.
 */
export async function quoteConfirmation(
  ctx: MyContext,
  productId: number,
  quantity: number,
  rate: Decimal | null,
  loadedProduct?: CheckoutDenomination,
): Promise<QuotedRender | null> {
  const product = loadedProduct ?? (await availableCheckoutDenomination(ctx, productId));
  if (!product) {
    clearQuote(ctx);
    return null;
  }
  if (reviewPending(ctx, productId, quantity, product)) {
    clearQuote(ctx);
    await renderAccountReview(ctx, productId, quantity, product);
    return null;
  }
  const r = await computeConfirmation(ctx, productId, quantity, rate, product);
  if (!r) {
    clearQuote(ctx);
    return null;
  }
  const nonce = newQuoteNonce(ctx.session.scratch[QUOTE_NONCE_KEY], ctx.session.scratch[WALLET_PAID_NONCE_KEY]);
  ctx.session.scratch[QUOTE_KEY] = r.subtotalBeforeWallet.toFixed();
  ctx.session.scratch[QUOTE_NONCE_KEY] = nonce;
  ctx.session.scratch[QUOTE_FOR_KEY] = quoteKeyFor(productId, quantity);
  return { ...r, nonce };
}

/** Which screen a pay button lives on, so a refused tap re-renders that one. */
type PayScreen = "confirm" | "usdt";

/** Options for a payment-screen render. `priceChanged` adds the line telling
 *  the buyer the total moved since the screen they tapped. */
interface PayScreenOptions {
  priceChanged?: boolean;
}

async function renderPayScreen(
  ctx: MyContext,
  productId: number,
  quantity: number,
  screen: PayScreen,
  opts: PayScreenOptions = {},
): Promise<void> {
  if (screen === "usdt") await showUsdtMethods(ctx, productId, quantity, opts);
  else await showOrderConfirmation(ctx, productId, quantity, opts);
}

/**
 * The stored quote as an `expectedTotal`, when the tap came from the render
 * that stored it: the tap's `nonce` (the pay callback's last segment) equals the
 * stored nonce and the quote prices this product and quantity. Otherwise the
 * tap is stale and pays nothing: there is no quote (a session from before the
 * price lock, or one that lost its scratch), the button is from an older render
 * (a tap queued behind a "price changed" re-render, or a bubble from before
 * the nonce existed, which carries none), or the quote is for another product
 * or quantity. Any of those re-renders the payment screen with the stale-screen
 * toast and returns null; the re-render issues a new nonce, so only a tap from
 * the screen now shown can pay.
 */
async function quoteForTap(
  ctx: MyContext,
  productId: number,
  quantity: number,
  screen: PayScreen,
  nonce: string | undefined,
): Promise<ExpectedTotal | null> {
  const scratch = ctx.session.scratch;
  const raw = scratch[QUOTE_KEY];
  const stored = scratch[QUOTE_NONCE_KEY];
  const bound =
    typeof raw === "string" &&
    QUOTE_SHAPE.test(raw) &&
    typeof nonce === "string" &&
    NONCE_SHAPE.test(nonce) &&
    nonce === stored &&
    scratch[QUOTE_FOR_KEY] === quoteKeyFor(productId, quantity);
  if (bound && !(await accountInputStillCurrent(ctx, productId, quantity))) {
    logger.info(
      { userId: ctx.session.dbUser?.id, productId, quantity },
      "Refused a bot pay tap because the denomination's account input settings changed after the buyer entered their details; the details are cleared and asked for again.",
    );
    // Cleared here, not left to a re-render: the USDT submenu re-render keeps
    // the data (it has no owner check), so it would mint a new nonce over the
    // same stale details and every next pay tap would be refused again. The
    // confirmation entry then asks for the details on every rail alike.
    clearAccountInput(ctx);
    await answerCallbackOnce(ctx, { text: t(ctx, "error.stale_screen") });
    await showOrderConfirmation(ctx, productId, quantity);
    return null;
  }
  if (bound) return { currency: OrderCurrency.IDR, amount: raw };
  await answerCallbackOnce(ctx, { text: t(ctx, "error.stale_screen") });
  await renderPayScreen(ctx, productId, quantity, screen);
  return null;
}

/**
 * The typed account data in the session was entered for the denomination's
 * CURRENT input settings (fields, provider mapping, nickname game code), or
 * there is none. `createOrderDirect` re-validates the data against the current
 * fields, which catches an added, removed or tightened field, but not a remap
 * or a relabel under the same keys: that would store the old answers under the
 * new meaning. A mismatch clears the data (`quoteForTap`) and asks for it
 * again through `showOrderConfirmation`, whichever screen the tap came from.
 */
async function accountInputStillCurrent(ctx: MyContext, productId: number, quantity: number): Promise<boolean> {
  const scratch = ctx.session.scratch;
  if (typeof scratch.customerData !== "string") return true;
  const product = await getDenominationWithProduct(prisma, productId);
  return product !== null && scratch.customerInputOwner === inputOwnerOf(productId, quantity, product);
}

/**
 * The order was refused because its total is no longer the one quoted. Nothing
 * was written (the check runs before the order row, the stock reservation, the
 * voucher use or the wallet debit), so the checkout attempt stays as it was:
 * same `customerData`, voucher and `checkoutIntentId`. The same bubble is
 * re-rendered with the new total and a "price changed" line, and the buyer's
 * next tap is their confirmation of it.
 *
 * The old quote is dropped, not replaced by the new total: only the render
 * itself stores a quote (with a fresh nonce), so when it does not happen (the
 * product went out of stock or unavailable, or the checkout diverted to a
 * wizard) no quote is left for a screen the buyer never saw.
 */
async function showChangedQuote(
  ctx: MyContext,
  e: QuoteMismatchError,
  productId: number,
  quantity: number,
  screen: PayScreen,
): Promise<void> {
  logger.info(
    { userId: ctx.session.dbUser?.id, productId, quantity },
    `Refused a bot checkout because the total changed from the quoted ${e.expectedTotal} to ${e.currentTotal} ${e.currency} after the payment screen was shown; showing the new total so the buyer can confirm it.`,
  );
  clearQuote(ctx);
  await renderPayScreen(ctx, productId, quantity, screen, { priceChanged: true });
}

/** The "price changed" line above the summary, with the newly quoted total. */
function priceChangedLine(ctx: MyContext, r: ConfirmRender, prices: UserPriceFormatter, opts: PayScreenOptions): string {
  if (!opts.priceChanged) return "";
  return t(ctx, "checkout.price_changed", { total: prices.price(r.subtotalBeforeWallet) }) + "\n\n";
}

// ---------------------------------------------------------------------------
// Game Top-up review screen: what the buyer typed, before the payment screen
// ---------------------------------------------------------------------------

/** True when a category group is Game Top-up, through the same resolver every
 *  service switch uses (a legacy null group resolves to Premium Apps). */
export function isGameTopupGroup(group: string | null | undefined): boolean {
  return serviceForCategoryGroup((group ?? null) as CategoryGroup | null).id === "game_topup";
}

/** What the advisory nickname lookup said about the typed account, kept for
 *  the review screen only (display state, never part of the order). */
export type NicknameCheck = "found" | "not_found" | "unchecked";

/**
 * Session keys of the review screen, cleared with the account data they
 * describe (`clearPlayerInputScratch`, the owner-change reset below, Change
 * details):
 * - `reviewShownFor`: the input owner (see `inputOwnerOf`) whose review the
 *   buyer passed with Continue. While it equals the current owner, the
 *   checkout shows the payment screen; otherwise it shows the review first.
 * - `verifiedNickname`: the account name the lookup found, display only.
 * - `nicknameCheck`: a `NicknameCheck`.
 */
export const REVIEW_SCRATCH_KEYS = ["reviewShownFor", "verifiedNickname", "nicknameCheck"] as const;

/** The configuration the buyer's account data was typed for: product,
 *  quantity and the denomination's input settings. Data typed for another
 *  owner is never reused. */
function inputOwnerOf(productId: number, quantity: number, product: CheckoutDenomination): string {
  return JSON.stringify([productId, quantity, product.additionalFields, product.providerInputMapping, product.nicknameCheckGameCode]);
}

/** Forget the typed account data and everything bound to it: the review
 *  state, the checkout intent and the quote. */
function clearAccountInput(ctx: MyContext): void {
  for (const key of ["customerData", "customerInputOwner", "prefilledCustomerDataUnit", "checkoutIntentId", ...REVIEW_SCRATCH_KEYS]) {
    delete ctx.session.scratch[key];
  }
  clearQuote(ctx);
}

/** The product asks for account data before payment (the info wizard's
 *  condition in showOrderConfirmation) and the session holds none. */
function accountInputMissing(ctx: MyContext, product: CheckoutDenomination): boolean {
  return (product.deliveryType === DeliveryType.MANUAL_WITH_INFO || !!product.additionalFields) && !ctx.session.scratch.customerData;
}

/** The account data in the session belongs to this Game Top-up product and
 *  quantity, so its review screen (and its buttons) are current. */
function reviewIsCurrent(ctx: MyContext, productId: number, quantity: number, product: CheckoutDenomination): boolean {
  const scratch = ctx.session.scratch;
  return (
    isGameTopupGroup(product.product.category.group) &&
    typeof scratch.customerData === "string" &&
    scratch.customerInputOwner === inputOwnerOf(productId, quantity, product)
  );
}

/** Game Top-up account data the buyer has not yet confirmed on the review
 *  screen: a payment render shows the review instead (quoteConfirmation). */
function reviewPending(ctx: MyContext, productId: number, quantity: number, product: CheckoutDenomination): boolean {
  const scratch = ctx.session.scratch;
  return (
    isGameTopupGroup(product.product.category.group) &&
    typeof scratch.customerData === "string" &&
    scratch.reviewShownFor !== inputOwnerOf(productId, quantity, product)
  );
}

/**
 * The longest review body, in characters of HTML, that is sent. Telegram
 * allows 4096 characters of text; the HTML is never shorter than the text it
 * renders, and a cut body (util/chat.ts truncateText) could split a tag or an
 * entity, which Telegram refuses outright. A longer review is not cut: a
 * short "too large" screen replaces it.
 */
const REVIEW_BODY_BUDGET = 3500;

/**
 * The Game Top-up review screen: game (edition and region only when the
 * product has them and that browse level was not skipped), pack, quantity
 * when above one, every account field on its own labelled line (per unit when
 * buying several, so a value that slid into the wrong field is easy to spot),
 * the nickname the lookup verified or a warning when it definitively found no
 * account, and the total in the buyer's display currency. Buttons: Continue to
 * payment, Change details, Back.
 *
 * It never pays and stores no quote: Continue renders the payment screen,
 * which stores its own quote and nonce. Any stored quote is dropped here, so
 * the pay buttons of an earlier payment screen stop paying once the review is
 * back on screen. One message: a tap edits the tapped bubble, typed input
 * edits the wizard bubble (menuAnchor).
 */
export async function renderAccountReview(
  ctx: MyContext,
  productId: number,
  quantity: number,
  loadedProduct?: CheckoutDenomination,
): Promise<void> {
  const lang = ctx.session.lang;
  const product = loadedProduct ?? (await availableCheckoutDenomination(ctx, productId));
  if (!product) return;
  const scratch = ctx.session.scratch;
  if (!reviewIsCurrent(ctx, productId, quantity, product)) {
    // The data was typed for another configuration (an admin changed the
    // fields meanwhile): never show it as this product's account.
    clearAccountInput(ctx);
    await menuAnchor(ctx, t(ctx, "error.try_again"), ckb.backToMain(lang));
    return;
  }
  clearQuote(ctx);

  const rate = await currentUsdtRate();
  const r = await computeConfirmation(ctx, productId, quantity, rate, product);
  if (!r) return;
  const prices = ctxPriceFormatter(ctx, rate);

  const lines: string[] = [t(ctx, "checkout.review_title"), ""];
  lines.push(t(ctx, "checkout.review_game", { game: esc(product.product.name) }));
  const variant = product.product.gameVariant?.trim();
  if (variant && !scratch.gameVariantDimensionSkipped) lines.push(t(ctx, "checkout.review_variant", { variant: esc(variant) }));
  const region = product.product.gameRegion?.trim();
  if (region && !scratch.gameRegionDimensionSkipped) lines.push(t(ctx, "checkout.review_region", { region: esc(region) }));
  lines.push(t(ctx, "checkout.review_pack", { pack: esc(product.name) }));
  if (quantity > 1) lines.push(t(ctx, "checkout.review_qty", { qty: quantity }));

  const fields = parseAdditionalFields(product.additionalFields);
  const units = parseCustomerData(scratch.customerData as string);
  units.forEach((unit, i) => {
    lines.push("");
    if (quantity > 1) lines.push(t(ctx, "checkout.review_unit", { unit: i + 1 }));
    for (const field of fields) {
      const value = unit[field.key];
      if (!value) continue;
      const label = esc((field.label as Record<string, string>)[lang] ?? field.label.en);
      lines.push(t(ctx, "checkout.review_field", { label, value: esc(value) }));
    }
    // The lookup checks the first unit's account, so its result sits there,
    // saying so when there are other units it did not check.
    if (i === 0) {
      const nickname = scratch.verifiedNickname;
      let checked = false;
      if (scratch.nicknameCheck === "found" && typeof nickname === "string" && nickname) {
        lines.push(t(ctx, "checkout.review_nickname", { nickname: esc(nickname) }));
        checked = true;
      } else if (scratch.nicknameCheck === "not_found") {
        lines.push(t(ctx, "checkout.review_not_found"));
        checked = true;
      }
      if (checked && quantity > 1) lines.push(t(ctx, "checkout.review_first_unit_only"));
    }
  });

  lines.push("");
  // An applied voucher (or the reason one was just dropped) explains the
  // total, as on the payment screen.
  if (r.voucherLine) lines.push(r.voucherLine.trimEnd());
  lines.push(t(ctx, "checkout.review_total", { total: prices.price(r.subtotalBeforeWallet) }) + prices.rateNotice(lang));
  lines.push("", t(ctx, "hint.review"));
  const body = lines.join("\n");
  if (body.length > REVIEW_BODY_BUDGET) {
    // Fail closed: never truncated account data next to a live Continue.
    await menuAnchor(ctx, t(ctx, "checkout.review_too_large"), ckb.accountReviewTooLargeKb(productId, quantity, lang));
    return;
  }
  await menuAnchor(ctx, body, ckb.accountReviewKb(productId, quantity, lang));
}

/**
 * Continue to payment (`v1:rev:go:<pid>:<qty>`): mark this data's review as
 * passed and render the existing payment screen, which stores the quote and
 * nonce its pay buttons carry. From then on every way back to the payment
 * screen (Back, voucher, wallet, Buy again) shows the payment screen, not the
 * review. A second tap renders it once more; it never creates an order. A tap
 * for data that is gone or belongs to another quantity is stale.
 */
export async function reviewContinue(ctx: MyContext, productId: number, quantity: number): Promise<void> {
  const product = await availableCheckoutDenomination(ctx, productId);
  if (!product) return;
  if (!reviewIsCurrent(ctx, productId, quantity, product)) {
    await answerCallbackOnce(ctx, { text: t(ctx, "error.stale_screen") });
    return;
  }
  ctx.session.scratch.reviewShownFor = inputOwnerOf(productId, quantity, product);
  await showOrderConfirmation(ctx, productId, quantity);
}

/**
 * Change details (`v1:rev:chg:<pid>:<qty>`): forget the typed data, the
 * review state, the quote and the checkout intent (a new data set must not
 * share an intent id with the old one), and the voucher and wallet toggles
 * (the next review must price the new data plainly, not with a choice made
 * for the old one), then go through the checkout gate again, which re-enters
 * the input conversation and edits this bubble into the prompt.
 */
export async function reviewChangeDetails(ctx: MyContext, productId: number, quantity: number): Promise<void> {
  const product = await availableCheckoutDenomination(ctx, productId);
  if (!product) return;
  if (!reviewIsCurrent(ctx, productId, quantity, product)) {
    await answerCallbackOnce(ctx, { text: t(ctx, "error.stale_screen") });
    return;
  }
  clearAccountInput(ctx);
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  await showOrderConfirmation(ctx, productId, quantity);
}

export async function showOrderConfirmation(
  ctx: MyContext,
  productId: number,
  quantity: number,
  opts: PayScreenOptions = {},
): Promise<void> {
  const lang = ctx.session.lang;

  const product = await availableCheckoutDenomination(ctx, productId);
  if (!product) return;
  const inputOwner = inputOwnerOf(productId, quantity, product);
  if (ctx.session.scratch.customerData && ctx.session.scratch.customerInputOwner !== inputOwner) {
    clearAccountInput(ctx);
  }
  // Stock rows only ever exist for local-inventory SKUs
  // (@app/core/productAvailability; order creation skips reservation for the
  // rest) — running this check for a provider (e.g. auto + Digiflazz) or
  // manual SKU would always see 0 available and falsely reject the purchase
  // at the very first screen.
  if (usesLocalInventory(product)) {
    const stock = await countAvailableStock(prisma, productId);
    if (stock < quantity) {
      // Stock disappeared under the user. Toast, then replace the now-invalid
      // confirmation bubble with an out-of-stock notice + a forward action so the
      // dead "Confirm & Pay" button is gone (never strand the user).
      await answerCallbackOnce(ctx, { text: t(ctx, "error.out_of_stock", { product: product.name }), show_alert: true });
      await smartEdit(
        ctx,
        t(ctx, "error.out_of_stock", { product: esc(product.name) }),
        ckb.backToMain(lang),
      );
      return;
    }
  }

  // Game Top-up orders that need account data per unit are capped, before any
  // wizard (nickname check or info collection) is entered.
  if (
    isGameTopupGroup(product.product.category.group) &&
    quantity > MAX_GAME_ACCOUNT_UNITS &&
    parseAdditionalFields(product.additionalFields).length > 0
  ) {
    await smartEdit(ctx, t(ctx, "checkout.account_units_cap", { max: MAX_GAME_ACCOUNT_UNITS }), ckb.backToPackKb(productId, lang));
    return;
  }

  // Game Top-Up nickname-check gate — resolved once, ahead of the
  // deliveryType branches below, because it can now preempt EITHER of them:
  // for a product whose game resolves to a nickname-check gameCode (admin
  // override or catalog auto-detect) AND KokinPay credentials are
  // configured, the live check wizard replaces whatever wizard that
  // deliveryType would otherwise show (manual_with_info's customerInfo
  // custom-fields wizard, or nothing at all for auto). See
  // resolveNicknameGate's own doc comment for the override-then-auto-detect
  // precedence rule this shares with the storefront's identical gate
  // (apiTopup.ts) and nicknameCheck.ts's own defensive re-check.
  //
  // The extra getDenominationWithProduct join below now runs for
  // MANUAL_WITH_INFO products too (previously only AUTO) — expected and
  // fine: the vast majority of products resolve to no gameCode at all, so
  // this join is the ONLY added cost for them, and
  // buildNicknameProviderEntries is never even called (see the `if
  // (gameCode)` short-circuit) — zero behavior change, by construction, for
  // every unconfigured product, regardless of delivery type.
  if (!ctx.session.scratch.customerData) {
    const withGame = product;
    // Same rule as the storefront's own gate (apiTopup.ts POST
    // /topup/check-account) — shared via resolveNicknameGate so this gate
    // can never drift from the storefront's or nicknameCheck.ts's own copy.
    const { gameCode } = resolveNicknameGate(withGame);
    if (gameCode) {
      const entries = await buildNicknameProviderEntries(prisma, gameCode);
      if (entries.length > 0) {
        ctx.session.scratch.pendingNicknameProductId = productId;
        ctx.session.scratch.pendingNicknameQuantity = quantity;
        await ctx.conversation.enter("nicknameCheck");
        return;
      }
    }
  }

  // manual_with_info: the buyer must fill the SKU's custom fields BEFORE
  // payment. Divert to the single-bubble info-collection wizard the first
  // time through — only reached here when the nickname-check gate above
  // didn't already divert; once it completes it stashes the answers in
  // scratch.customerData and re-enters here via renderOrderConfirmation, so
  // this branch doesn't fire again for the same checkout attempt. A buyer who
  // backs out of quantity/product and re-taps Buy re-triggers this gate,
  // which is correct (customerData was never set for the abandoned attempt).
  if (accountInputMissing(ctx, product)) {
    ctx.session.scratch.pendingInfoProductId = productId;
    ctx.session.scratch.pendingInfoQuantity = quantity;
    await ctx.conversation.enter("customerInfo");
    return;
  }

  const rate = await currentUsdtRate();
  const r = await quoteConfirmation(ctx, productId, quantity, rate, product);
  if (!r) return;

  // Mint the checkoutIntentId for this attempt the first time the "Confirm &
  // Pay" bubble actually renders (not on the diversion/early-return branches
  // above, which never show it) — reused as-is across every re-render of this
  // SAME attempt (voucher entry, wallet toggle, the USDT submenu) so a single
  // attempt always maps to one id, and cleared by every buyNow*/
  // completeOrderWithWallet handler once an order is actually created (A1 —
  // see DuplicateCheckoutIntentError in packages/db/src/crud/orders.ts).
  if (typeof ctx.session.scratch.checkoutIntentId !== "string") {
    ctx.session.scratch.checkoutIntentId = randomUUID();
  }

  const rails = await offerableRails(r.subtotal, rate);
  const prices = ctxPriceFormatter(ctx, rate);
  await smartEdit(
    ctx,
    priceChangedLine(ctx, r, prices, opts) + confirmOrderText(ctx, r, quantity, closingLineFor(ctx, r, rails), prices, qrisFeeFor(r, rails)),
    ckb.orderConfirmKb(
      productId,
      quantity,
      lang,
      r.voucherCode,
      rails.binance,
      rails.bybit,
      rails.tokopay,
      rails.paydisini,
      rails.nowpayments,
      rails.bybitBsc,
      r.idrBalance,
      r.usdtBalance,
      r.walletDeduction,
      r.fullyCovered,
      r.nonce,
    ),
  );
}

/**
 * The confirmation bubble's closing line. Normally "Proceed to payment?" (or
 * the Complete Order prompt when nothing is left to pay), but when the order's
 * total clears no configured rail's minimum, the screen would otherwise show a
 * summary with no payment button and no explanation — so the slot that exists
 * to say what happens next says exactly that instead (M11).
 */
function closingLineFor(ctx: MyContext, r: ConfirmRender, rails: OfferableRails): string {
  if (!r.fullyCovered && !rails.any) return t(ctx, "checkout.no_method_for_total");
  return r.closingLine;
}

/**
 * TokoPay adds its own admin fee on top of the order total, so when QRIS is
 * offered the confirmation shows an ESTIMATED fee and grand total before the QR
 * exists. Display only: the QR caption shows TokoPay's exact amount and is what
 * payment is matched against. Null when no QRIS line should be shown.
 */
function qrisFeeFor(r: ConfirmRender, rails: OfferableRails): Decimal | null {
  if (!rails.tokopay || r.fullyCovered || !r.subtotal.greaterThan(0)) return null;
  return estimateQrisFee(r.subtotal);
}

/**
 * The "Confirm Order" summary body shared by every render of it. Unit price
 * and total are canonical IDR, shown in the buyer's display currency (one
 * conversion here); the wallet line stays in the wallet's own currency.
 */
function confirmOrderText(
  ctx: MyContext,
  r: ConfirmRender,
  quantity: number,
  closingLine: string,
  prices: UserPriceFormatter,
  qrisFee: Decimal | null = null,
): string {
  const common = {
    product: esc(r.productName),
    qty: quantity,
    voucher_line: r.voucherLine,
    wallet_line: r.walletLine,
    total: prices.price(r.subtotal),
    closing_line: closingLine,
  };
  const body =
    qrisFee === null
      ? t(ctx, "checkout.confirm_order", { ...common, unit_price: r.unitPriceText })
      : t(ctx, "checkout.confirm_order_qris", {
          ...common,
          unit_price: quantity > 1 ? `${r.unitPriceText} × ${quantity}` : r.unitPriceText,
          fee: prices.price(qrisFee),
          grand_total: prices.price(r.subtotal.plus(qrisFee)),
        });
  return body + prices.rateNotice(ctx.session.lang);
}

/**
 * Render the confirmation at the end of a wizard (Game ID / Zone, voucher
 * entry, nickname check) into the wizard's own bubble: a tap edits the tapped
 * bubble, typed input edits `session.menuMsgId` (menuAnchor). Only when that
 * bubble is gone does it send one new message, which becomes the anchor and
 * retires the old keyboard (editAnchor/smartEdit do both).
 */
export async function renderOrderConfirmation(
  ctx: MyContext,
  productId: number,
  quantity: number,
  /** `shortNotice`: what `notice` shrinks to when the screen must fit a photo caption. */
  opts?: { notice?: string; shortNotice?: string },
): Promise<void> {
  const lang = ctx.session.lang;
  const rate = await currentUsdtRate();
  const r = await quoteConfirmation(ctx, productId, quantity, rate);
  if (!r) return;
  // Same mint as showOrderConfirmation. The wizards reach the summary here,
  // not through showOrderConfirmation, and clearPlayerInputScratch drops any
  // earlier id on the way, so without this a wizard-path order carried no
  // checkoutIntentId and lost the duplicate-intent guard.
  if (typeof ctx.session.scratch.checkoutIntentId !== "string") {
    ctx.session.scratch.checkoutIntentId = randomUUID();
  }
  const rails = await offerableRails(r.subtotal, rate);
  const prices = ctxPriceFormatter(ctx, rate);
  const body = confirmOrderText(ctx, r, quantity, closingLineFor(ctx, r, rails), prices, qrisFeeFor(r, rails));
  const notice = opts?.notice;
  // On a photo anchor the whole screen is a caption (MAX_CAPTION_LEN). The
  // summary itself never gives way; the notice shrinks to its short form, and
  // is dropped only when even that does not fit.
  const captionText = notice
    ? fitSections(
        [
          {
            text: notice,
            dropRank: 1,
            shrink: (budget) => (opts?.shortNotice && opts.shortNotice.length <= budget ? opts.shortNotice : null),
          },
          { text: body },
        ],
        MAX_CAPTION_LEN,
      )
    : undefined;
  await menuAnchor(
    ctx,
    (notice ? notice + "\n\n" : "") + body,
    ckb.orderConfirmKb(
      productId,
      quantity,
      lang,
      r.voucherCode,
      rails.binance,
      rails.bybit,
      rails.tokopay,
      rails.paydisini,
      rails.nowpayments,
      rails.bybitBsc,
      r.idrBalance,
      r.usdtBalance,
      r.walletDeduction,
      r.fullyCovered,
      r.nonce,
    ),
    { captionText },
  );
}

/**
 * USDT payment submenu — keeps the order-summary bubble but swaps the keyboard
 * for the USDT rails (Binance Transfer / Bybit Internal Transfer / Bybit BSC
 * on-chain / NOWPayments). Reached from the "USDT" entry on the confirmation
 * screen; Back returns to {@link showOrderConfirmation}.
 */
export async function showUsdtMethods(
  ctx: MyContext,
  productId: number,
  quantity: number,
  opts: PayScreenOptions = {},
): Promise<void> {
  const lang = ctx.session.lang;
  const product = await availableCheckoutDenomination(ctx, productId);
  if (!product) return;
  if (accountInputMissing(ctx, product)) {
    // No account data for a product that needs it (cleared after a refused
    // tap, or never typed): the confirmation entry asks for it, so the USDT
    // rails never draw pay buttons over an order with no account.
    await showOrderConfirmation(ctx, productId, quantity, opts);
    return;
  }
  const rate = await currentUsdtRate();
  const r = await quoteConfirmation(ctx, productId, quantity, rate, product);
  if (!r) return;

  const rails = await offerableRails(r.subtotal, rate);
  const prices = ctxPriceFormatter(ctx, rate);
  await smartEdit(
    ctx,
    priceChangedLine(ctx, r, prices, opts) + confirmOrderText(ctx, r, quantity, closingLineFor(ctx, r, rails), prices),
    ckb.usdtMethodsKb(productId, quantity, lang, rails.binance, rails.bybit, rails.nowpayments, rails.bybitBsc, r.nonce),
  );
}

/**
 * Wallet-credit submenu — keeps the order-summary bubble but swaps the
 * keyboard for walletCreditKb (IDR / USDT credit options). Reached from the
 * "Use Wallet Credit" entry on the confirmation screen; Back returns to
 * showOrderConfirmation.
 */
export async function showWalletCreditMenu(ctx: MyContext, productId: number, quantity: number): Promise<void> {
  const lang = ctx.session.lang;
  const rate = await currentUsdtRate();
  const r = await quoteConfirmation(ctx, productId, quantity, rate);
  if (!r) return;

  await smartEdit(
    ctx,
    confirmOrderText(ctx, r, quantity, r.closingLine, ctxPriceFormatter(ctx, rate)),
    ckb.walletCreditKb(productId, quantity, lang, r.idrBalance, r.useWalletIdr, r.usdtBalance, r.useWalletUsdt),
  );
}

/**
 * Toggle one currency's wallet credit on/off from the wallet submenu. Wallet
 * credit is all-or-nothing: it can only be turned on when the balance covers
 * the *entire* order. If it doesn't, we refuse with a blocking popup and leave
 * the toggle off (the customer can still pay via a gateway). Turning a credit
 * on clears the other currency's flag — a single order spends only one
 * currency's balance (packages/db/src/crud/orders.ts's releaseOrderHolds
 * refunds by order.currency, so mixing the two would misdirect a refund).
 */
export async function toggleWalletCredit(
  ctx: MyContext,
  productId: number,
  quantity: number,
  currency: "IDR" | "USDT",
): Promise<void> {
  // Turning a currently-active credit back off never needs a coverage check —
  // just clear it and re-render (gateway buttons return underneath).
  const isActive = currency === "IDR" ? ctx.session.scratch.useWalletIdr : ctx.session.scratch.useWalletUsdt;
  if (isActive) {
    if (currency === "IDR") ctx.session.scratch.useWalletIdr = false;
    else ctx.session.scratch.useWalletUsdt = false;
    // Land on the confirmation screen (gateway buttons return) rather than the
    // picker — the customer just changed their mind about wallet credit.
    await showOrderConfirmation(ctx, productId, quantity);
    return;
  }

  // Turning on — check the balance covers the full order in the chosen
  // currency. subtotalBeforeWallet is captured before any credit is applied,
  // so this is correct even if the other currency's flag is currently on.
  const rate = await currentUsdtRate();
  const r = await computeConfirmation(ctx, productId, quantity, rate);
  if (!r) return;
  const covers =
    currency === "IDR"
      ? r.idrBalance.greaterThanOrEqualTo(r.subtotalBeforeWallet)
      : rate !== null && r.usdtBalance.greaterThanOrEqualTo(usdtFromIdr(r.subtotalBeforeWallet, rate));
  if (!covers) {
    if (ctx.callbackQuery)
      await ctx.answerCallbackQuery({ text: t(ctx, "checkout.wallet_insufficient_full"), show_alert: true });
    return;
  }

  if (currency === "IDR") {
    ctx.session.scratch.useWalletIdr = true;
    ctx.session.scratch.useWalletUsdt = false;
  } else {
    ctx.session.scratch.useWalletUsdt = true;
    ctx.session.scratch.useWalletIdr = false;
  }
  // Credit picked → go straight to the confirmation screen with the "Complete
  // Order" button, instead of re-rendering the picker (which would list the
  // just-chosen credit row again alongside the confirm action).
  await showOrderConfirmation(ctx, productId, quantity);
}

/**
 * Settle a gateway tap made while a wallet-credit flag is still set (A3, money
 * audit). Returns true when the tap was refused and the screen replaced; the
 * caller must then stop.
 *
 * Wallet credit in the bot is all-or-nothing, and a credit that applies brings
 * the total to zero, which collapses the confirmation keyboard to Complete
 * Order (`orderConfirmKb`). So every bubble that carries a gateway button was
 * rendered with NO credit applied, and the gateway handlers never spend credit
 * — they used to pass the whole balance whenever a flag was set, which on a
 * tap from an older bubble either debited the full order and left only the
 * unique cents payable, or debited the balance partially once the total had
 * grown past it. With a flag set, the same `computeConfirmation` that drew the
 * current screen decides which of two things happened:
 *  - the credit still covers the order: the tap came from a bubble older than
 *    the buyer's own choice to pay with credit, so refuse it and show the
 *    current Complete Order screen rather than guess which they meant;
 *  - the credit no longer covers it (voucher removed, balance moved): the
 *    current screen already shows the full price with no credit, which is
 *    what the buyer tapped, so drop the dead flag and let the order proceed.
 */
async function refuseGatewayTapOverWalletCredit(ctx: MyContext, productId: number, quantity: number): Promise<boolean> {
  const scratch = ctx.session.scratch;
  if (!scratch.useWalletIdr && !scratch.useWalletUsdt) return false;
  const priced = await computeConfirmation(ctx, productId, quantity, await currentUsdtRate());
  // Null means the denomination is no longer buyable, and that helper has
  // already replaced the screen saying so.
  if (priced === null) return true;
  if (priced.walletDeduction) {
    await answerCallbackOnce(ctx, { text: t(ctx, "error.stale_screen") });
    await showOrderConfirmation(ctx, productId, quantity);
    return true;
  }
  delete scratch.useWalletIdr;
  delete scratch.useWalletUsdt;
  return false;
}

/**
 * Binance Internal Transfer: create the order, show UID + note instructions
 * (edited in place), and store the message anchor so the poller can edit it to
 * a success message once the transfer is auto-confirmed.
 */
export async function buyNowInternal(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const rate = await currentUsdtRate();
  const cfg = await resolveBinanceInternalConfig(prisma);
  if (!cfg.enabled || !rate) {
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  const pendingCount = await countUserPendingOrders(prisma, info.id);
  if (pendingCount >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.BINANCE_INTERNAL)) return;
  if (await refuseGatewayTapOverWalletCredit(ctx, productId, quantity)) return;
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "usdt", nonce);
  if (!expectedTotal) return;

  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;
  let order: Awaited<ReturnType<typeof createInternalOrder>>;
  try {
    order = await prisma.$transaction((tx) =>
      createInternalOrder(tx, {
        channel: "bot",
        user: { id: user.id, role: user.role },
        productId,
        quantity,
        voucherCode,
        rate,
        customerData,
        checkoutIntentId,
        expectedTotal,
      }),
    );
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "usdt");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    throw e;
  }
  if (!order || !order.paymentRef) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  // Trustance Phase A Task A2b: record this attempt in the Payment ledger,
  // now that the order (and its paymentRef note) has actually been created.
  // Best-effort and never blocking — the Order row (paymentRef/paymentMethod)
  // is still the source of truth every rail's own poller reads; a ledger
  // hiccup here must never stop the buyer from seeing their payment
  // instructions.
  try {
    await createPaymentAttempt(prisma, {
      orderId: order.id,
      method: PaymentMethod.BINANCE_INTERNAL,
      amount: order.totalAmount,
      currency: order.currency,
      reference: order.paymentRef,
    });
  } catch (err) {
    logger.warn({ err }, `Could not record a Payment ledger row for order ${order.orderCode}'s Binance Internal attempt — the order itself is unaffected, this only leaves the new ledger table without a row for it`);
  }
  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — a failed attempt above (out of stock, etc.) leaves them
  // for a retry.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // The charged amount is USDT; show the central-IDR equivalent beside it
  // (totalAmount × the fxRate snapshot, which includes the unique cents).
  const fxRate = order.fxRate != null ? new Decimal(order.fxRate) : rate;
  const idrLine = ` (≈ ${formatIdrFor(new Decimal(order.totalAmount).times(fxRate), ctx.session.lang)})`;
  const expiry = order.expiresAt
    ? `${localize(order.expiresAt, "yyyy-LL-dd HH:mm")} WIB`
    : `${config.INTERNAL_PAYMENT_WINDOW_MINUTES}m`;

  const text = t(ctx, "checkout.internal_instructions", {
    code: order.paymentRef,
    uid: esc(cfg.receiveUid),
    note: order.paymentRef,
    amount: price(order.totalAmount),
    idr_line: idrLine,
    expiry,
  }) + minAmountNote(ctx, cfg.minAmount, "USDT");
  await smartEdit(
    ctx,
    text,
    ckb.proofCancelKb(order.id, lang, true, { uid: cfg.receiveUid, note: order.paymentRef }),
  );
  // Anchor the instructions message so the poller can flip it to success.
  await anchorPaymentMessage(ctx, order.id, ctx.chat!.id, menuBubbleKind(ctx));
  // Latency optimization: an extra poll right now, on top of the regular
  // timer, so this fresh order's first check doesn't wait for the next tick.
  internalImmediatePoll(ctx.api);
  await logCheckoutAudit(prisma, ctx, {
    action: "order_create",
    customerId: user.id,
    targetId: order.id,
    details: "Created order via Telegram checkout (Binance Internal Transfer).",
  });
}

/**
 * Bybit Internal Transfer (UID→UID, off-chain, instant): create the order,
 * show the UID + the exact amount to send (no memo — matching is by amount),
 * and anchor the message so the deposit poller can flip it to success on
 * auto-confirm. See {@link buyNowBybitBsc} for the on-chain BSC alternative.
 */
export async function buyNowBybit(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const rate = await currentUsdtRate();
  const bybit = await resolveBybitConfig(prisma);
  if (!bybit.enabled || !rate) {
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  const pendingCount = await countUserPendingOrders(prisma, info.id);
  if (pendingCount >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.BYBIT)) return;
  if (await refuseGatewayTapOverWalletCredit(ctx, productId, quantity)) return;
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "usdt", nonce);
  if (!expectedTotal) return;

  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;
  let order: Awaited<ReturnType<typeof createBybitOrder>>;
  try {
    order = await prisma.$transaction((tx) =>
      createBybitOrder(tx, {
        channel: "bot",
        user: { id: user.id, role: user.role },
        productId,
        quantity,
        voucherCode,
        rate,
        customerData,
        checkoutIntentId,
        expectedTotal,
      }),
    );
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "usdt");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    throw e;
  }
  if (!order) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  // Trustance Phase A Task A2b: record this attempt in the Payment ledger.
  // No paymentRef on this rail (Internal Transfer carries no memo — matching
  // is by unique amount only), so `reference` stays null. Best-effort and
  // never blocking, same reasoning as buyNowInternal's identical call above.
  try {
    await createPaymentAttempt(prisma, {
      orderId: order.id,
      method: PaymentMethod.BYBIT,
      amount: order.totalAmount,
      currency: order.currency,
      reference: null,
    });
  } catch (err) {
    logger.warn({ err }, `Could not record a Payment ledger row for order ${order.orderCode}'s Bybit Internal Transfer attempt — the order itself is unaffected, this only leaves the new ledger table without a row for it`);
  }
  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — a failed attempt above (out of stock, etc.) leaves them
  // for a retry.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // The charged amount is USDT; show the central-IDR equivalent beside it
  // (totalAmount × the fxRate snapshot, which includes the unique cents).
  const fxRate = order.fxRate != null ? new Decimal(order.fxRate) : rate;
  const idrLine = ` (≈ ${formatIdrFor(new Decimal(order.totalAmount).times(fxRate), ctx.session.lang)})`;
  const expiry = order.expiresAt
    ? `${localize(order.expiresAt, "yyyy-LL-dd HH:mm")} WIB`
    : `${config.BYBIT_PAYMENT_WINDOW_MINUTES}m`;

  const text = t(ctx, "checkout.bybit_instructions", {
    code: order.orderCode,
    uid: esc(bybit.uid),
    amount: price(order.totalAmount),
    idr_line: idrLine,
    expiry,
  }) + minAmountNote(ctx, bybit.minAmount, "USDT");
  await smartEdit(ctx, text, ckb.proofCancelKb(order.id, lang, true));
  // Anchor the instructions message so the poller can flip it to success.
  await anchorPaymentMessage(ctx, order.id, ctx.chat!.id, menuBubbleKind(ctx));
  // Latency optimization: an extra poll right now, on top of the regular
  // timer, so this fresh order's first check doesn't wait for the next tick.
  bybitImmediatePoll(ctx.api);
  await logCheckoutAudit(prisma, ctx, {
    action: "order_create",
    customerId: user.id,
    targetId: order.id,
    details: "Created order via Telegram checkout (Bybit UID transfer).",
  });
}

/**
 * Bybit BSC on-chain (BEP20) deposit: create the order, show the deposit
 * address + chain + the exact amount to send (no memo on BEP20 — matching is
 * by amount), and anchor the message so the deposit poller can flip it to
 * success on auto-confirm. Slower than {@link buyNowBybit} (needs on-chain
 * confirmation, ~1-2 min) but accepts a deposit from any BEP20 wallet/
 * exchange, including a Binance withdrawal.
 */
export async function buyNowBybitBsc(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const rate = await currentUsdtRate();
  const bybitBsc = await resolveBybitBscConfig(prisma);
  if (!bybitBsc.enabled || !rate) {
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  const pendingCount = await countUserPendingOrders(prisma, info.id);
  if (pendingCount >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.BYBIT_BSC)) return;
  if (await refuseGatewayTapOverWalletCredit(ctx, productId, quantity)) return;
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "usdt", nonce);
  if (!expectedTotal) return;

  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;
  let order: Awaited<ReturnType<typeof createBybitBscOrder>>;
  try {
    order = await prisma.$transaction((tx) =>
      createBybitBscOrder(tx, {
        channel: "bot",
        user: { id: user.id, role: user.role },
        productId,
        quantity,
        voucherCode,
        rate,
        customerData,
        checkoutIntentId,
        expectedTotal,
      }),
    );
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "usdt");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    throw e;
  }
  if (!order) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  // Trustance Phase A Task A2b: record this attempt in the Payment ledger.
  // No paymentRef on this rail either (BEP20 on-chain transfers carry no
  // memo — matching is by unique amount only), so `reference` stays null.
  // Best-effort and never blocking, same reasoning as buyNowInternal's
  // identical call above.
  try {
    await createPaymentAttempt(prisma, {
      orderId: order.id,
      method: PaymentMethod.BYBIT_BSC,
      amount: order.totalAmount,
      currency: order.currency,
      reference: null,
    });
  } catch (err) {
    logger.warn({ err }, `Could not record a Payment ledger row for order ${order.orderCode}'s Bybit BSC deposit attempt — the order itself is unaffected, this only leaves the new ledger table without a row for it`);
  }
  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — a failed attempt above (out of stock, etc.) leaves them
  // for a retry.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // The charged amount is USDT; show the central-IDR equivalent beside it
  // (totalAmount × the fxRate snapshot, which includes the unique cents).
  const fxRate = order.fxRate != null ? new Decimal(order.fxRate) : rate;
  const idrLine = ` (≈ ${formatIdrFor(new Decimal(order.totalAmount).times(fxRate), ctx.session.lang)})`;
  const expiry = order.expiresAt
    ? `${localize(order.expiresAt, "yyyy-LL-dd HH:mm")} WIB`
    : `${config.BYBIT_BSC_PAYMENT_WINDOW_MINUTES}m`;

  const text = t(ctx, "checkout.bybit_bsc_instructions", {
    code: order.orderCode,
    address: esc(bybitBsc.depositAddress),
    chain: esc(bybitBsc.chain),
    amount: price(order.totalAmount),
    idr_line: idrLine,
    expiry,
  }) + minAmountNote(ctx, bybitBsc.minAmount, "USDT");
  await smartEdit(ctx, text, ckb.proofCancelKb(order.id, lang, true));
  // Anchor the instructions message so the poller can flip it to success.
  await anchorPaymentMessage(ctx, order.id, ctx.chat!.id, menuBubbleKind(ctx));
  // Latency optimization: an extra poll right now, on top of the regular
  // timer, so this fresh order's first check doesn't wait for the next tick.
  // The real floor here is the on-chain confirmation Bybit itself requires —
  // this only removes the poll-interval delay layered on top of that floor.
  bybitBscImmediatePoll(ctx.api);
  await logCheckoutAudit(prisma, ctx, {
    action: "order_create",
    customerId: user.id,
    targetId: order.id,
    details: "Created order via Telegram checkout (Bybit BSC on-chain deposit).",
  });
}

/** Public origin used for the NOWPayments IPN callback URL (storefront route). */
const shopPublicUrl = (): string | null => config.SHOP_PUBLIC_URL ?? config.PUBLIC_URL ?? null;

/**
 * NOWPayments (hosted USDT invoice) — third USDT-rail auto-confirm option
 * alongside Binance Internal / Bybit. Same order-creation shape as
 * {@link buyNowInternal}/{@link buyNowBybit} (USDT finalize), but the
 * confirmation screen is a hosted invoice page rather than an address/QR: we
 * render an `InlineKeyboard.url(...)` button that opens it, instead of
 * `sendPhoto`. ⚠ Needs the public callback URL configured (DOCS §15.5) or
 * the order will stall then auto-cancel unless the reconcile poller
 * (`payments/nowpaymentsReconcile.ts`) catches it.
 */
export async function buyNowNowpayments(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  const creds = await getNowpaymentsCreds(prisma);
  const rate = await currentUsdtRate();
  const publicUrl = shopPublicUrl();
  if (!creds || !rate || !publicUrl) {
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  const pendingCount = await countUserPendingOrders(prisma, info.id);
  if (pendingCount >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.NOWPAYMENTS)) return;
  if (await refuseGatewayTapOverWalletCredit(ctx, productId, quantity)) return;
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "usdt", nonce);
  if (!expectedTotal) return;

  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;
  let order: Awaited<ReturnType<typeof createOrderDirect>>;
  try {
    order = await prisma.$transaction(async (tx) => {
      const created = await createOrderDirect(tx, { user: { id: user.id, role: user.role }, channel: "bot", productId, quantity, voucherCode, customerData, checkoutIntentId, expectedTotal });
      if (!created) return created;
      return finalizeOrderPayment(tx, created.id, {
        currency: OrderCurrency.USDT,
        rate,
        method: PaymentMethod.NOWPAYMENTS,
      });
    });
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "usdt");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    throw e;
  }
  if (!order) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — a failed attempt above (out of stock, etc.) leaves them
  // for a retry.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // Create the hosted invoice + cache it. order.totalAmount is ALREADY in USDT
  // (finalizeOrderPayment's USDT branch) — pass it straight through as
  // amountUsd, no second conversion.
  //
  // Atomic claim before the external call — this order is visible to the
  // SAME buyer on the storefront (My Orders → Pay) the instant it's created,
  // so its own payView (apps/storefront/src/routes/checkout.ts) could
  // concurrently start creating a NOWPayments invoice for this exact order
  // too. claimGatewaySlot/commitGatewayResult/releaseGatewaySlot (the
  // storefront's existing atomic-claim helpers, packages/db/src/crud/orders.ts)
  // make only one caller ever call the gateway (M-6 fix, backend audit
  // 2026-07-31 — mirrors the Data-2 fix from backend audit 2026-07-07).
  const claimSentinel = await claimGatewaySlot(prisma, order.id);
  if (!claimSentinel) {
    // Lost the claim — another caller (almost certainly the storefront's
    // payView for this same order) is already creating its invoice, so it
    // will land a valid paymentRef shortly. Leave the order alone rather
    // than cancelling it out from under that other caller.
    logger.warn(`Lost the gateway claim for order ${order.orderCode} to a concurrent request — leaving the order for the other caller to finish instead of creating a second NOWPayments invoice`);
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  let gateway;
  try {
    gateway = await createNowpaymentsInvoice(creds, {
      orderId: order.orderCode,
      amountUsd: order.totalAmount,
      ipnCallbackUrl: `${publicUrl.replace(/\/+$/, "")}/pay/nowpayments/callback`,
    });
    // Tagged `gateway: "nowpayments"` to match the cache shape the storefront's
    // own cache-write site produces (apps/storefront/src/routes/checkout.ts) —
    // its parseCachedNowpaymentsGateway() AND the bot's reconcile poller's
    // extractInvoiceId() (payments/nowpaymentsReconcile.ts) both require this
    // discriminator before trusting the cache.
    const committed = await commitGatewayResult(prisma, order.id, claimSentinel, { gateway: "nowpayments", ...gateway });
    if (!committed) {
      logger.warn(`Created a NOWPayments invoice for order ${order.orderCode} but couldn't cache it — the order's payment reference changed elsewhere during the external call.`);
    }
    // Trustance Phase A Task A2b: record this attempt in the Payment ledger,
    // now that the hosted invoice was actually created — `gateway.invoiceId`
    // is NOWPayments' own clean reference, matching what the cache above
    // just committed to Order.paymentRef. Best-effort and never blocking,
    // same reasoning as buyNowInternal's identical call.
    try {
      await createPaymentAttempt(prisma, {
        orderId: order.id,
        method: PaymentMethod.NOWPAYMENTS,
        amount: order.totalAmount,
        currency: order.currency,
        reference: gateway.invoiceId,
      });
    } catch (err) {
      logger.warn({ err }, `Could not record a Payment ledger row for order ${order.orderCode}'s NOWPayments attempt — the order itself is unaffected, this only leaves the new ledger table without a row for it`);
    }
  } catch (err) {
    await releaseGatewaySlot(prisma, order.id, claimSentinel);
    logger.error({ err }, `Failed to create a NOWPayments invoice for order ${order.orderCode} — cancelling the order shell so it doesn't sit as an orphaned pending payment`);
    // The order shell exists but has no payment instructions — cancel it
    // rather than leaving an orphan PENDING_PAYMENT slot (Checkout-3 fix,
    // security audit 2026-06-23).
    await prisma
      .$transaction((tx) => cancelOrder(tx, order!.id, "gateway_create_failed", { type: StockActorType.SYSTEM }))
      .catch(() => {});
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }

  const expiry = order.expiresAt
    ? `${localize(order.expiresAt, "yyyy-LL-dd HH:mm")} WIB`
    : `${config.NOWPAYMENTS_PAYMENT_WINDOW_MINUTES}m`;
  const text = t(ctx, "checkout.nowpayments_instructions", {
    code: order.orderCode,
    amount: price(order.totalAmount),
    expiry,
  }) + minAmountNote(ctx, creds.minAmount, "USDT");

  // No QR/address to render — a hosted invoice is a redirect-UX page, so the
  // payment action is a URL button rather than sendPhoto (the QR/TokoPay/
  // PayDisini pattern doesn't apply here).
  const kb = new InlineKeyboard()
    .url(t(ctx, "checkout.nowpayments_open_invoice"), gateway.invoiceUrl)
    .row()
    .text(t(ctx, "checkout.refresh_status_btn"), ckb.cb("checkout", "refresh", order.id))
    .row()
    .text(t(ctx, "checkout.cancel_order"), ckb.cb("checkout", "cancel", order.id))
    .row()
    .text(t(ctx, "menu.main"), ckb.cb("menu", "main"));
  await smartEdit(ctx, text, kb);
  // Anchor the instructions message so the reconcile poller's admin alerts
  // (and any future success-flip) target the right bubble — mirrors
  // buyNowInternal/buyNowBybit (no countdown ticking here; that's only for
  // the manual Binance Pay screen).
  await anchorPaymentMessage(ctx, order.id, ctx.chat!.id, menuBubbleKind(ctx));
  await logCheckoutAudit(prisma, ctx, {
    action: "order_create",
    customerId: user.id,
    targetId: order.id,
    details: "Created order via Telegram checkout (NOWPayments USDT invoice).",
  });
}

/**
 * QRIS (TokoPay) — create an IDR order, draw the QR inside Telegram, and let the
 * existing TokoPay webhook auto-confirm. No proof upload. ⚠ Needs the public
 * callback URL configured (DOCS §15.5) or the order will stall then auto-cancel.
 */
export async function buyNowTokopay(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const chatId = ctx.chat!.id;

  const creds = await getTokopayCreds(prisma);
  if (!creds) {
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  if ((await countUserPendingOrders(prisma, info.id)) >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.TOKOPAY)) return;
  if (await refuseGatewayTapOverWalletCredit(ctx, productId, quantity)) return;
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "confirm", nonce);
  if (!expectedTotal) return;

  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;
  let order: Awaited<ReturnType<typeof createOrderDirect>>;
  try {
    order = await prisma.$transaction(async (tx) => {
      const created = await createOrderDirect(tx, {
        channel: "bot",
        user: { id: user.id, role: user.role, walletBalance: user.walletBalance },
        productId,
        quantity,
        voucherCode,
        customerData,
        checkoutIntentId,
        expectedTotal,
      });
      if (!created) return created;
      return finalizeOrderPayment(tx, created.id, { currency: OrderCurrency.IDR });
    });
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "confirm");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    throw e;
  }
  if (!order) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — a failed attempt above (out of stock, etc.) leaves them
  // for a retry.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // Create (idempotent on ref_id) the gateway transaction + cache it.
  //
  // Atomic claim before the external call — this order is visible to the
  // SAME buyer on the storefront (My Orders → Pay) the instant it's created,
  // so its own payView (apps/storefront/src/routes/checkout.ts) could
  // concurrently start creating a TokoPay transaction for this exact order
  // too. claimGatewaySlot/commitGatewayResult/releaseGatewaySlot (the
  // storefront's existing atomic-claim helpers, packages/db/src/crud/orders.ts)
  // make only one caller ever call the gateway (M-6 fix, backend audit
  // 2026-07-31 — mirrors the Data-2 fix from backend audit 2026-07-07).
  const claimSentinel = await claimGatewaySlot(prisma, order.id);
  if (!claimSentinel) {
    // Lost the claim — another caller (almost certainly the storefront's
    // payView for this same order) is already creating its invoice, so it
    // will land a valid paymentRef shortly. Leave the order alone rather
    // than cancelling it out from under that other caller.
    logger.warn(`Lost the gateway claim for order ${order.orderCode} to a concurrent request — leaving the order for the other caller to finish instead of creating a second TokoPay transaction`);
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  let gateway;
  let chargeAmount: Decimal;
  try {
    gateway = await createTransaction(creds, { refId: order.orderCode, amountIdr: order.totalAmount });
    // Stores TokoPay's own total on the order together with the cached
    // transaction (tagged `gateway: "tokopay"` for the storefront's cache
    // reader) and hands back the figure to print beside the QR. Throws when
    // TokoPay reported no usable total; the catch below then cancels the order
    // shell exactly as for a failed transaction creation.
    const result = await commitTokopayGateway(prisma, { order, sentinel: claimSentinel, gateway });
    chargeAmount = result.charge;
    recordGatewayCreateSuccess("tokopay");
    if (!result.committed) {
      logger.warn(`Created a TokoPay transaction for order ${order.orderCode} but couldn't cache it — the order's payment reference changed elsewhere during the external call.`);
    }
    // Trustance Phase A Task A2b: record this attempt in the Payment ledger,
    // now that the gateway transaction was actually created — `gateway.trxId`
    // is TokoPay's own clean reference, matching what the cache above just
    // committed to Order.paymentRef. Best-effort and never blocking, same
    // reasoning as buyNowInternal's identical call.
    try {
      await createPaymentAttempt(prisma, {
        orderId: order.id,
        method: PaymentMethod.TOKOPAY,
        amount: order.totalAmount,
        currency: order.currency,
        reference: gateway.trxId,
      });
    } catch (err) {
      logger.warn({ err }, `Could not record a Payment ledger row for order ${order.orderCode}'s TokoPay attempt — the order itself is unaffected, this only leaves the new ledger table without a row for it`);
    }
  } catch (err) {
    await releaseGatewaySlot(prisma, order.id, claimSentinel);
    if (err instanceof TokopayChargeUnavailableError) {
      logger.error({ err }, `TokoPay created a transaction for order ${order.orderCode} but reported no usable total to pay, so no QR code was sent and the order shell is being cancelled — a payment could not have been verified against it`);
    } else {
      logger.error({ err }, `Failed to create a TokoPay transaction for order ${order.orderCode} — cancelling the order shell so it doesn't sit as an orphaned pending payment`);    }
    if (recordGatewayCreateFailure("tokopay")) await alertAdminsOfGatewayFailure(ctx.api, "TokoPay");
    // The order shell exists but has no payment instructions — cancel it
    // rather than leaving an orphan PENDING_PAYMENT slot (Checkout-3 fix,
    // security audit 2026-06-23).
    await prisma
      .$transaction((tx) => cancelOrder(tx, order!.id, "gateway_create_failed", { type: StockActorType.SYSTEM }))
      .catch(() => {});
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }

  const expiry = order.expiresAt
    ? `${localize(order.expiresAt, "yyyy-LL-dd HH:mm")} WIB`
    : `${config.PAYMENT_WINDOW_MINUTES}m`;
  // The payable is the rail's own whole-Rupiah figure, exactly as before; a
  // USD-display buyer additionally sees the order's $ price beside it
  // (derived once from the canonical IDR total, never from the payable).
  const payText = formatIdrFor(chargeAmount, lang);
  // Rows that add up (B7): the discounts between the gross subtotal and the
  // gateway nominal get their own lines — see util/qrisCaption.ts.
  const rows = qrisCaptionAmounts(order, lang, chargeAmount);
  const caption = t(ctx, "checkout.qris_instructions", {
    code: order.orderCode,
    subtotal: rows.subtotal,
    discount_lines: rows.discount_lines,
    fee: rows.fee,
    amount: payText,
    expiry,
  }) +
    payAlongsidePriceLine(ctxPriceFormatter(ctx, await currentUsdtRate()), order.totalAmount, payText, lang) +
    minAmountNote(ctx, creds.minAmount, "IDR");

  // Unify the QR image and the payment instructions into ONE photo+caption
  // bubble (image + caption + waiting keyboard), so the QR reads as part of the
  // same screen instead of a detached photo below. A text confirm bubble can't
  // morph into a photo via edit, so delete it and send the QR fresh, then track
  // it as menuMsgId — smartEdit edits a photo bubble's caption in place, so the
  // cancel/expiry transitions still land on this same bubble.
  const confirmMsgId = ctx.callbackQuery?.message?.message_id ?? ctx.session.menuMsgId;
  ctx.session.qrMsgId = undefined;
  const waitingKb = ckb.qrisWaitingKb(order.id, lang);
  // When the QR picture can't be shown (no image link, or Telegram could not
  // fetch it), the text bubble would say "scan the QR below" with nothing to
  // scan. TokoPay's payment page shows the same QR, so give the buyer a button
  // to it and say why.
  const payUrl = gateway.payUrl && /^https?:\/\//i.test(gateway.payUrl) ? gateway.payUrl : null;
  const textCaption = payUrl ? `${caption}\n\n${t(ctx, "checkout.qris_no_image_note")}` : caption;
  const textKb = payUrl ? ckb.qrisWaitingKb(order.id, lang, payUrl) : waitingKb;
  let qrPhotoId: number | undefined;
  if (gateway.qrLink) {
    // Only the photo send falls back to the text bubble: once the photo is
    // out, a later failure must not ALSO render the instructions as text
    // (a second payment screen that would take the anchor and orphan the QR).
    try {
      const qrMsg = await ctx.replyWithPhoto(gateway.qrLink, {
        caption,
        parse_mode: "HTML",
        reply_markup: waitingKb,
      });
      ctx.session.menuMsgId = qrPhotoId = qrMsg.message_id;
    } catch (err) {
      logger.error({ err }, `Failed to send the QRIS QR code photo for order ${order.orderCode} — falling back to a text-only instructions bubble`);
      // QR image failed — fall back to a text-only instructions bubble.
      await smartEdit(ctx, textCaption, textKb);
    }
    // The QR photo replaced the confirm bubble — delete it right after.
    if (qrPhotoId !== undefined && confirmMsgId && confirmMsgId !== qrPhotoId) {
      try {
        if (!(await ownsTransactionMessageAt(prisma, chatId, confirmMsgId))) await ctx.api.deleteMessage(chatId, confirmMsgId);
      } catch { /* already gone, too old, or the ownership read failed — leave it */ }
    }
  } else {
    await smartEdit(ctx, textCaption, textKb);
  }
  // Anchor whichever bubble (photo or text-fallback) became the wait screen, so
  // the reconcile poller's success-flip sweep can edit it once delivered.
  await anchorPaymentMessage(ctx, order.id, chatId, qrScreenKind(ctx, qrPhotoId));
  await logCheckoutAudit(prisma, ctx, {
    action: "order_create",
    customerId: user.id,
    targetId: order.id,
    details: "Created order via Telegram checkout (QRIS via TokoPay).",
  });
}

/**
 * PayDisini (QRIS / e-wallet) — second IDR auto-confirm rail alongside TokoPay.
 * Same shape as {@link buyNowTokopay}: create an IDR order, draw the QR inside
 * Telegram, and let the storefront's PayDisini webhook (or the bot's reconcile
 * poller, `payments/paydisiniReconcile.ts`) auto-confirm. No proof upload.
 * ⚠ Needs the public callback URL configured (DOCS §15.5) or the order will
 * stall then auto-cancel unless the reconcile poller catches it.
 */
export async function buyNowPaydisini(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const chatId = ctx.chat!.id;

  const creds = await getPaydisiniCreds(prisma);
  if (!creds) {
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  if ((await countUserPendingOrders(prisma, info.id)) >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.PAYDISINI)) return;
  if (await refuseGatewayTapOverWalletCredit(ctx, productId, quantity)) return;
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "confirm", nonce);
  if (!expectedTotal) return;

  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;
  let order: Awaited<ReturnType<typeof createOrderDirect>>;
  try {
    order = await prisma.$transaction(async (tx) => {
      const created = await createOrderDirect(tx, {
        channel: "bot",
        user: { id: user.id, role: user.role, walletBalance: user.walletBalance },
        productId,
        quantity,
        voucherCode,
        customerData,
        checkoutIntentId,
        expectedTotal,
      });
      if (!created) return created;
      return finalizeOrderPayment(tx, created.id, { currency: OrderCurrency.IDR, method: PaymentMethod.PAYDISINI });
    });
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "confirm");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    throw e;
  }
  if (!order) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — a failed attempt above (out of stock, etc.) leaves them
  // for a retry.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // Create (idempotent on ref_id) the gateway transaction + cache it.
  //
  // Atomic claim before the external call — this order is visible to the
  // SAME buyer on the storefront (My Orders → Pay) the instant it's created,
  // so its own payView (apps/storefront/src/routes/checkout.ts) could
  // concurrently start creating a PayDisini transaction for this exact order
  // too. claimGatewaySlot/commitGatewayResult/releaseGatewaySlot (the
  // storefront's existing atomic-claim helpers, packages/db/src/crud/orders.ts)
  // make only one caller ever call the gateway (M-6 fix, backend audit
  // 2026-07-31 — mirrors the Data-2 fix from backend audit 2026-07-07).
  const claimSentinel = await claimGatewaySlot(prisma, order.id);
  if (!claimSentinel) {
    // Lost the claim — another caller (almost certainly the storefront's
    // payView for this same order) is already creating its invoice, so it
    // will land a valid paymentRef shortly. Leave the order alone rather
    // than cancelling it out from under that other caller.
    logger.warn(`Lost the gateway claim for order ${order.orderCode} to a concurrent request — leaving the order for the other caller to finish instead of creating a second PayDisini transaction`);
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  let gateway;
  try {
    gateway = await createPaydisiniTransaction(creds, { refId: order.orderCode, amountIdr: order.totalAmount });
    // Tagged `gateway: "paydisini"` to match the cache shape the storefront's own
    // cache-write sites produce (apps/storefront/src/routes/checkout.ts) — its
    // parseCachedPaydisiniGateway() requires this discriminator before trusting the cache.
    const committed = await commitGatewayResult(prisma, order.id, claimSentinel, { gateway: "paydisini", ...gateway });
    if (!committed) {
      logger.warn(`Created a PayDisini transaction for order ${order.orderCode} but couldn't cache it — the order's payment reference changed elsewhere during the external call.`);
    }
    // Trustance Phase A Task A2b: record this attempt in the Payment ledger,
    // now that the gateway transaction was actually created — `gateway.trxId`
    // is PayDisini's own clean reference, matching what the cache above just
    // committed to Order.paymentRef. Best-effort and never blocking, same
    // reasoning as buyNowInternal's identical call.
    try {
      await createPaymentAttempt(prisma, {
        orderId: order.id,
        method: PaymentMethod.PAYDISINI,
        amount: order.totalAmount,
        currency: order.currency,
        reference: gateway.trxId,
      });
    } catch (err) {
      logger.warn({ err }, `Could not record a Payment ledger row for order ${order.orderCode}'s PayDisini attempt — the order itself is unaffected, this only leaves the new ledger table without a row for it`);
    }
  } catch (err) {
    await releaseGatewaySlot(prisma, order.id, claimSentinel);
    logger.error({ err }, `Failed to create a PayDisini transaction for order ${order.orderCode} — cancelling the order shell so it doesn't sit as an orphaned pending payment`);
    // The order shell exists but has no payment instructions — cancel it
    // rather than leaving an orphan PENDING_PAYMENT slot (Checkout-3 fix,
    // security audit 2026-06-23).
    await prisma
      .$transaction((tx) => cancelOrder(tx, order!.id, "gateway_create_failed", { type: StockActorType.SYSTEM }))
      .catch(() => {});
    await smartEdit(ctx, t(ctx, "checkout.payment_unavailable"), ckb.backToMain(lang));
    return;
  }

  const expiry = order.expiresAt
    ? `${localize(order.expiresAt, "yyyy-LL-dd HH:mm")} WIB`
    : `${config.PAYMENT_WINDOW_MINUTES}m`;
  // Same truthful-payable rule as buyNowTokopay: native Rp payable, plus the
  // $ price beside it for a USD-display buyer.
  const payText = formatIdrFor(order.totalAmount, lang);
  const caption = t(ctx, "checkout.paydisini_instructions", {
    code: order.orderCode,
    amount: payText,
    expiry,
  }) +
    payAlongsidePriceLine(ctxPriceFormatter(ctx, await currentUsdtRate()), order.totalAmount, payText, lang) +
    minAmountNote(ctx, creds.minAmount, "IDR");

  // Unify the QR image and the payment instructions into ONE photo+caption
  // bubble (image + caption + waiting keyboard), so the QR reads as part of the
  // same screen instead of a detached photo below. A text confirm bubble can't
  // morph into a photo via edit, so delete it and send the QR fresh, then track
  // it as menuMsgId — smartEdit edits a photo bubble's caption in place, so the
  // cancel/expiry transitions still land on this same bubble.
  const confirmMsgId = ctx.callbackQuery?.message?.message_id ?? ctx.session.menuMsgId;
  ctx.session.qrMsgId = undefined;
  const waitingKb = ckb.qrisWaitingKb(order.id, lang);
  let qrPhotoId: number | undefined;
  if (gateway.qrUrl) {
    // Only the photo send falls back to the text bubble: once the photo is
    // out, a later failure must not ALSO render the instructions as text
    // (a second payment screen that would take the anchor and orphan the QR).
    try {
      const qrMsg = await ctx.replyWithPhoto(gateway.qrUrl, {
        caption,
        parse_mode: "HTML",
        reply_markup: waitingKb,
      });
      ctx.session.menuMsgId = qrPhotoId = qrMsg.message_id;
    } catch (err) {
      logger.error({ err }, `Failed to send the PayDisini QR code photo for order ${order.orderCode} — falling back to a text-only instructions bubble`);
      // QR image failed — fall back to a text-only instructions bubble.
      await smartEdit(ctx, caption, waitingKb);
    }
    // The QR photo replaced the confirm bubble — delete it right after.
    if (qrPhotoId !== undefined && confirmMsgId && confirmMsgId !== qrPhotoId) {
      try {
        if (!(await ownsTransactionMessageAt(prisma, chatId, confirmMsgId))) await ctx.api.deleteMessage(chatId, confirmMsgId);
      } catch { /* already gone, too old, or the ownership read failed — leave it */ }
    }
  } else {
    await smartEdit(ctx, caption, waitingKb);
  }
  // Anchor whichever bubble (photo or text-fallback) became the wait screen, so
  // the reconcile poller's success-flip sweep can edit it once delivered.
  await anchorPaymentMessage(ctx, order.id, chatId, qrScreenKind(ctx, qrPhotoId));
  await logCheckoutAudit(prisma, ctx, {
    action: "order_create",
    customerId: user.id,
    targetId: order.id,
    details: "Created order via Telegram checkout (QRIS via PayDisini).",
  });
}

/**
 * "Complete Order" — the order's active wallet credit (IDR or USDT) already
 * brings the total to zero. No gateway involved: creates the order, applies
 * the credit, and delivers it in the same request via
 * completeOrderWithWalletCredit (packages/db/src/crud/wallet_checkout.ts).
 */
/**
 * Create and settle an order a discount alone already covers (M11) — the
 * no-credit twin of `completeOrderWithWalletCredit`, in the same shape so
 * `completeOrderWithWallet` can hand either result to the same delivery tail.
 *
 * No `walletAmount` is passed: the buyer never asked to spend credit, and there
 * is nothing left to spend it on. `settleFullyDiscountedOrder` re-derives the
 * "nothing left to collect" claim from the row this just created, so a voucher
 * that stopped covering the price between the screen and this call fails here
 * rather than delivering goods nobody paid for. Runs inside the caller's
 * transaction so that failure rolls the order back with it.
 */
async function settleDiscountCoveredOrder(
  tx: Db,
  args: {
    user: { id: number; role: string };
    productId: number;
    quantity: number;
    voucherCode: string | null;
    customerData: string | null;
    checkoutIntentId?: string;
    /** The IDR total the Complete Order screen showed — zero on this path. */
    expectedTotal: ExpectedTotal;
  },
): Promise<Awaited<ReturnType<typeof completeOrderWithWalletCredit>>> {
  const created = await createOrderDirect(tx, {
    channel: "bot",
    user: args.user,
    productId: args.productId,
    quantity: args.quantity,
    voucherCode: args.voucherCode,
    customerData: args.customerData,
    checkoutIntentId: args.checkoutIntentId,
    expectedTotal: args.expectedTotal,
  });
  if (!created) throw new ValidationError("error.order_not_found");
  return settleFullyDiscountedOrder(tx, created.id);
}

/**
 * One inline pass of the status-message coordinator after a wallet checkout
 * has committed. The order is already paid (and, for stock, delivered), so a
 * failure here must never reach the bot's generic error reply: that would add
 * a misleading "something went wrong" message to a successful purchase. The
 * background worker picks the row up on its next pass.
 */
async function tickStatusMessageAfterWalletCheckout(ctx: MyContext, orderId: number, orderCode: string): Promise<void> {
  try {
    await new FulfillmentMessageWorker(ctx.api).tick(orderId);
  } catch (err) {
    logger.warn(
      { err, orderId },
      `Updating the status message for paid wallet order ${orderCode} failed; the order itself is settled, and the background fulfillment-message worker will update the message on its next pass.`,
    );
  }
}

/**
 * Session key holding the quote nonce of the Complete Order tap that last
 * created and settled a wallet order. That rail leaves no PENDING_PAYMENT order
 * behind, so `refuseDuplicateCheckout` cannot catch a second tap of the same
 * button, and the order cleared the quote: without this marker the second tap
 * (queued behind the first, `sequentialize` in main.ts) was treated as a stale
 * screen and re-rendered a fresh checkout, or re-entered the account input
 * conversation. One plain string (the session stays JSON), replaced by the next
 * wallet order's nonce; deliberately not one of `QUOTE_SCRATCH_KEYS` or
 * `clearAccountInput`'s keys, which the order itself clears. `/cancel` wipes it
 * with the rest of the scratch. Declared with the quote keys (WALLET_PAID_NONCE_KEY).
 */
export async function completeOrderWithWallet(ctx: MyContext, productId: number, quantity: number, nonce?: string): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  // A second tap of the button that just paid: the duplicate alert only, with
  // nothing edited, sent or entered.
  if (typeof nonce === "string" && NONCE_SHAPE.test(nonce) && nonce === ctx.session.scratch[WALLET_PAID_NONCE_KEY]) {
    await answerCallbackOnce(ctx, { text: t(ctx, "checkout.wallet_already_paid"), show_alert: true });
    return;
  }

  const user = await getUser(prisma, info.id);
  if (user === null) {
    await smartEdit(ctx, t(ctx, "error.generic"), ckb.backToMain(lang));
    return;
  }
  const pendingCount = await countUserPendingOrders(prisma, info.id);
  if (pendingCount >= MAX_PENDING_ORDERS) {
    await smartEdit(ctx, t(ctx, "error.too_many_pending", { limit: MAX_PENDING_ORDERS }), ckb.backToMain(lang));
    return;
  }
  if (await refuseDuplicateCheckout(ctx, user.id, productId, PaymentMethod.WALLET)) return;

  const useWalletIdr = Boolean(ctx.session.scratch.useWalletIdr);
  const useWalletUsdt = Boolean(ctx.session.scratch.useWalletUsdt);
  const useWalletCredit = useWalletIdr || useWalletUsdt;
  if (!useWalletCredit) {
    // No credit toggled. That is legitimate for exactly one screen: the other
    // case orderConfirmKb collapses to a single Complete Order button, where a
    // voucher or bulk discount alone already covered the whole price (M11). Re-
    // price the order here rather than trusting the tapped bubble, and only
    // take the no-credit path when the total really is zero.
    const priced = await computeConfirmation(ctx, productId, quantity, await currentUsdtRate());
    if (!priced?.fullyCovered) {
      // Genuinely a stale tap on an old bubble whose credit toggle no longer
      // applies — re-render a fresh, correct confirmation instead of
      // stranding the user.
      await answerCallbackOnce(ctx, { text: t(ctx, "error.stale_screen") });
      await showOrderConfirmation(ctx, productId, quantity);
      return;
    }
  }
  // Both tracks, and the discount-covered path, are quoted in IDR: the total
  // before credit that the Complete Order screen showed.
  const expectedTotal = await quoteForTap(ctx, productId, quantity, "confirm", nonce);
  if (!expectedTotal) return;
  const rate = useWalletUsdt ? await currentUsdtRate() : null;
  const voucherCode = (ctx.session.scratch.appliedVoucherCode as string | undefined) ?? null;
  const customerData = (ctx.session.scratch.customerData as string | undefined) ?? null;
  // This rail needs the atomic guard more than the six gateway rails do: it
  // creates, settles and delivers in one transaction, so its order is never
  // left PENDING_PAYMENT and refuseDuplicateCheckout's pre-check above can
  // never match a double-tap here. The unique index is the only thing standing
  // between a double-tap and two wallet debits with two delivered items.
  const checkoutIntentId =
    typeof ctx.session.scratch.checkoutIntentId === "string" ? ctx.session.scratch.checkoutIntentId : undefined;

  let result: Awaited<ReturnType<typeof completeOrderWithWalletCredit>>;
  try {
    result = await prisma.$transaction(async (tx) => {
      const r = useWalletCredit
        ? await completeOrderWithWalletCredit(tx, {
          channel: "bot",
            user: {
              id: user.id,
              role: user.role,
              walletBalance: user.walletBalance,
              walletBalanceUsdt: user.walletBalanceUsdt,
            },
            productId,
            quantity,
            voucherCode,
            currency: useWalletIdr ? OrderCurrency.IDR : OrderCurrency.USDT,
            rate: rate ?? undefined,
            customerData,
            checkoutIntentId,
            expectedTotal,
          })
        : await settleDiscountCoveredOrder(tx, {
            user: { id: user.id, role: user.role },
            productId,
            quantity,
            voucherCode,
            customerData,
            checkoutIntentId,
            expectedTotal,
          });
      // No external gateway call follows (unlike the buyNow<Rail> functions) —
      // this transaction IS the complete unit of "order created and paid", so
      // the audit row is written alongside it, mirroring logAdminAction's own
      // convention for a self-contained mutation (e.g. conversations/reject.ts).
      await logCheckoutAudit(tx, ctx, {
        action: "order_create",
        customerId: user.id,
        targetId: r.order.id,
        details: useWalletCredit
          ? "Created order via Telegram checkout, paid in full with wallet credit."
          : "Created order via Telegram checkout. A discount covered the whole price, so nothing was charged.",
      });
      // The tapped confirmation bubble, so the adopted id and its kind describe
      // the same message (session menuMsgId can point at another bubble).
      const checkoutScreen = checkoutScreenOf(ctx);
      if (checkoutScreen) {
        await adoptTransactionMessage(tx, r.order.id, ctx.chat!.id, checkoutScreen.messageId, checkoutScreen.kind);
      }
      return r;
    });
  } catch (e) {
    if (e instanceof DuplicateCheckoutIntentError) {
      await notifyDuplicateCheckout(ctx);
      return;
    }
    if (e instanceof QuoteMismatchError) {
      await showChangedQuote(ctx, e, productId, quantity, "confirm");
      return;
    }
    if (e instanceof ValidationError) {
      await smartEdit(ctx, await validationText(ctx, e), ckb.backToMain(lang));
      return;
    }
    // A genuine double-tap here can also surface as a Prisma P2028 (write-
    // conflict wait timeout, packages/db/src/client.ts's transactionOptions:
    // maxWait 5s / timeout 10s) instead of DuplicateCheckoutIntentError, since
    // this transaction is unusually long (create + settle + deliver all
    // before commit) and the loser can block on the checkoutIntentId unique
    // index past that window. Money-safe either way — the loser's INSERT is
    // the transaction's first write, so nothing has been reserved/spent yet
    // and it rolls back cleanly — but the buyer sees a generic error instead
    // of the friendly duplicate-checkout toast. bot.catch (main.ts) handles
    // the rethrow, and checkoutIntentId survives in session (not cleared on
    // this path), so their next tap collides against the now-committed order
    // and gets the friendly toast instead.
    throw e;
  }

  // Remember which button paid, before anything below clears the checkout
  // state, so a second tap of it gets the duplicate alert (see
  // WALLET_PAID_NONCE_KEY). Both the wallet-credit and the discount-covered
  // settlement reach here. quoteForTap only accepted a well-formed nonce.
  if (typeof nonce === "string") ctx.session.scratch[WALLET_PAID_NONCE_KEY] = nonce;

  // The order is created and paid (the transaction above has committed). Start
  // a Digiflazz-routed order's supplier request now, before any Telegram edit
  // below; it is fire-and-forget, ignores non-Digiflazz orders and never throws.
  if (result.kind === "processing") triggerDigiflazzDispatch(result.order.id);

  // Consume the voucher, wallet toggle, and collected info now that an order
  // actually exists — same convention as every other buyNow* rail.
  delete ctx.session.scratch.appliedVoucherCode;
  delete ctx.session.scratch.useWalletIdr;
  delete ctx.session.scratch.useWalletUsdt;
  clearAccountInput(ctx);

  // A synchronous wallet checkout uses the same coordinator as gateway rails.
  // Its known checkout screen is already adopted inside the settlement commit.
  await tickStatusMessageAfterWalletCheckout(ctx, result.order.id, result.order.orderCode);

  if (result.kind === "delivered") {
    // Deliver the account file directly (the order is already DELIVERED and
    // the credit fully paid), exactly like the instant Binance Internal
    // rail's onDelivered — so wallet delivery never hinges on the outbox
    // dispatcher running. Re-read the order fresh so stock is SOLD with live
    // credentials. Only if the direct send fails do we fall back to the
    // outbox DM.
    // The coordinator has already turned the confirmation into "sending your
    // account details…"; once the file is acknowledged (sendAccountFile
    // records it and wakes the row) one more pass edits it to "completed".
    const deliveredOrder = await getOrder(prisma, result.order.id);
    const tgId =
      deliveredOrder?.user.telegramId != null ? Number(deliveredOrder.user.telegramId) : null;
    if (deliveredOrder && tgId != null) {
      try {
        await sendAccountFile(ctx.api, tgId, deliveredOrder, lang);
      } catch (err) {
        logger.error(
          { err },
          `Failed to DM the wallet-paid account file for order ${result.order.orderCode} — enqueuing outbox retry so the buyer still receives their credentials`,
        );
        try {
          await enqueueNotification(prisma, NotificationEvent.ORDER_DELIVERED_DM, result.order.id, {
            chat_id: tgId,
            order_code: result.order.orderCode,
          });
          nudgeOutboxDispatcher();
        } catch (eq) {
          logger.error(
            { err: eq },
            `Failed to enqueue outbox fallback for wallet order ${result.order.orderCode} — buyer may need a manual admin resend`,
          );
        }
      }
      // Due now if the file was acknowledged (completed); otherwise this pass
      // is not due yet and the status keeps saying the file is on its way.
      await tickStatusMessageAfterWalletCheckout(ctx, result.order.id, result.order.orderCode);
    }

    return;
  }

  // MANUAL / MANUAL_WITH_INFO SKU: no credentials exist yet — settlePaidOrder
  // already queued the order for hand-fulfilment and enqueued the buyer's
  // ORDER_PROCESSING_DM via the outbox. This bubble edit is just the
  // immediate in-chat confirmation, so it must not imply credentials were
  // just sent. Nudge the dispatcher so that DM arrives near-instantly instead
  // of waiting for its next poll (matches the web-admin /approve route).
  nudgeOutboxDispatcher();
  // The coordinator edits the acknowledged checkout screen from durable state.
}

// ---------------------------------------------------------------------------
// Order cancellation (user-initiated, before delivery)
// ---------------------------------------------------------------------------

export async function cancelPendingOrder(ctx: MyContext, orderId: number): Promise<void> {
  const info = requireUser(ctx);

  // Raw (no decrypt): this only needs owner/status, and a decrypting read
  // would let one unreadable reserved row stop the buyer from cancelling.
  const order = await getOrderRaw(prisma, orderId);
  if (order === null || order.userId !== info.id) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.order_not_found"), show_alert: true });
    return;
  }
  try {
    await prisma.$transaction(async (tx) => {
      await cancelOrder(tx, orderId, "user_cancelled", {
        type: StockActorType.CUSTOMER,
        customerId: info.id,
      });
      // Mirrors logAdminAction's convention for a self-contained mutation
      // (e.g. conversations/reject.ts) — cancelOrder + the audit row commit
      // atomically, since there's no external gateway call to wait on here.
      await logCheckoutAudit(tx, ctx, {
        action: "order_cancel",
        customerId: info.id,
        targetId: orderId,
        details: "Cancelled order via Telegram.",
      });
    });
  } catch (e) {
    if (e instanceof ValidationError) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: await validationText(ctx, e), show_alert: true });
      return;
    }
    throw e;
  }

  const chatId = ctx.chat!.id;
  const canonical = await prisma.fulfillmentMessage.findUnique({ where: { orderId }, select: { chatId: true, messageId: true } });
  const canonicalMessageId = canonical?.chatId === BigInt(chatId) ? canonical.messageId : null;

  // Delete the QR code photo that was sent alongside payment instructions.
  const qrMsgId = ctx.session.qrMsgId;
  if (qrMsgId) {
    ctx.session.qrMsgId = undefined;
    if (qrMsgId !== canonicalMessageId && !(await ownsTransactionMessageAt(prisma, chatId, qrMsgId))) {
      try { await ctx.api.deleteMessage(chatId, qrMsgId); } catch { /* already gone or too old */ }
    }
  }

  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "checkout.cancelled_toast") });

  // Land the user back on the cancelled order's Product Detail bubble (fresh
  // stock) instead of a transient "cancelled" notice — no stray message, no QR
  // left hanging.
  const denominationId = order.items[0]?.productId;
  if (denominationId === undefined || denominationId === null) {
    // Defensive — an order with no items shouldn't happen. Don't strand the user.
    await customer.showMainMenu(ctx);
    return;
  }

  // The QRIS/payment wait screen is a photo+caption bubble (the QR image); it
  // can't morph into the text Product Detail via edit (smartEdit would
  // editMessageCaption, leaving the QR stuck above the Detail text). Delete it
  // and clear the anchor so Detail sends fresh. A text wait screen (Binance
  // manual / Internal / Bybit / NOWPayments) edits straight to Detail in place.
  const cqMsg = ctx.callbackQuery?.message;
  const wasPhoto = !!(cqMsg && "photo" in cqMsg && cqMsg.photo);
  if (wasPhoto && cqMsg && cqMsg.message_id !== canonicalMessageId) {
    try {
      await ctx.api.deleteMessage(chatId, cqMsg.message_id);
    } catch {
      /* gone/too old */
    }
    ctx.session.menuMsgId = undefined;
  }

  await customer.browseDenomination(ctx, denominationId, 1, {
    noticePrefix: t(ctx, "checkout.cancelled_prefix"),
  });
}

// ---------------------------------------------------------------------------
// Change payment rail (Trustance Phase A Task A2a)
// ---------------------------------------------------------------------------

/**
 * Switch an order still awaiting payment to a DIFFERENT payment rail, without
 * creating a whole new Order the way every buyNow<Rail> function above does
 * for a brand-new checkout attempt. Retires whatever Payment attempt is
 * currently PENDING for this order (`expirePaymentAttempt`, reason
 * `RAIL_CHANGED`) — if any; today, before Task 3 wires the six existing
 * payment-rail handlers to also write to the Payment ledger, most orders will
 * have none yet, which is fine, there's simply nothing to retire — opens a
 * new PENDING Payment attempt for `newMethod` (`createPaymentAttempt`), and
 * updates `Order.paymentMethod`/`paymentRef` to match via
 * `setOrderPaymentRail` (packages/db/src/crud/orders.ts). All three crud
 * calls run in one `$transaction` so a crash between them can never leave the
 * ledger and the Order's own cache fields disagreeing about which rail is
 * current.
 *
 * The status/ownership checks below necessarily run BEFORE that transaction
 * opens, so they can only ever be advisory: a reconciler confirming payment
 * in the window between them and the write would leave this function stamping
 * a rail the buyer never paid onto an order that just settled. What actually
 * prevents that is `setOrderPaymentRail`'s compare-and-swap on `status` and
 * `paymentRef` — the pre-checks exist to give the buyer a clean, specific
 * toast in the common case, not to make the write safe. A lost race surfaces
 * as a `ValidationError` from the crud layer and lands in the same catch
 * below, so the buyer sees the same "this order can no longer be paid"
 * message either way.
 *
 * `Order.paymentMethod`/`paymentRef` deliberately stay the "current/latest
 * attempt" cache after this call — the six existing payment-rail webhook/
 * poller handlers (binance_internal.ts, bybit_deposit.ts,
 * bybit_bsc_deposit.ts, nowpaymentsReconcile.ts, tokopayReconcile.ts,
 * paydisiniReconcile.ts) read those fields directly and are NOT touched by
 * this task (that wiring is Task 3). `paymentRef` is reset to `null` (not
 * left holding the OLD rail's reference/gateway-claim sentinel) so a
 * subsequent `claimGatewaySlot` call for the NEW rail's own gateway-artifact
 * creation starts from the same null precondition a brand-new order would —
 * see `claimGatewaySlot`'s doc comment (packages/db/src/crud/orders.ts). The
 * outgoing value is not simply dropped, though: it is the matching key the
 * rails reconcile against, so it rides along into the retiring ledger row's
 * `reference` and stays answerable after the switch.
 *
 * Deliberately scoped to a same-currency rail change only (e.g. TOKOPAY <->
 * PAYDISINI, or BINANCE_INTERNAL <-> BYBIT) — it reuses the order's existing
 * `currency`/`totalAmount` as-is rather than re-deriving them the way
 * `finalizeOrderPayment` (packages/db/src/crud/pricing.ts) does per-rail at
 * order-creation time. A cross-currency switch (IDR <-> USDT) would need that
 * same re-derivation (fxRate, uniqueCents, a fresh totalAmount) repeated
 * here, which is out of scope for this minimal entry point; attempting one
 * anyway is safely rejected by `createPaymentAttempt`'s own currency-mismatch
 * check rather than silently mis-billing the buyer.
 *
 * This function does NOT create a new gateway artifact (QR code, deposit
 * address, hosted invoice) for the new rail — that per-rail work is exactly
 * what each buyNow<Rail> function above already does for a brand-new order,
 * and is deliberately not duplicated here. Wiring an actual "pick a new
 * rail" UI button to this function (and rendering the new rail's own
 * instructions afterward) is left to the follow-up task that also wires the
 * six webhook/poller handlers to this ledger — this function is the crud-
 * level plumbing that follow-up work will call.
 */
export async function changePaymentRail(
  ctx: MyContext,
  orderId: number,
  newMethod: PaymentMethod,
): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  const order = await getOrderRaw(prisma, orderId);
  if (!order || order.userId !== info.id) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.order_not_found"), show_alert: true });
    return;
  }
  if (order.status !== OrderStatus.PENDING_PAYMENT) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.order_not_pending"), show_alert: true });
    return;
  }
  if (order.paymentMethod === newMethod) {
    // Already on this rail — nothing to change. Answer and stop rather than
    // expiring+recreating a Payment attempt for no reason.
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "checkout.rail_changed_toast") });
    return;
  }

  // Set inside the transaction, reported after it commits — a rollback must
  // not leave a warning behind about a switch that never happened.
  let droppedOldGatewayReference = false;
  try {
    await prisma.$transaction(async (tx) => {
      // Guarded Order write FIRST, for two reasons: it fails fast if the
      // pre-checks above have gone stale (before any ledger row is touched),
      // and it hands back the reference the outgoing rail was quoting so the
      // retiring attempt below can keep it.
      const { previousPaymentRef } = await setOrderPaymentRail(tx, {
        orderId,
        method: newMethod,
        expectedStatus: OrderStatus.PENDING_PAYMENT,
      });

      const currentPending = await getPendingPaymentAttempt(tx, orderId);
      if (currentPending) {
        await expirePaymentAttempt(tx, {
          paymentId: currentPending.id,
          reason: PaymentExpiryReason.RAIL_CHANGED,
          reference: previousPaymentRef,
        });
      } else if (previousPaymentRef !== null) {
        // The old rail had a live gateway reference but no ledger row to
        // retire it onto, so it has nowhere to survive. Expected until Task 3
        // wires the six webhook/poller handlers to open a Payment row for
        // every attempt they start — flagged for the warning below so the gap
        // is visible in ops rather than silent.
        droppedOldGatewayReference = true;
      }

      await createPaymentAttempt(tx, {
        orderId,
        method: newMethod,
        amount: order.totalAmount,
        currency: order.currency,
      });
    });
  } catch (e) {
    if (e instanceof ValidationError) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: await validationText(ctx, e), show_alert: true });
      return;
    }
    throw e;
  }

  if (droppedOldGatewayReference) {
    // Never the reference itself — it is a payment credential of the same
    // class as a proof file_id (CLAUDE.md: never log secrets).
    logger.warn(
      { orderId, fromMethod: order.paymentMethod, toMethod: newMethod },
      "Changed an order's payment rail while the previous rail still held a gateway reference, but the order had no pending payment ledger row to carry that reference onto, so it was discarded. A payment landing on the old rail after this point cannot be matched back to the order.",
    );
  }

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: t(ctx, "checkout.rail_changed_toast") });
  } else {
    await smartEdit(ctx, t(ctx, "checkout.rail_changed_toast"), ckb.backToMain(lang));
  }
}

// ---------------------------------------------------------------------------
// On-demand reconcile ("Refresh Status" button on auto-confirm wait screens)
// ---------------------------------------------------------------------------

/**
 * The "🔄 Refresh Status" button, which now has two jobs depending on where
 * the order actually is:
 *
 *  - Still awaiting payment (REFRESHABLE_STATUSES below): trigger an
 *    on-demand reconcile for that rail and toast the result. All six pollers
 *    are idempotent (they re-list pending orders and guard on status), so
 *    calling one out-of-band of its timer is always safe. Any resulting
 *    bubble edit is the poller's own onDelivered doing it, not this handler.
 *  - Already settled (DELIVERED/PROCESSING) with its payment bubble still
 *    anchored: flip that bubble to its success message right here and drop
 *    the anchor. A settlement that happened in the web process — a gateway
 *    webhook, or an admin approving manually — cannot touch Telegram at all,
 *    so until `sweepPaidOrderBubbles` (jobs/index.ts) next ticks, the buyer is
 *    still looking at a QR code for an order they've already paid. Refresh is
 *    the button they press in exactly that moment, so it answers properly
 *    instead of toasting and changing nothing.
 *
 * Both this flip and the sweeper's build their bubble from the same
 * `settledPaymentBubble` (util/delivery.ts), so whichever gets there first
 * shows the buyer the identical ending.
 */
// Bybit BSC's in-flight pre-delivery states — a tap here must still trigger a
// poll for any of these, not just the original PENDING_PAYMENT. Without this,
// the "🔄 Refresh Status" button stops doing anything the instant a deposit
// is first detected, which is exactly when a manual nudge is still useful.
const REFRESHABLE_STATUSES: readonly string[] = [
  OrderStatus.PENDING_PAYMENT,
  OrderStatus.PAYMENT_DETECTED,
  OrderStatus.CONFIRMING,
  OrderStatus.CONFIRMED,
];

/**
 * Flip an already-settled order's still-anchored payment bubble to its success
 * message, then drop the anchor. No-op for an order that either isn't settled
 * or has no anchor left (its own rail's fast path already flipped it) —
 * `flipSettledOrderBubble` (jobs/index.ts) is the shared body that decides
 * both, and does the actual edit/classify/clear-anchor sequence: the same one
 * `sweepPaidOrderBubbles` (jobs/index.ts), both QRIS reconcile pollers, the
 * NOWPayments reconcile poller and the payment-bubble flush hook (Task E3) all
 * call, so a buyer can never be shown
 * a different ending for the same order depending on which one got there
 * first. This wrapper only owns what's specific to the Refresh button: which
 * log line to print for "timeout"/"kept", and repointing the session's
 * `menuMsgId` when the shared call reports the bubble was replaced or deleted
 * — the poller and sweeper flip the same bubbles with no session in reach, so
 * only this handler can repair that pointer.
 *
 * The edit itself is bounded at `editTimeoutMs` (`TELEGRAM_MESSAGE_TIMEOUT_MS`
 * in production): this whole flip sits directly on the buyer's `sequentialize`
 * queue for their chat (main.ts), so an unbounded await here would stall every
 * other update from the same buyer for up to grammY's 500s per-call default.
 * A hung edit is left with its anchor in place on purpose — the work is
 * optional and self-healing, since `sweepPaidOrderBubbles` (jobs/index.ts)
 * retries it within a minute. `opts` defaults to that constant; production
 * never passes it — it exists so a test can drive a hung edit with a
 * millisecond-scale timeout and a real hanging api mock instead of actually
 * waiting out the 5s default, the same trick `sweepPaidOrderBubbles`'s own
 * black-holed-bubble tests use.
 */
async function flipSettledBubble(
  ctx: MyContext,
  order: NonNullable<Awaited<ReturnType<typeof getOrderRaw>>>,
  opts?: { editTimeoutMs?: number },
): Promise<void> {
  const editTimeoutMs = opts?.editTimeoutMs ?? TELEGRAM_MESSAGE_TIMEOUT_MS;
  const outcome = await flipSettledOrderBubble(ctx.api, order, editTimeoutMs);
  if (outcome === "not_settled" || outcome === "no_anchor") return;
  if (outcome === "timeout") {
    logger.warn(`Refresh Status gave up waiting on the settled-order payment bubble edit for order ${order.orderCode} after ${editTimeoutMs}ms — the edit was not cancelled and may still land on its own; if it does not, the anchor stays put and the background sweep retries it within a minute`);
    return;
  }
  if (outcome === "kept") {
    logger.warn(`Refresh Status could not edit the settled payment bubble for order ${order.orderCode}, and Telegram's answer does not rule out the same edit succeeding later (flood control, a server error, or a network fault) — its anchor is left in place on purpose so the background sweep retries the edit within a minute`);
    return;
  }
  // A finished attempt (edited/replaced/deleted/dm_sent, or a permanent
  // failure) — the anchor is already cleared by flipSettledOrderBubble. A QR
  // bubble isn't edited: it's deleted, and either re-sent ("replaced") or
  // left gone with nothing in its place ("deleted" — a settled WALLET_TOPUP,
  // whose outbox DM already told the buyer; Task E2). Either way the id the
  // session was pointing at no longer exists. Only this handler can repair
  // that: the poller and sweeper flip the same bubbles with no session in
  // reach.
  //  - "replaced": re-point at the new message, exactly like before.
  //  - "deleted": there is no replacement id to point at, so the anchor must
  //    be cleared rather than left stale. smartEdit (util/chat.ts) tolerates a
  //    stale menuMsgId fine on its own — a callback-triggered render edits the
  //    tapped message directly rather than menuMsgId, and a typed-input render
  //    falls through to a fresh `ctx.reply` and best-effort retires the old id
  //    — but pointing session state at a message that no longer exists is
  //    simply wrong, and this is the one place that can put it right (compare
  //    the identical delete-then-clear pattern a few screens over when Product
  //    Detail replaces a QR wait screen, above).
  if (outcome.status === "replaced") ctx.session.menuMsgId = outcome.messageId;
  else if (outcome.status === "deleted") ctx.session.menuMsgId = undefined;
}

export async function refreshPaymentStatus(
  ctx: MyContext,
  orderId: number,
  opts?: { editTimeoutMs?: number },
): Promise<void> {
  const info = requireUser(ctx);
  const order = await getOrderRaw(prisma, orderId);
  if (!order || order.userId !== info.id) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.order_not_found"), show_alert: true });
    return;
  }
  if (!REFRESHABLE_STATUSES.includes(order.status)) {
    // Toast first — the button must feel instant even if the edit below is slow.
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "checkout.refresh_delivered_toast") });
    await flipSettledBubble(ctx, order, opts);
    return;
  }
  // Answer the callback query immediately so the button feels instant — no
  // gateway wait before the user sees feedback. The poll and any resulting
  // bubble edit happen in the background.
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "checkout.still_pending_toast") });
  void (async () => {
    switch (order.paymentMethod) {
      case PaymentMethod.TOKOPAY:
        await tokopayReconcileOne(ctx.api, order.id);
        break;
      case PaymentMethod.PAYDISINI:
        await paydisiniPoll(ctx.api);
        break;
      case PaymentMethod.BINANCE_INTERNAL:
        await internalPoll(ctx.api);
        break;
      case PaymentMethod.BYBIT:
        await bybitPoll(ctx.api);
        break;
      case PaymentMethod.BYBIT_BSC:
        await bybitBscPoll(ctx.api);
        // Fire-and-forget, same pattern as bybitBscImmediatePoll after order
        // creation — a manual refresh should also nudge the confirmation
        // count, not just delivery state, without blocking on a BscScan call.
        bybitBscTrackerImmediatePoll(ctx.api);
        break;
      case PaymentMethod.NOWPAYMENTS:
        await nowpaymentsPoll(ctx.api);
        break;
      default:
        // Manual Binance Pay has no on-demand check; shouldn't reach here (no button).
        return;
    }
    // Bubble edit (if delivered) already happens inside each poller's onDelivered().
    // Nothing more to do here.
  })().catch((err) => {
    // MANDATORY, not defensive tidiness: this promise is deliberately detached
    // from the handler (the toast above must not wait on a gateway round trip),
    // so nothing downstream can ever await it. Every poller in the switch above
    // talks to a payment gateway over the network and can reject — an HTTP
    // error, a timeout, an unparseable response, Telegram flood control on the
    // bubble edit inside its own onDelivered, or a database read that fails.
    // Without this handler that rejection is unhandled, and Node's default
    // since v15 is to crash the process: one buyer tapping Refresh at the wrong
    // second would take down the whole bot for everyone.
    //
    // Warn, not error, and never rethrown: this buyer has already been told
    // "still waiting", and the order itself is fine — the rail's scheduled
    // poller retries within seconds and `sweepPaidOrderBubbles` (jobs/index.ts)
    // catches any bubble left stale, so nothing is lost except this one
    // out-of-band nudge.
    logger.warn({ err }, `The background payment check kicked off by a Refresh Status tap on order ${order.orderCode} failed — the buyer already saw the "still waiting" toast and their order is unaffected, since the rail's scheduled poller and the paid-order bubble sweep both still pick it up on their own timers`);
  });
}
