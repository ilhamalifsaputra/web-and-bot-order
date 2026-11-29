/**
 * TokoPay gateway client (HTTP + signature) — shared by the storefront pay page,
 * its webhook route, and the bot's QRIS checkout. Pure: no @app/db dependency
 * (credential resolution lives in @app/db `getTokopayCreds`). See DOCS.md §15.5.
 *
 * ⚠ ASSUMPTION (flagged): the endpoint shape + callback signature
 *   md5("merchantId:secret:refId") follow TokoPay's public docs. Verify against
 *   the live dashboard before go-live.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { Decimal } from "../money";
import { logger } from "../logger";
import { fetchWithTimeoutSafe, HTTP_TIMEOUT_MS } from "../http";
import { isProviderPaid, StatusProvider } from "./paymentStatus";

export const TOKOPAY_MERCHANT_KEY = "tokopay_merchant_id";
export const TOKOPAY_SECRET_KEY = "tokopay_secret";
export const TOKOPAY_ENABLED_KEY = "tokopay_enabled";
export const TOKOPAY_CHANNEL_KEY = "tokopay_default_channel";

const API_BASE = process.env.TOKOPAY_API_BASE ?? "https://api.tokopay.id";

export interface TokopayCreds {
  merchantId: string;
  secret: string;
  channel: string;
}

export interface TokopayOrderInfo {
  trxId: string;
  payUrl: string | null;
  qrLink: string | null;
  qrString: string | null;
  totalBayar: string | null;
}

/**
 * Thrown instead of a plain `Error` when TokoPay answers HTTP 429 — lets the
 * bot's reconcile poller (apps/order-bot/src/payments/tokopayReconcile.ts)
 * tell a rate-limit apart from any other failure and back off
 * (`pollBackoff.ts`) instead of retrying at the flat poll interval. Same
 * message text as the generic non-OK branch, and still an `Error`, so every
 * other caller (checkout's `createTransaction`) sees no difference.
 */
export class RateLimitedError extends Error {}

/**
 * GET a TokoPay endpoint whose query string carries `merchant`/`secret`, and
 * return its parsed JSON body. TokoPay's API (per its public docs, flagged
 * ASSUMPTION above) only accepts these credentials via query string — there's
 * no header/POST-body alternative to switch to. Given that, every failure
 * mode of the raw `fetch()` call is caught HERE, inside this single choke
 * point, via `fetchWithTimeoutSafe` (`@app/core/http`): it rethrows a new
 * `Error` built from a static, credential-free string, whether `fetch()`
 * itself rejected (DNS failure, connection refused, aborted, TLS error, …:
 * Node's `fetch` some­times attaches the failed request to `err.cause`, which
 * a naive `logger.error({ err })` downstream — or an *unhandled rejection* if
 * a caller forgets to `.catch()` — would serialize whole, echoing the secret
 * straight back into logs) or the deadline (`timeoutMs` /
 * `HTTP_TIMEOUT_MS`) elapsed first, distinguished only by "timed out" vs.
 * "network error" in the message so a stuck gateway is diagnosable without
 * ever touching the query string. `res.json()` gets the same static-message
 * treatment below on a malformed body. The existing `!res.ok` branch keeps
 * its own static-message throw (no change in behavior). Both
 * `createTransaction` and `checkTransaction` share this one guarantee.
 */
async function fetchTokopayJson(url: string, errorPrefix: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await fetchWithTimeoutSafe(url, { timeoutMs }, errorPrefix); // never log the query — it carries the secret
  if (res.status === 429) {
    throw new RateLimitedError(`${errorPrefix} HTTP ${res.status}`); // never log the query — it carries the secret
  }
  if (!res.ok) {
    throw new Error(`${errorPrefix} HTTP ${res.status}`); // never log the query — it carries the secret
  }
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch (err) {
    // AbortSignal.timeout stays attached to the response body in undici, so a
    // peer that sends headers and then stalls the body makes res.json()
    // reject with this same TimeoutError shape (http.ts) — distinguish that
    // from a genuinely malformed body so the caller isn't told the gateway
    // sent garbage when it actually just hung.
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error(`${errorPrefix} response body read timed out`); // never log the query — it carries the secret
    }
    throw new Error(`${errorPrefix} returned an unparseable response`); // never log the query — it carries the secret
  }
}

