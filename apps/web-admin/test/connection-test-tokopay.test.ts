import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  getTokopayCreds: vi.fn(),
  getPaydisiniCreds: vi.fn(),
  checkMerchantBalance: vi.fn(),
  paydisiniCheck: vi.fn(),
}));

vi.mock("@app/db", () => ({
  prisma: {},
  resolveBybitConfig: vi.fn(),
  resolveBinanceInternalConfig: vi.fn(),
  getTokopayCreds: mocks.getTokopayCreds,
  getPaydisiniCreds: mocks.getPaydisiniCreds,
  getNowpaymentsCreds: vi.fn(),
  getDigiflazzCreds: vi.fn(),
  getKokinpayCreds: vi.fn(),
  getXenditCreds: vi.fn(),
}));
vi.mock("@app/core/payments/tokopay", () => ({ checkMerchantBalance: mocks.checkMerchantBalance }));
vi.mock("@app/core/payments/paydisini", () => ({ checkTransaction: mocks.paydisiniCheck }));

import { testTokopay, testPaydisini } from "../src/lib/connectionTest";

describe("TokoPay connection test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getTokopayCreds.mockResolvedValue({ merchantId: "M1", secret: "S1", channel: "QRIS" });
  });

  it("passes only when TokoPay accepts the credentials", async () => {
    mocks.checkMerchantBalance.mockResolvedValue({ ok: true, storeName: "Trustance" });
    const result = await testTokopay();
    expect(result.ok).toBe(true);
    expect(result.detail).toContain("Trustance");
  });

  it("fails on 'Unauthorized' and points at merchant ID, secret and IP whitelist", async () => {
    mocks.checkMerchantBalance.mockResolvedValue({ ok: false, reason: "unauthorized", message: "Unauthorized" });
    const result = await testTokopay();
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("Whitelist IP");
    expect(result.detail).not.toContain("S1");
  });

  it("reports an unreachable gateway as a failure", async () => {
    mocks.checkMerchantBalance.mockRejectedValue(new Error("TokoPay balance HTTP 502"));
    expect((await testTokopay()).ok).toBe(false);
  });
});

describe("PayDisini connection test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getPaydisiniCreds.mockResolvedValue({ userKey: "u", apiKey: "k" });
  });

  it("no longer treats an 'Unauthorized' rejection as a working connection", async () => {
    mocks.paydisiniCheck.mockRejectedValue(new Error("PayDisini status rejected: Unauthorized"));
    expect((await testPaydisini()).ok).toBe(false);
  });

  it("still treats an ordinary not-found rejection as reachable", async () => {
    mocks.paydisiniCheck.mockRejectedValue(new Error("PayDisini status rejected: Data tidak ditemukan"));
    expect((await testPaydisini()).ok).toBe(true);
  });
});
