import { describe, expect, test } from "bun:test";
import { validateWithdrawalRequest } from "./withdrawal-service.js";

const valid = {
  userId: "11111111-1111-4111-8111-111111111111",
  assetId: "btc-native",
  networkId: "btc-native",
  destinationAddress: "btc" + "a".repeat(64),
  amountBaseUnits: "120000000",
  feeBaseUnits: "1000",
  idempotencyKey: "withdrawal-test-0001"
};

describe("withdrawal request validation", () => {
  test("accepts BTC native integer base units without floating point", () => {
    const result = validateWithdrawalRequest(valid);
    expect(result.amount).toBe(120000000n);
    expect(result.fee).toBe(1000n);
  });

  test("rejects non-integer base units and scientific notation", () => {
    expect(() => validateWithdrawalRequest({ ...valid, amountBaseUnits: "1.5" })).toThrow();
    expect(() => validateWithdrawalRequest({ ...valid, amountBaseUnits: "1e8" })).toThrow();
  });

  test("rejects an invalid BTC native destination", () => {
    expect(() => validateWithdrawalRequest({ ...valid, destinationAddress: "bc1invalid" })).toThrow();
  });

  test("fails closed for networks without an implemented withdrawal adapter", () => {
    expect(() => validateWithdrawalRequest({ ...valid, assetId: "ethereum", networkId: "ethereum" }))
      .toThrow("withdrawal adapter is not implemented for this network");
  });

  test("requires a stable idempotency key", () => {
    expect(() => validateWithdrawalRequest({ ...valid, idempotencyKey: "short" })).toThrow();
  });

  test("rejects zero or negative values", () => {
    expect(() => validateWithdrawalRequest({ ...valid, amountBaseUnits: "0" })).toThrow();
    expect(() => validateWithdrawalRequest({ ...valid, feeBaseUnits: "-1" })).toThrow();
  });
});