/** Create (or fetch — ref_id is idempotent) the gateway transaction for an order. */
export async function createTransaction(
  creds: TokopayCreds,
  args: { refId: string; amountIdr: Decimal.Value },
): Promise<TokopayOrderInfo> {
  const params = new URLSearchParams({
    merchant: creds.merchantId,
    secret: creds.secret,
    ref_id: args.refId,
    nominal: new Decimal(args.amountIdr).toFixed(0),
    metode: creds.channel,
  });
  const body = (await fetchTokopayJson(
    `${API_BASE}/v1/order?${params.toString()}`,
    "TokoPay order",
    HTTP_TIMEOUT_MS.gatewayWrite, // a human is waiting at checkout for this to resolve
  )) as {
    status?: unknown;
    data?: Record<string, unknown>;
    error_msg?: unknown;
  };
  const ok = String(body.status ?? "").toLowerCase() === "success" || body.status === 200;
  if (!ok || !body.data) {
    throw new Error(`TokoPay order rejected: ${String(body.error_msg ?? body.status ?? "unknown")}`);
  }
  const d = body.data;
  const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  const trxId = str(d.trx_id) ?? str(d.reference) ?? args.refId;
  return {
    trxId,
    payUrl: str(d.pay_url) ?? str(d.checkout_url),
    qrLink: str(d.qr_link),
    qrString: str(d.qr_string),
    totalBayar: d.total_bayar != null ? String(d.total_bayar) : null,
  };
}

export interface TokopayStatus {
  paid: boolean;
  amount: Decimal;
  trxId: string | null;
  /** True only when TokoPay says the order is PAID but its status response
   *  carried no usable amount. `paid` is then false (nothing may be delivered
   *  on an unverified amount), but money may well have arrived, so callers
   *  must park it for manual review instead of treating it as "not paid yet". */
  unverified: boolean;
}

// Which status strings count as "paid/settled" is decided by
// `isProviderPaid(StatusProvider.TOKOPAY, …)` (./paymentStatus.ts, Task E7),
// not by a list in this file. BOTH ways a TokoPay payment can reach us go
// through it — the reconcile poller's `checkTransaction` below and the
// storefront webhook's `verifyCallback` further down. `verifyCallback` used
// to carry its own shorter inline copy without `lunas`/`berhasil`, so a
// transaction TokoPay reported in Indonesian was honoured by the poller and
// rejected by the webhook: the same payment settled or not depending purely
// on which path saw it first. Do not re-inline either copy.

/**
 * Poll the gateway for an order's current payment status (reconcile path — used
 * by the bot's TokoPay poller when the webhook hasn't arrived, and by the
 * storefront webhook's live re-check).
 *
 * Uses TokoPay's documented status endpoint, `GET /v1/check-order`
 * (docs.tokopay.id/order/cek-status-order): params `merchant_id`, `secret` and
 * `ref_id`. It is read-only. It used to re-call the order-CREATING `/v1/order`
 * with the same `ref_id`, which relies on TokoPay's duplicate-reference
 * behaviour and sends `nominal`/`metode` for nothing.
 *
 * Response: `data.status` (`Unpaid`, `Success`, `Completed`, `Proses Callback`,
 * `Failed`) and `data.jumlah_bayar`, which the docs define as the total the
 * customer must pay, admin fee included. TokoPay documents no separate
 * "amount actually paid" field here; QRIS is a dynamic QR whose amount the
 * buyer's bank app enforces, so a paid transaction has paid `jumlah_bayar`.
 *
 * ⚠ The envelope around `data` is not documented, so a response is accepted
 *   when it carries a `data` object and rejected when it does not (the
 *   gateway's own `error_msg`/`message` is quoted).
 */
