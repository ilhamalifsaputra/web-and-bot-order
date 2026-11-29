import { describe, expect, it } from "vitest";
import { qrisWaitingKb } from "../src/keyboards/customer";

type Button = { text: string; url?: string; callback_data?: string };
const buttons = (kb: ReturnType<typeof qrisWaitingKb>) => kb.inline_keyboard.flat() as Button[];

describe("qrisWaitingKb", () => {
  it("is Refresh, Cancel and Menu when there is no payment page link", () => {
    const b = buttons(qrisWaitingKb(7, "id"));
    expect(b).toHaveLength(3);
    expect(b.every((x) => x.url === undefined)).toBe(true);
  });

  it("puts a payment-page link button first when the QR image could not be shown", () => {
    const rows = qrisWaitingKb(7, "id", "https://pay.tokopay.id/checkout/abc").inline_keyboard;
    expect(rows).toHaveLength(4);
    const first = rows[0]![0] as Button;
    expect(first.url).toBe("https://pay.tokopay.id/checkout/abc");
    expect(first.text).toContain("halaman pembayaran");
  });
});
