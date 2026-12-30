import { describe, expect, test } from "bun:test";
import { assertNativeAmmSettlementSupported } from "./amm-service.js";

describe("native BTC AMM settlement guard", () => {
  test("blocks native BTC pools until V31 transaction settlement is integrated", () => {
    expect(() => assertNativeAmmSettlementSupported({ asset0_id: "btc-native", asset1_id: "token:usdt" }))
      .toThrow("V31 consensus transaction construction");
    expect(() => assertNativeAmmSettlementSupported({ asset0_id: "token:usdt", asset1_id: "btc:native" }))
      .toThrow("V31 consensus transaction construction");
  });
  test("does not block non-native internal pools", () => {
    expect(() => assertNativeAmmSettlementSupported({ asset0_id: "token:usdt", asset1_id: "token:bnb" }))
      .not.toThrow();
  });
  test("does not silently accept a missing pool object", () => {
    expect(() => assertNativeAmmSettlementSupported(null)).not.toThrow();
  });
});