export async function checkTransaction(
  creds: TokopayCreds,
  args: { refId: string; amountIdr?: Decimal.Value },
): Promise<TokopayStatus> {
  const params = new URLSearchParams({
    merchant_id: creds.merchantId,
    secret: creds.secret,
    ref_id: args.refId,
  });
  const body = (await fetchTokopayJson(
    `${API_BASE}/v1/check-order?${params.toString()}`,
    "TokoPay status",
    HTTP_TIMEOUT_MS.gatewayRead, // reconcile poller — the next tick retries if this is slow
  )) as {
    status?: unknown;
    message?: unknown;
    data?: unknown;
    error_msg?: unknown;
  };
  if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
    throw new Error(`TokoPay status rejected: ${String(body.error_msg ?? body.message ?? body.status ?? "unknown")}`);
  }
  const d = body.data as Record<string, unknown>;
  const statusStr = String(d.status ?? "").toLowerCase();
  const trxId = (typeof d.trx_id === "string" && d.trx_id) || (typeof d.reference === "string" && d.reference) || null;
  const paid = isProviderPaid(StatusProvider.TOKOPAY, statusStr);
  // The amount must be what the BUYER PAID, fee included, because callers
  // compare it with the fee-inclusive charge stored on the order
  // (`expectedTokopayCharge`). Only TokoPay's fee-inclusive fields are read:
  // `total_bayar` (the /v1/order response), `jumlah_bayar` (/v1/check-order)
  // and `total_dibayar` (the callback payload). `nominal` / `amount` are the
  // bare order total WITHOUT the fee and are deliberately NOT a fallback: a
  // fully paid order would compare short against its own charge and be flagged
  // underpaid. A paid status without a fee-inclusive amount is reported as NOT
  // paid and `unverified` instead: nothing is delivered on it, it is parked for
  // manual review and the admins are alerted.
  const amountRaw = d.jumlah_bayar ?? d.total_bayar ?? d.total_dibayar;
  let amount: Decimal | null = null;
  if (amountRaw !== undefined && amountRaw !== null && amountRaw !== "") {
    try {
      const parsed = new Decimal(String(amountRaw));
      if (parsed.isFinite()) amount = parsed;
    } catch {
      amount = null;
    }
  }
  if (amount === null) {
    if (paid) {
      logger.warn(
        `TokoPay reported order ${args.refId} as paid but its status response carried no usable amount, so the payment is treated as unverified and nothing is delivered on it — it is parked for manual review and the admins are alerted, so an admin should check the transaction in the TokoPay dashboard`,
      );
    }
    return { paid: false, amount: new Decimal(0), trxId, unverified: paid };
  }
  return { paid, amount, trxId, unverified: false };
}

export interface TokopayCallback {
  refId: string;
  trxId: string;
  amount: Decimal;
  paid: boolean;
}

/**
 * Verify a callback's signature + normalize. Returns null on bad/missing
 * signature. `paid` is decided by `isProviderPaid` (./paymentStatus.ts) — the
 * same list `checkTransaction` uses — so the webhook and the reconcile poller
 * can never disagree about whether a given gateway status string means the
 * money arrived.
 *
 * No replay-window check here (Task 2b): TokoPay's callback body carries no
 * timestamp field at all — the signature itself is `md5(merchantId:secret:
 * refId)` (see the ⚠ ASSUMPTION at the top of this file), a fixed function of
 * three values that never change for a given transaction, and neither
 * TokoPay's public docs nor the fields this client already reads off the
 * body (`ref_id`/`reff_id`/`reference`, `nominal`/`amount`/`total_bayar`,
 * `status`, `trx_id`) include a send-time or event-time value to check
 * `now` against. Inventing one from data TokoPay never sent (e.g. the
 * request's own arrival time at OUR server) would not be a replay defense —
 * it would just restate when the request happened, which a replayed request
 * trivially "passes" too. The real replay defense for this rail is
 * `ProcessedTokopayTx` (UNIQUE `trxId`, populated via `gatewayLedgerTrxId` in
 * apps/storefront/src/routes/checkout.ts): a replayed callback for an
 * already-delivered order hits that UNIQUE constraint and is turned away
 * before any second delivery, regardless of how stale the replayed body is.
 */
