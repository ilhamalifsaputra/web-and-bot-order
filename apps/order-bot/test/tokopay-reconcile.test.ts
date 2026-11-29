// setup-db MUST be first — temp DB + push before any @app import.
import "./setup-db";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prisma,
  createOrderDirect,
  createWalletTopupOrder,
  finalizeOrderPayment,
  listPendingTokopayOrders,
  listUnderpaidTokopayOrdersForRecovery,
  setOrderPaymentMessage,
  setSetting,
  bulkAddStock,
  getPollHealth,
  updateDenomination,
  deliverPaidTokopayOrder,
  triggerDigiflazzDispatch,
  adoptTransactionMessage,
} from "@app/db";
import { routeOrderToDigiflazz } from "../../../tests/helpers/digiflazzRouting";

// The instant Digiflazz dispatch is observed, not run: these tests check that the
// poller starts it for a PROCESSING settlement, not what Digiflazz answers.
vi.mock("@app/db", async (orig) => ({
  ...(await orig<typeof import("@app/db")>()),
  triggerDigiflazzDispatch: vi.fn(),
}));
import { gatewayLedgerTrxId } from "@app/core/payments/ledgerKey";
import type { Api } from "grammy";
import { DeliveryType, OrderStatus, OrderCurrency, PaymentMethod } from "@app/core/enums";
import { Decimal } from "@app/core/money";
import { config } from "@app/core/config";
import { buildSampleData, resetDb, type SampleData } from "../../../tests/helpers/sampleData";
import { telegramError } from "./helpers/ctx";
import { acknowledgeCredentialsFile } from "./helpers/credentialsFile";
import { FulfillmentMessageWorker } from "../../../packages/outbox-dispatcher/src/fulfillmentMessages";
import { reconcileOrder, reconcileOneOrder, pollOnce, MAX_ORDERS_PER_CYCLE } from "../src/payments/tokopayReconcile";
import { TOKOPAY_MERCHANT_KEY, TOKOPAY_SECRET_KEY } from "@app/core/payments/tokopay";

let sample: SampleData;

beforeEach(async () => {
  await resetDb(prisma);
  await prisma.processedTokopayTx.deleteMany(); // new table, not covered by resetDb
  sample = await buildSampleData(prisma);
  vi.mocked(triggerDigiflazzDispatch).mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const CREDS = { merchantId: "M", secret: "s", channel: "QRIS", minAmount: null };

/** The id `sendMessage` hands back for a replacement bubble — deliberately not
 *  the anchored message's id, so a test cannot pass by confusing the two. */
const REPLACEMENT_MSG_ID = 90210;

/** Text and QR caption edits retain the transaction's acknowledged message ID. */
const fakeApi = (
  overrides: Partial<{
    editMessageText: unknown;
    deleteMessage: unknown;
    sendMessage: unknown;
    editMessageReplyMarkup: unknown;
  }> = {},
) =>
  ({
    sendMessage: overrides.sendMessage ?? vi.fn().mockResolvedValue({ message_id: REPLACEMENT_MSG_ID }),
    editMessageCaption: vi.fn().mockResolvedValue(undefined),
    editMessageText: overrides.editMessageText ?? vi.fn().mockResolvedValue(undefined),
    deleteMessage: overrides.deleteMessage ?? vi.fn().mockResolvedValue(true),
    editMessageReplyMarkup: overrides.editMessageReplyMarkup ?? vi.fn().mockResolvedValue(true),
  }) as unknown as Api;

/** Only this Telegram response permits the coordinator to try a caption edit. */
const noTextToEdit = () => telegramError(400, "Bad Request: there is no text in the message to edit");

/** The callback data on whatever keyboard a grammY call carried. */
const buttonsOf = (payload: { reply_markup: { inline_keyboard: Array<Array<{ callback_data?: string }>> } }) =>
  payload.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);

/** A paid QR photo is never edited: the coordinator sends one status text in
 *  its place and deletes the photo. Returns that one replacement text. */
function replacementOf(api: Api, photo: { chatId: number; msgId: number }) {
  expect(api.editMessageCaption).not.toHaveBeenCalled();
  const deletes = (api.deleteMessage as ReturnType<typeof vi.fn>).mock.calls;
  expect(deletes).toHaveLength(1);
  expect([String(deletes[0]![0]), deletes[0]![1]]).toEqual([String(photo.chatId), photo.msgId]);
  const sends = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls;
  expect(sends).toHaveLength(1);
  const [chatId, text, payload] = sends[0]!;
  return { chatId: Number(chatId), text: String(text), buttons: buttonsOf(payload) };
}

/** Stub the gateway status call. */
function stubStatus(data: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "success", data }) }),
  );
}

/** What TokoPay itself reports above the order total in these fixtures. */
const GATEWAY_FEE = 25;

/** The fee-inclusive total the gateway reports for a pending order (order total + the fixture fee). */
const chargeOf = (order: { totalAmount: Decimal.Value }) => new Decimal(order.totalAmount).plus(GATEWAY_FEE);

