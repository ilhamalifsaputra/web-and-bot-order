/**
 * Tells the admins when a payment gateway keeps failing to create transactions.
 *
 * Without this, a wrong merchant secret, a missing IP whitelist entry or a
 * TokoPay outage only shows the buyer "payment method unavailable" and writes
 * an error log nobody reads, while the QRIS button stays on offer. One failure
 * is noise; three inside ten minutes is a problem worth a Telegram message.
 * The alert repeats at most once per 30 minutes per gateway.
 *
 * In-process state is enough: the bot is a single process, and a restart only
 * costs one extra alert.
 */
import type { Api } from "grammy";
import { adminIds } from "@app/core/runtime";
import { logger } from "@app/core/logger";

export const FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const FAILURES_BEFORE_ALERT = 3;
export const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

const failures = new Map<string, number[]>();
const lastAlertAt = new Map<string, number>();

/**
 * Record one failed transaction creation for `gateway`. Returns true exactly
 * when the admins should be alerted now (enough recent failures and the
 * cooldown has passed). `now` is injectable for tests.
 */
export function recordGatewayCreateFailure(gateway: string, now: number = Date.now()): boolean {
  const recent = (failures.get(gateway) ?? []).filter((t) => now - t <= FAILURE_WINDOW_MS);
  recent.push(now);
  failures.set(gateway, recent);
  if (recent.length < FAILURES_BEFORE_ALERT) return false;
  const last = lastAlertAt.get(gateway);
  if (last !== undefined && now - last < ALERT_COOLDOWN_MS) return false;
  lastAlertAt.set(gateway, now);
  return true;
}

/** A transaction was created fine: the streak is over. */
export function recordGatewayCreateSuccess(gateway: string): void {
  failures.delete(gateway);
}

/** Test helper: forget everything. */
export function resetGatewayFailureAlerts(): void {
  failures.clear();
  lastAlertAt.clear();
}

/** Telegram the admins that `gatewayLabel` keeps failing. Never throws; carries
 *  no credential or order data. */
export async function alertAdminsOfGatewayFailure(api: Api, gatewayLabel: string): Promise<void> {
  const text =
    `⚠️ ${gatewayLabel} failed to create a payment ${FAILURES_BEFORE_ALERT} times in the last ${FAILURE_WINDOW_MS / 60000} minutes, ` +
    `so buyers are seeing "payment method unavailable".\n\n` +
    `Check the merchant ID and secret (Settings → Test Connection), the IP whitelist in the ${gatewayLabel} dashboard, and ${gatewayLabel}'s status page.`;
  for (const adminId of adminIds()) {
    try {
      await api.sendMessage(adminId, text);
    } catch (err) {
      logger.error({ err }, `Failed to send the ${gatewayLabel} failure alert to admin ${adminId} — they will not see this notification in Telegram`);
    }
  }
}