export function verifyCallback(
  body: Record<string, unknown>,
  creds: Pick<TokopayCreds, "merchantId" | "secret">,
): TokopayCallback | null {
  const refId = firstString(body.ref_id, body.reff_id, body.reference);
  const signature = firstString(body.signature, body.sign);
  if (!refId || !signature) return null;

  const expected = createHash("md5")
    .update(`${creds.merchantId}:${creds.secret}:${refId}`)
    .digest("hex");
  if (!constantTimeEqual(expected, signature.toLowerCase())) {
    // The reference is NOT logged (Task B3e): with the signature failed it is
    // attacker-controlled bytes — newlines could forge log lines.
    logger.warn(
      `Rejected a TokoPay callback whose signature did not match its ${refId.length}-character reference — the reference is not logged because it is unverified input`,
    );
    return null;
  }

  // TokoPay's callback nests the money under `data` (`total_dibayar` = what the
  // buyer paid, `total_diterima` = what the merchant receives). This figure is
  // only recorded for admins (delivery re-reads the live status), but reading
  // the wrong field made an unmatched payment show up as Rp0.
  const nested = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? (body.data as Record<string, unknown>) : {};
  const amountRaw = firstString(nested.total_dibayar, body.nominal, body.amount, body.total_bayar) ?? "0";
  let amount: Decimal;
  try {
    amount = new Decimal(amountRaw);
  } catch {
    amount = new Decimal(0);
  }
  const status = (firstString(body.status) ?? "").toLowerCase();
  return {
    refId,
    trxId: firstString(body.trx_id, body.reference) ?? refId,
    amount,
    paid: isProviderPaid(StatusProvider.TOKOPAY, status),
  };
}

function firstString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
  }
  return null;
}

function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export type TokopayBalanceResult =
  | { ok: true; storeName: string | null }
  | { ok: false; reason: "unauthorized" | "rejected"; message: string };

/**
 * Authenticated, read-only account lookup — `GET /v1/merchant/balance` with
 * `signature = md5("merchantId:secret")` (TokoPay docs, "Informasi Akun
 * [GET]"). Used by the Settings "Test Connection" button: unlike
 * `checkTransaction`, it creates nothing on TokoPay's side, and a success
 * (`status: 1` / `rc: 200`) proves the merchant ID, secret AND this server's
 * IP (TokoPay's dashboard IP whitelist) are all accepted. TokoPay answers
 * "Unauthorized" when any of those three is wrong.
 *
 * Network/HTTP failures still throw (from `fetchTokopayJson`), with the same
 * credential-free messages as every other call in this client.
 */
export async function checkMerchantBalance(
  creds: Pick<TokopayCreds, "merchantId" | "secret">,
): Promise<TokopayBalanceResult> {
  const signature = createHash("md5").update(`${creds.merchantId}:${creds.secret}`).digest("hex");
  const params = new URLSearchParams({ merchant: creds.merchantId, signature });
  let body: Record<string, unknown>;
  try {
    body = await fetchTokopayJson(
      `${API_BASE}/v1/merchant/balance?${params.toString()}`,
      "TokoPay balance",
      HTTP_TIMEOUT_MS.gatewayWrite, // a human admin is waiting synchronously on the Settings page
    );
  } catch (err) {
    // TokoPay may answer a bad credential/IP with HTTP 401/403 instead of a
    // 200 + error body — report that as "unauthorized", not "unreachable".
    if (err instanceof Error && /HTTP (401|403)$/.test(err.message)) {
      return { ok: false, reason: "unauthorized", message: "Unauthorized" };
    }
    throw err;
  }
  const status = body.status;
  const rc = body.rc;
  const ok =
    status === 1 || status === "1" || String(status ?? "").toLowerCase() === "success" || rc === 200 || rc === "200";
  const data = (body.data ?? null) as Record<string, unknown> | null;
  if (ok && data) {
    return { ok: true, storeName: typeof data.nama_toko === "string" && data.nama_toko ? data.nama_toko : null };
  }
  const message = String(body.error_msg ?? body.message ?? body.status ?? "unknown").trim() || "unknown";
  const unauthorized = /unauthori[sz]ed|whitelist|signature|invalid merchant|forbidden/i.test(message);
  return { ok: false, reason: unauthorized ? "unauthorized" : "rejected", message };
}