/** Store the gateway's own total on the order, as the checkout does when it creates the transaction. */
async function snapshotCharge(orderId: number) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
  await prisma.order.update({ where: { id: orderId }, data: { gatewayChargeAmount: chargeOf(order) } });
}

async function makeTokopayOrder() {
  const created = await prisma.$transaction(async (tx) => {
    const o = await createOrderDirect(tx, { channel: "bot",
      user: { id: sample.user.id, role: sample.user.role },
      productId: sample.product.id,
      quantity: 1,
    });
    return finalizeOrderPayment(tx, o!.id, { currency: OrderCurrency.IDR });
  });
  await snapshotCharge(created!.id);
  return created;
}

describe("reconcileOrder (TokoPay poller safety net)", () => {
  it("delivers a pending TOKOPAY order the gateway reports paid (fee-inclusive amount)", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    expect(pending).toBeDefined();
    const charge = chargeOf(pending!);
    stubStatus({ status: "Paid", trx_id: "TRX-RC", total_bayar: charge.toString() });

    await reconcileOrder(fakeApi(), CREDS, pending!);

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).toBe(OrderStatus.DELIVERED);
    const tx = await prisma.processedTokopayTx.findFirst({ where: { orderId: created!.id } });
    expect(tx?.outcome).toBe("matched");
  });

  it("pays the stored gateway charge: leaves PENDING_PAYMENT, is not UNDERPAID and sends no admin alert", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    expect(pending!.gatewayChargeAmount?.toString()).toBe(chargeOf(pending!).toString());
    stubStatus({ status: "Paid", trx_id: "TRX-SNAP-OK", total_bayar: chargeOf(pending!).toString() });
    const api = fakeApi();

    await reconcileOrder(api, CREDS, pending!);

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).not.toBe(OrderStatus.PENDING_PAYMENT);
    expect(after?.status).not.toBe(OrderStatus.UNDERPAID);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("flags UNDERPAID with the stored gateway charge as the expected amount when only the order total arrives", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", trx_id: "TRX-SNAP-SHORT", total_bayar: new Decimal(pending!.totalAmount).toString() });
    const api = fakeApi();

    await reconcileOrder(api, CREDS, pending!);

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).toBe(OrderStatus.UNDERPAID);
    const row = await prisma.qrisUnderpaidTx.findFirstOrThrow({ where: { orderId: created!.id } });
    expect(row.expectedAmount.toString()).toBe(chargeOf(pending!).toString());
    expect(api.sendMessage).toHaveBeenCalledTimes(2); // one alert per admin (ADMIN_IDS = "999,1000")
  });

  it("never delivers when the gateway reports only the bare order total (no admin fee) — flagged UNDERPAID instead", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", trx_id: "TRX-NOFEE", total_bayar: pending!.totalAmount.toString() });

    await reconcileOrder(fakeApi(), CREDS, pending!);

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).toBe(OrderStatus.UNDERPAID);
  });

  // The poller used to claim `reconcile-<orderCode>` when TokoPay's status
  // response carried no trx_id — a UNIQUE ledger row the storefront webhook
  // can never write, so one payment confirmed from both directions produced
  // TWO rows and the ledger (the primary idempotency gate) caught neither.
  // Both paths now derive the key the same way: the live call's id, falling
  // back to the order code, which is the ref_id we handed TokoPay.
  it("keys the ledger on the order code, not a synthetic reconcile- key, when the gateway returns no trx_id", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", total_bayar: chargeOf(pending!).toString() }); // no trx_id

    await reconcileOrder(fakeApi(), CREDS, pending!);

    const rows = await prisma.processedTokopayTx.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.trxId).toBe(created!.orderCode);
    expect(rows[0]!.outcome).toBe("matched");
  });

  // The collision the shared key buys: a webhook arriving after the poller
  // already settled the payment hits the row the poller claimed, in the
  // ledger, instead of inserting a second one. `deliverPaidTokopayOrder` is
  // the exact function the storefront webhook route calls, with the exact key
  // that route now derives for a live response carrying no trx_id.
  it("makes a later webhook for the same payment collide on the poller's own ledger row", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    const charge = chargeOf(pending!);
    stubStatus({ status: "Paid", total_bayar: charge.toString() }); // no trx_id

    await reconcileOrder(fakeApi(), CREDS, pending!);

    const webhook = await deliverPaidTokopayOrder(prisma, {
      orderId: created!.id,
      trxId: gatewayLedgerTrxId(null, created!.orderCode),
      amount: charge,
      shopUrl: null,
    });

    expect(webhook.status).toBe("already_processed");
    expect(await prisma.processedTokopayTx.count()).toBe(1);
  });

  // Fix round for Task B: a PAID status without an amount is not proof of
  // payment, so it is never delivered — but it used to vanish entirely (no
  // record, no alert) while the order quietly auto-cancelled. It is now parked
  // in the unmatched manual-review queue and alerts the admins exactly once.
  it("parks a paid status without an amount for manual review, alerts admins once, and never delivers", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", trx_id: "TRX-TP-UNV" }); // no amount at all
    const api = fakeApi();

    await expect(reconcileOrder(api, CREDS, pending!)).resolves.toBe("ok");

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).toBe(OrderStatus.PENDING_PAYMENT);
    const row = await prisma.processedTokopayTx.findUnique({ where: { trxId: "TRX-TP-UNV" } });
    expect(row?.outcome).toBe("unmatched");
    expect(row?.amount?.toFixed(0)).toBe("0");
    expect(row?.orderId).toBeNull();
    const alerts = await prisma.notificationOutbox.findMany({ where: { event: "ADMIN_UNCONFIRMABLE_PAYMENT", orderId: created!.id } });
    expect(alerts.length).toBeGreaterThan(0);
    const payload = JSON.parse(alerts[0]!.payloadJson) as { gateway: string; reason?: string; order_code: string };
    expect(payload).toMatchObject({ gateway: "TokoPay", reason: "unverified_amount", order_code: created!.orderCode });

    // The next cycle sees the same status: still parked, no second alert.
    await reconcileOrder(api, CREDS, pending!);
    expect(await prisma.notificationOutbox.count({ where: { event: "ADMIN_UNCONFIRMABLE_PAYMENT", orderId: created!.id } })).toBe(alerts.length);
    expect(await prisma.processedTokopayTx.count()).toBe(1);
  });

  it("leaves the order pending when the gateway reports unpaid", async () => {
    await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Unpaid" });

    await reconcileOrder(fakeApi(), CREDS, pending!);

    const [stillPending] = await listPendingTokopayOrders(prisma, new Date());
    expect(stillPending).toBeDefined();
  });

  it("never delivers on an underpayment, flags the order UNDERPAID, and alerts admins", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    const shortAmount = pending!.totalAmount.minus(1);
    stubStatus({ status: "Paid", trx_id: "TRX-SHORT", total_bayar: shortAmount.toString() });
    const api = fakeApi();

    await reconcileOrder(api, CREDS, pending!);

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).toBe(OrderStatus.UNDERPAID);
    // ADMIN_IDS = "999,1000" in test setup — one alert per admin.
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    const [, text] = (api.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(text)).toMatch(/[Uu]nderpaid/);
    expect(String(text)).toContain(created!.orderCode);
    expect(String(text)).toContain("TokoPay");
  });

  // The poller re-checks the same order.id every cycle — the order's own
  // status IS the idempotency guard (no separate ledger table needed, unlike
  // the crypto rails). A second cycle before a human resolves the order must
  // be a silent no-op: no double alert, no throw.
  it("does not alert a second time when an already-UNDERPAID order is reconciled again", async () => {
    await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", trx_id: "TRX-SHORT-2", total_bayar: pending!.totalAmount.minus(1).toString() });
    const api = fakeApi();

    await reconcileOrder(api, CREDS, pending!);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);

    await expect(reconcileOrder(api, CREDS, pending!)).resolves.toBe("ok");
    expect(api.sendMessage).toHaveBeenCalledTimes(2); // no additional alert on the second cycle
  });

  it("recovers an order flagged UNDERPAID once TokoPay's status shows the full charge paid", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", trx_id: "TRX-GLITCH", total_bayar: pending!.totalAmount.minus(1).toString() });
    const api = fakeApi();
    await reconcileOrder(api, CREDS, pending!);
    expect((await prisma.order.findUnique({ where: { id: created!.id } }))?.status).toBe(OrderStatus.UNDERPAID);

    const [flagged] = await listUnderpaidTokopayOrdersForRecovery(prisma, new Date());
    expect(flagged!.id).toBe(created!.id);
    stubStatus({ status: "Paid", trx_id: "TRX-GLITCH", total_bayar: chargeOf(flagged!).toString() });
    await expect(reconcileOrder(api, CREDS, flagged!)).resolves.toBe("ok");

    const after = await prisma.order.findUnique({ where: { id: created!.id } });
    expect(after?.status).not.toBe(OrderStatus.UNDERPAID);
    expect(after?.paidAt).not.toBeNull();
  });

  it("keeps a genuinely short payment UNDERPAID when the status is re-checked", async () => {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    stubStatus({ status: "Paid", trx_id: "TRX-REALLY-SHORT", total_bayar: pending!.totalAmount.minus(1).toString() });
    const api = fakeApi();
    await reconcileOrder(api, CREDS, pending!);

    const [flagged] = await listUnderpaidTokopayOrdersForRecovery(prisma, new Date());
    await reconcileOrder(api, CREDS, flagged!); // the same short amount again
    expect((await prisma.order.findUnique({ where: { id: created!.id } }))?.status).toBe(OrderStatus.UNDERPAID);
  });

  /** Deliver the one pending order with its bubble anchored at (555, 777), and
   *  hand back the row so the anchor can be read afterwards. */
  async function deliverAnchored(api: Api, trxId: string, kind: "photo" | "text" | null = "photo") {
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    await setOrderPaymentMessage(prisma, created!.id, 555, 777);
    await adoptTransactionMessage(prisma, created!.id, 555, 777, kind ?? "text");
    // null: a message adopted before its kind was recorded.
    if (kind === null) await prisma.fulfillmentMessage.update({ where: { orderId: created!.id }, data: { messageKind: null } });
    stubStatus({ status: "Paid", trx_id: trxId, total_bayar: chargeOf(pending!).toString() });

    await reconcileOrder(api, CREDS, pending!);
    expect(api.editMessageText).not.toHaveBeenCalled();
    // The outbox delivered and Telegram acknowledged the credentials file.
    await acknowledgeCredentialsFile(created!.id);
    await new FulfillmentMessageWorker(api).tick(created!.id);

    return prisma.order.findUnique({ where: { id: created!.id } });
  }

  it("shows 'sending your account details' on the QR's replacement until the outbox file is acknowledged", async () => {
    const api = fakeApi();
    const created = await makeTokopayOrder();
    const [pending] = await listPendingTokopayOrders(prisma, new Date());
    await setOrderPaymentMessage(prisma, created!.id, 555, 777);
    await adoptTransactionMessage(prisma, created!.id, 555, 777, "photo");
    stubStatus({ status: "Paid", trx_id: "TRX-SENDING", total_bayar: chargeOf(pending!).toString() });
    await reconcileOrder(api, CREDS, pending!);
    const worker = new FulfillmentMessageWorker(api);
    await worker.tick(created!.id);

    const status = replacementOf(api, { chatId: 555, msgId: 777 });
    expect(status.text).toContain("Sending your account details…");
    expect(status.text).not.toContain("Order completed");
    expect(await prisma.fulfillmentMessage.findUniqueOrThrow({ where: { orderId: created!.id } })).toMatchObject({ state: "ACTIVE", phase: "DELIVERING" });

    await acknowledgeCredentialsFile(created!.id);
    await worker.tick(created!.id);
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
    const [, msgId, text] = (api.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(msgId).toBe(REPLACEMENT_MSG_ID);
    expect(String(text)).toContain("Order completed");
    expect(String(text)).toContain("Your account details were sent as a file.");
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.deleteMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageCaption).not.toHaveBeenCalled();
  });

  it("lets the coordinator complete an acknowledged text bubble in place", async () => {
    const api = fakeApi();

    const after = await deliverAnchored(api, "TRX-FLIP", "text");

    expect(api.editMessageText).toHaveBeenCalledTimes(1);
    const [chatId, msgId, , payload] = (api.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(chatId)).toBe("555");
    expect(msgId).toBe(777);
    expect(buttonsOf(payload)).toContain("v1:order:list");
    // A bubble that took the edit is left exactly where it is.
    expect(api.editMessageCaption).not.toHaveBeenCalled();
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();

    expect(after?.paymentMsgChatId).toBe(555n);
    expect(after?.paymentMsgId).toBe(777);
  });

  it("replaces an acknowledged QR photo with one completion text and deletes the photo", async () => {
    const api = fakeApi();

    const after = await deliverAnchored(api, "TRX-FLIP-PHOTO");

    // A known photo is never sent editMessageText.
    expect(api.editMessageText).not.toHaveBeenCalled();
    const status = replacementOf(api, { chatId: 555, msgId: 777 });
    expect(status.chatId).toBe(555);
    expect(status.text).toContain("100%");
    expect(status.buttons).toContain("v1:order:list");
    expect(after?.status).toBe(OrderStatus.DELIVERED);
    expect(await prisma.fulfillmentMessage.findUniqueOrThrow({ where: { orderId: after!.id } })).toMatchObject({
      messageId: REPLACEMENT_MSG_ID, messageKind: "text", state: "FINISHED",
    });
  });

  it("retires a legacy bubble once Telegram reports it is a photo, without editing its caption", async () => {
    const api = fakeApi({ editMessageText: vi.fn().mockRejectedValue(noTextToEdit()) });

    const after = await deliverAnchored(api, "TRX-FLIP-LEGACY", null);

    expect(api.editMessageText).toHaveBeenCalledTimes(1);
    expect(replacementOf(api, { chatId: 555, msgId: 777 }).text).toContain("100%");
    expect(await prisma.fulfillmentMessage.findUniqueOrThrow({ where: { orderId: after!.id } })).toMatchObject({
      messageId: REPLACEMENT_MSG_ID, messageKind: "text",
    });
  });

  it("strips the payment buttons from a QR photo Telegram will not delete, and still completes", async () => {
    const api = fakeApi({ deleteMessage: vi.fn().mockRejectedValue(telegramError(400, "Bad Request: message can't be deleted")) });

    const after = await deliverAnchored(api, "TRX-FLIP-OLD");

    replacementOf(api, { chatId: 555, msgId: 777 });
    expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    const [chatId, msgId, payload] = (api.editMessageReplyMarkup as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect([String(chatId), msgId, payload]).toEqual(["555", 777, { reply_markup: { inline_keyboard: [] } }]);
    expect(after?.status).toBe(OrderStatus.DELIVERED);
    expect((await prisma.fulfillmentMessage.findUniqueOrThrow({ where: { orderId: after!.id } })).state).toBe("FINISHED");
  });

  describe("the durable coordinator handles completion edit failures", () => {
    const flipWith = (editError: unknown, deleteError = editError) =>
      fakeApi({
        editMessageText: vi.fn().mockRejectedValue(editError),
        deleteMessage: vi.fn().mockRejectedValue(deleteError),
      });

    /** A delivered order with an anchored text bubble whose flip failed as
     *  given. Edit failures concern an editable text bubble: a QR photo is
     *  replaced, never edited, once paid (see the tests above). */
    async function deliverWithFailedFlip(api: Api) {
      const created = await makeTokopayOrder();
      const [pending] = await listPendingTokopayOrders(prisma, new Date());
      await setOrderPaymentMessage(prisma, created!.id, 555, 777);
      await adoptTransactionMessage(prisma, created!.id, 555, 777, "text");
      stubStatus({ status: "Paid", trx_id: "TRX-EDITFAIL", total_bayar: chargeOf(pending!).toString() });

      await reconcileOrder(api, CREDS, pending!);
      expect(api.editMessageText).not.toHaveBeenCalled();
      await acknowledgeCredentialsFile(created!.id);
      await new FulfillmentMessageWorker(api).tick(created!.id);

      return prisma.order.findUnique({ where: { id: created!.id } });
    }

    it.each([
      ["Telegram flood control", () => telegramError(429, "Too Many Requests: retry after 30")],
      ["a Telegram server error", () => telegramError(502, "Bad Gateway")],
      ["something that is not a Telegram API error at all, such as a network fault", () => new Error("socket hang up")],
    ])("keeps the same message retryable after %s", async (_label, makeError) => {
      const api = flipWith(makeError());

      const after = await deliverWithFailedFlip(api);

      expect(after?.status).toBe(OrderStatus.DELIVERED);
      expect(after?.paymentMsgChatId).not.toBeNull();
      expect(after?.paymentMsgId).not.toBeNull();
      // Nothing was sent: a replacement standing next to a bubble that is still
      // there would tell the buyer the same news twice.
      expect(api.sendMessage).not.toHaveBeenCalled();
      const coordinator = await prisma.fulfillmentMessage.findUniqueOrThrow({ where: { orderId: after!.id } });
      expect(coordinator).toMatchObject({ state: "ACTIVE", messageId: 777, chatId: 555n });
      expect(coordinator.nextUpdateAt.getTime()).toBeGreaterThan(Date.now());
      expect(api.deleteMessage).not.toHaveBeenCalled();
    });

    // A bubble Telegram has declared dead, or that already shows this exact
    // text, must never be deleted: there is nothing there worth replacing, and
    // on "message is not modified" deleting would destroy a bubble that is
    // already correct.
    it.each([
      ["the bubble is gone for good", "Bad Request: message to edit not found", "STOPPED"],
      ["the bubble already shows this exact text", "Bad Request: message is not modified", "FINISHED"],
    ])("stops further edits when Telegram says %s", async (_label, description, state) => {
      const api = flipWith(telegramError(400, description));

      const after = await deliverWithFailedFlip(api);

      expect(after?.paymentMsgChatId).toBe(555n);
      expect(after?.paymentMsgId).toBe(777);
      expect(await prisma.fulfillmentMessage.findUnique({ where: { orderId: after!.id } })).toMatchObject({ state, messageId: 777 });
      expect(api.deleteMessage).not.toHaveBeenCalled();
      expect(api.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe("canonical completion for wallet and product orders", () => {
    /** Pre-credit balance, deliberately distinct from the post-credit one so a
     *  bubble quoting a stale snapshot is visibly wrong rather than plausible. */
    const STARTING_IDR = "123456";
    const TOPUP_IDR = "50000";

    /** The one status text that replaced the anchored QR photo (the photo is deleted). */
    const bubbleEdit = (api: Api, msgId = 777) => replacementOf(api, { chatId: 555, msgId });

    /** Reconcile the one pending TokoPay order, with the gateway reporting it
     *  paid in full (order total + the QRIS admin fee). */
    async function reconcilePaid(api: Api, trxId: string): Promise<void> {
      const [pending] = await listPendingTokopayOrders(prisma, new Date());
      stubStatus({ status: "Paid", trx_id: trxId, total_bayar: chargeOf(pending!).toString() });
      await reconcileOrder(api, CREDS, pending!);
      expect(api.editMessageText).not.toHaveBeenCalled();
      await acknowledgeCredentialsFile(pending!.id);
      await new FulfillmentMessageWorker(api).tick(pending!.id);
    }

    async function makeAnchoredTopup() {
      await prisma.user.update({ where: { id: sample.user.id }, data: { walletBalance: STARTING_IDR } });
      const order = await prisma.$transaction((tx) =>
        createWalletTopupOrder(tx, {
          userId: sample.user.id,
          amount: TOPUP_IDR,
          currency: "IDR",
          method: PaymentMethod.TOKOPAY,
        }),
      );
      // `createWalletTopupOrder`'s IDR branch leaves `expiresAt` null (only its
      // USDT branch stamps one), and `listPendingTokopayOrders` filters on
      // `expiresAt > now` — so a real IDR top-up is invisible to this poller
      // today. That is a separate gap in order creation, not this bubble's
      // behavior, so the fixture stamps the window the order should have had
      // and lets the poller do its real job.
      await prisma.order.update({
        where: { id: order.id },
        data: { expiresAt: new Date(Date.now() + 30 * 60_000) },
      });
      await snapshotCharge(order.id);
      await setOrderPaymentMessage(prisma, order.id, 555, 777);
      await adoptTransactionMessage(prisma, order.id, 555, 777, "photo");
      return order;
    }

    it("shows the full wallet receipt, credit and final balance on the text that replaces the QR", async () => {
      const topup = await makeAnchoredTopup();
      const api = fakeApi();

      await reconcilePaid(api, "TRX-TOPUP");

      const edit = bubbleEdit(api);
      expect(edit.chatId).toBe(555);
      expect(edit.text).toContain("Wallet top-up completed");
      expect(edit.text).toContain(topup.orderCode);
      expect(edit.text).toContain("100%");
      expect(edit.text).toContain("Rp173,456"); // English-language receipt uses the post-credit balance.
      expect(edit.text).not.toContain("Rp123.456");
      expect(edit.text).not.toContain("Rp123,456");

      // The receipt uses the actual ledger result, not the pre-credit balance.
      const user = await prisma.user.findUniqueOrThrow({ where: { id: sample.user.id } });
      expect(new Decimal(user.walletBalance).toString()).toBe("173456");
    });

    it("offers a settled wallet top-up the wallet keyboard, never the product sale's order history", async () => {
      await makeAnchoredTopup();
      const api = fakeApi();

      await reconcilePaid(api, "TRX-TOPUP-KB");

      const edit = bubbleEdit(api);
      expect(edit.buttons).toContain("v1:wallet:view");
      expect(edit.buttons).not.toContain("v1:order:list");
    });

    it("replaces a settled wallet QR with exactly one receipt text, never a caption edit", async () => {
      const topup = await makeAnchoredTopup();
      const api = fakeApi();

      await reconcilePaid(api, "TRX-TOPUP-PHOTO");

      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(bubbleEdit(api).text).toContain(topup.orderCode);
      // Later passes edit the replacement text, never send another one.
      await prisma.fulfillmentMessage.update({ where: { orderId: topup.id }, data: { state: "ACTIVE", nextUpdateAt: new Date(0), finishedAt: null } });
      await new FulfillmentMessageWorker(api).tick(topup.id);
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(api.deleteMessage).toHaveBeenCalledTimes(1);
    });

    it("completes a delivered product on the text that replaces its QR, with the product keyboard", async () => {
      const created = await makeTokopayOrder();
      await setOrderPaymentMessage(prisma, created!.id, 555, 778);
      await adoptTransactionMessage(prisma, created!.id, 555, 778, "photo");
      const api = fakeApi();

      await reconcilePaid(api, "TRX-PRODUCT-DELIVERED");

      expect((await prisma.order.findUnique({ where: { id: created!.id } }))?.status).toBe(OrderStatus.DELIVERED);
      const edit = bubbleEdit(api, 778);
      expect(edit.text).toContain("Order completed");
      expect(edit.text).toContain("100%");
      expect(edit.buttons).toContain("v1:order:list");
      expect(edit.buttons).not.toContain("v1:topup:open");
    });

    it("shows a static manual wait on the text that replaces the product QR", async () => {
      await updateDenomination(prisma, sample.product.id, { deliveryType: DeliveryType.MANUAL });
      const created = await makeTokopayOrder();
      await setOrderPaymentMessage(prisma, created!.id, 555, 779);
      await adoptTransactionMessage(prisma, created!.id, 555, 779, "photo");
      const api = fakeApi();

      await reconcilePaid(api, "TRX-PRODUCT-PROCESSING");

      expect((await prisma.order.findUnique({ where: { id: created!.id } }))?.status).toBe(OrderStatus.PROCESSING);
      const edit = bubbleEdit(api, 779);
      expect(edit.text).toContain("Payment confirmed");
      expect(edit.text).toContain("waiting to be prepared");
      expect(edit.text).not.toContain("%");
      expect(edit.buttons).toContain("v1:menu:main");
      expect(edit.buttons).not.toContain("v1:topup:open");
    });
  });

  describe("instant Digiflazz dispatch", () => {
    it("starts Digiflazz dispatch once while deferring the adopted bubble to its coordinator", async () => {
      const created = await makeTokopayOrder();
      await routeOrderToDigiflazz(prisma, created!.id);
      const [pending] = await listPendingTokopayOrders(prisma, new Date());
      await setOrderPaymentMessage(prisma, created!.id, 555, 777);
      await adoptTransactionMessage(prisma, created!.id, 555, 777, "photo");
      stubStatus({ status: "Paid", trx_id: "TRX-DIGIFLAZZ", total_bayar: chargeOf(pending!).toString() });
      const api = fakeApi();

      await reconcileOrder(api, CREDS, pending!);

      const after = await prisma.order.findUnique({ where: { id: created!.id } });
      expect(after?.status).toBe(OrderStatus.PROCESSING);
      const trigger = vi.mocked(triggerDigiflazzDispatch);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(trigger).toHaveBeenCalledWith(after!.id);
      const send = vi.mocked(api.sendMessage as unknown as ReturnType<typeof vi.fn>);
      expect(send).not.toHaveBeenCalled();
      await new FulfillmentMessageWorker(api).tick(created!.id);
      // The paid QR is replaced by one status text, after dispatch started.
      expect(replacementOf(api, { chatId: 555, msgId: 777 }).text).toContain("top-up");
      expect(trigger.mock.invocationCallOrder[0]!).toBeLessThan(send.mock.invocationCallOrder[0]!);
    });

    it("does not start a dispatch for an order delivered from stock", async () => {
      const after = await deliverAnchored(fakeApi(), "TRX-STOCK");

      expect(after?.status).toBe(OrderStatus.DELIVERED);
      expect(triggerDigiflazzDispatch).not.toHaveBeenCalled();
    });
  });
});

// TokoPay's own per-rail bubble sweep (`sweepDeliveredAwaitingEdit`,
// including its "flips once then no-op" and black-holed-bubble-edit bound
// tests) was removed in Task T2-F: the generic paid-order bubble sweeper
// (`sweepPaidOrderBubbles`, apps/order-bot/src/jobs/index.ts, Task T2-E)
// replaced it, and its own test suite (apps/order-bot/test/jobs.test.ts,
// `describe("sweepPaidOrderBubbles")`) already covers the identical
// flip-once/no-op behavior and the identical black-holed-bubble-edit/
// whole-sweep-budget bounds for every rail including TokoPay — see
// jobs.test.ts's `it.each(matrix)` and its
// "safety bounds against a black-holed bubble edit" describe block. Moving
// these tests there instead of deleting them would have duplicated that
// coverage.

async function seedTokopayCreds() {
  await setSetting(prisma, TOKOPAY_MERCHANT_KEY, "M");
  await setSetting(prisma, TOKOPAY_SECRET_KEY, "s");
}

describe("pollOnce (heartbeat + bounded cycle — Task 11)", () => {
  it("records a heartbeat even when there are no pending orders to reconcile", async () => {
    await seedTokopayCreds();

    await pollOnce(fakeApi());

    const health = await getPollHealth(prisma, "tokopay");
    expect(health.lastRun).not.toBeNull();
    expect(health.lastSuccessAt).not.toBeNull();
    expect(health.lastTxCount).toBe(0);
  });

  it("does not record a heartbeat when the rail has no credentials configured", async () => {
    // No seedTokopayCreds() call — the rail is genuinely off.
    await pollOnce(fakeApi());

    const health = await getPollHealth(prisma, "tokopay");
    expect(health.lastRun).toBeNull();
  });

  it("records a failed heartbeat when every gateway status call in the cycle fails", async () => {
    await seedTokopayCreds();
    await makeTokopayOrder();
    await makeTokopayOrder();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

    await pollOnce(fakeApi());

    const health = await getPollHealth(prisma, "tokopay");
    expect(health.lastSuccessAt).toBeNull();
    expect(health.consecutiveFailures).toBe(1);
    expect(health.lastError).toBeTruthy();
  });

  it("leaves the cycle healthy when only some gateway status calls fail (one flaky order is not an outage)", async () => {
    await seedTokopayCreds();
    await makeTokopayOrder();
    await makeTokopayOrder();
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => {
        call += 1;
        if (call === 1) return Promise.reject(new Error("transient"));
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ status: "success", data: { status: "Unpaid" } }) });
      }),
    );

    await pollOnce(fakeApi());

    const health = await getPollHealth(prisma, "tokopay");
    expect(health.lastSuccessAt).not.toBeNull();
    expect(health.consecutiveFailures).toBe(0);
  });

  it("checks at most MAX_ORDERS_PER_CYCLE orders in one cycle", async () => {
    await seedTokopayCreds();
    const extraCreds = Array.from({ length: MAX_ORDERS_PER_CYCLE + 5 }, (_, i) => `stock-extra-${i}`);
    await bulkAddStock(prisma, sample.product.id, extraCreds);
    for (let i = 0; i < MAX_ORDERS_PER_CYCLE + 3; i++) await makeTokopayOrder();
    stubStatus({ status: "Unpaid" });
    const fetchMock = vi.mocked(globalThis.fetch);

    await pollOnce(fakeApi());

    expect(fetchMock).toHaveBeenCalledTimes(MAX_ORDERS_PER_CYCLE);
    const health = await getPollHealth(prisma, "tokopay");
    expect(health.lastTxCount).toBe(MAX_ORDERS_PER_CYCLE);
  });

  // followup-review-fixes-2: MAX_ORDERS_PER_CYCLE used to always cap the same
  // oldest-first slice (listPendingTokopayOrders' own ordering) — a backlog
  // over the cap left orders 51+ unchecked by this safety net until enough
  // older ones expired out. The rotating cursor (rotatingCursor.ts) instead
  // rotates which slice gets checked, so the SAME backlog gets full coverage
  // across a couple of cycles instead of the tail starving indefinitely.
  it("rotates which orders are checked across cycles, covering the whole backlog instead of always the same oldest N", async () => {
    await seedTokopayCreds();
    const total = MAX_ORDERS_PER_CYCLE + 3;
    const extraCreds = Array.from({ length: total + 2 }, (_, i) => `stock-extra-rot-${i}`);
    await bulkAddStock(prisma, sample.product.id, extraCreds);
    for (let i = 0; i < total; i++) await makeTokopayOrder();

    const seenRefIds = new Set<string>();
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const match = /ref_id=([^&]+)/.exec(url);
        if (match?.[1]) seenRefIds.add(decodeURIComponent(match[1]));
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ status: "success", data: { status: "Unpaid" } }) });
      }),
    );

    await pollOnce(fakeApi());
    expect(seenRefIds.size).toBe(MAX_ORDERS_PER_CYCLE); // never all `total` in one cycle

    await pollOnce(fakeApi()); // the rotating window's next slice picks up the rest
    expect(seenRefIds.size).toBe(total); // full coverage within 2 cycles, no starved tail
  });
});

