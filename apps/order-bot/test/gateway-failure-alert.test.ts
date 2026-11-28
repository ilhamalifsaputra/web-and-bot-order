import { beforeEach, describe, expect, it } from "vitest";
import {
  ALERT_COOLDOWN_MS,
  FAILURE_WINDOW_MS,
  recordGatewayCreateFailure,
  recordGatewayCreateSuccess,
  resetGatewayFailureAlerts,
} from "../src/payments/gatewayFailureAlert";

beforeEach(() => resetGatewayFailureAlerts());

describe("gateway failure alert", () => {
  it("stays quiet for one or two failures and alerts on the third inside the window", () => {
    expect(recordGatewayCreateFailure("tokopay", 0)).toBe(false);
    expect(recordGatewayCreateFailure("tokopay", 1_000)).toBe(false);
    expect(recordGatewayCreateFailure("tokopay", 2_000)).toBe(true);
  });

  it("does not count failures spread beyond the window", () => {
    recordGatewayCreateFailure("tokopay", 0);
    recordGatewayCreateFailure("tokopay", 1_000);
    expect(recordGatewayCreateFailure("tokopay", FAILURE_WINDOW_MS + 5_000)).toBe(false);
  });

  it("alerts again only after the cooldown", () => {
    recordGatewayCreateFailure("tokopay", 0);
    recordGatewayCreateFailure("tokopay", 1_000);
    expect(recordGatewayCreateFailure("tokopay", 2_000)).toBe(true);
    expect(recordGatewayCreateFailure("tokopay", 3_000)).toBe(false);
    const later = ALERT_COOLDOWN_MS + 10_000;
    recordGatewayCreateFailure("tokopay", later);
    recordGatewayCreateFailure("tokopay", later + 1_000);
    expect(recordGatewayCreateFailure("tokopay", later + 2_000)).toBe(true);
  });

  it("a success ends the streak, and gateways are tracked separately", () => {
    recordGatewayCreateFailure("tokopay", 0);
    recordGatewayCreateFailure("tokopay", 1_000);
    recordGatewayCreateSuccess("tokopay");
    expect(recordGatewayCreateFailure("tokopay", 2_000)).toBe(false);
    recordGatewayCreateFailure("paydisini", 0);
    recordGatewayCreateFailure("paydisini", 1_000);
    expect(recordGatewayCreateFailure("tokopay", 3_000)).toBe(false);
  });
});