// A gateway HTTP 429 arms this rail's backoff gate (pollBackoff.ts, one poll
// interval doubling to a 30s cap), the same one binanceInternal.ts and the
// Bybit rails use. The gate lives at module scope, so it outlives a single
// test: every test here drives `Date.now()` from a frozen clock (no flakiness
// under a slow suite) and ends on a clean cycle that clears the gate, so no
// other test inherits a skipped cycle.
describe("reconcileOneOrder (what a buyer's Refresh status tap runs)", () => {
  it("checks only that buyer's order against the gateway, not every pending order", async () => {
    await seedTokopayCreds();
    const mine = await makeTokopayOrder();
    await makeTokopayOrder();
    await makeTokopayOrder();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: "success", data: { status: "Unpaid" } }) });
    vi.stubGlobal("fetch", fetchMock);

    await reconcileOneOrder(fakeApi(), mine!.id);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(`ref_id=${mine!.orderCode}`);
  });

  it("does nothing for an order that is not a payable pending TokoPay order, and when the rail is off", async () => {
    const order = await makeTokopayOrder();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await reconcileOneOrder(fakeApi(), order!.id); // no credentials seeded: rail off
    expect(fetchMock).not.toHaveBeenCalled();

    await seedTokopayCreds();
    await reconcileOneOrder(fakeApi(), 999_999); // no such order
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pollOnce rate-limit backoff (HTTP 429)", () => {
  // The gate's base window is one full poll interval (tokopayReconcile.ts).
  const baseMs = config.POLL_INTERVAL_SECONDS * 1000;
  let clock: number;
  let nowSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    clock = Date.now();
    nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    nowSpy.mockRestore();
  });

  const rateLimited = () => Promise.resolve({ ok: false, status: 429, json: async () => ({}) });
  const unpaid = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ status: "success", data: { status: "Unpaid" } }) });

  it("a 429 makes the next cycle skip without a gateway call, and a clean cycle afterwards resets the backoff", async () => {
    await seedTokopayCreds();
    await makeTokopayOrder();
    const start = clock;
    const fetchMock = vi.fn(rateLimited);
    vi.stubGlobal("fetch", fetchMock);

    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Still a failed gateway call as far as the heartbeat is concerned.
    const afterHit = await getPollHealth(prisma, "tokopay");
    expect(afterHit.consecutiveFailures).toBe(1);

    clock = start + baseMs - 1; // just short of the next poll tick — still inside the base window
    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(1); // skipped: the gateway was never called
    expect((await getPollHealth(prisma, "tokopay")).lastRun).toEqual(afterHit.lastRun); // and no heartbeat written

    clock = start + 60_000; // well past the window
    fetchMock.mockImplementation(unpaid);
    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Proof the clean cycle RESET the gate rather than just outliving it: a
    // fresh 429 must arm the base window (hit #1) again, not the doubled one a
    // second consecutive hit would get — so a poll 1s past the base window
    // goes through.
    fetchMock.mockImplementation(rateLimited);
    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(3);
    clock = start + 60_000 + baseMs + 1_000;
    fetchMock.mockImplementation(unpaid);
    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(4); // also leaves the gate clear for later tests
  });

  it("keeps the backoff armed when one order in a batch was rate-limited even though a later one got through", async () => {
    await seedTokopayCreds();
    await makeTokopayOrder();
    await makeTokopayOrder();
    const start = clock;
    let call = 0;
    const fetchMock = vi.fn(() => (++call === 1 ? rateLimited() : unpaid()));
    vi.stubGlobal("fetch", fetchMock);

    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // One answered call is not an outage — heartbeat semantics are unchanged.
    expect((await getPollHealth(prisma, "tokopay")).consecutiveFailures).toBe(0);

    clock = start + 1_000; // inside the base window the first order's 429 armed
    await pollOnce(fakeApi());
    expect(fetchMock).toHaveBeenCalledTimes(2); // skipped — the later success did not wipe the 429

    clock = start + 60_000;
    await pollOnce(fakeApi()); // clean cycle — clears the gate for later tests
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not back off on a non-429 gateway error", async () => {
    await seedTokopayCreds();
    await makeTokopayOrder();
    const fetchMock = vi.fn(() => Promise.resolve({ ok: false, status: 500, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);

    await pollOnce(fakeApi());
    await pollOnce(fakeApi()); // same instant — would be skipped if a 500 had armed the gate
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
