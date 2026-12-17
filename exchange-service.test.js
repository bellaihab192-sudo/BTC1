import { describe, expect, test } from "bun:test";
import { toBaseUnits, listExchangeMarkets, validateNativeWithdrawalRequest } from "./exchange-service.js";

describe("exchange settlement units", () => {
  test("converts 18-decimal quantities to integer BTC base units", () => {
    expect(toBaseUnits(1n * 10n**18n,8)).toBe(100000000n);
    expect(toBaseUnits(1250000000000000000n,8)).toBe(125000000n);
  });

  test("rejects precision that the asset cannot represent", () => {
    expect(() => toBaseUnits(1000000000000000001n,8)).toThrow("exceeds asset precision");
  });

  test("rejects asset precision above the supported 18 decimal model", () => {
    expect(() => toBaseUnits(1n,24)).toThrow("unsupported asset precision");
  });

  test("fails closed without a persistent database", async () => {
    if (Bun.env.DATABASE_URL) return;
    await expect(listExchangeMarkets()).rejects.toMatchObject({status:503});
  });
});

describe("native BTC withdrawal request validation", () => {
  const destinationAddress = "btc" + "a".repeat(64);
  test("accepts an externally owned valid native BTC address and integer base units", () => {
    expect(validateNativeWithdrawalRequest({
      destinationAddress, amountBaseUnits: "120000000", idempotencyKey: "withdrawal-0001"
    })).toMatchObject({ destinationAddress, amount: 120000000n, idempotencyKey: "withdrawal-0001" });
  });
  test("rejects addresses not matching the native BTC address format", () => {
    expect(() => validateNativeWithdrawalRequest({
      destinationAddress: "btc-not-created-here", amountBaseUnits: "1", idempotencyKey: "withdrawal-0001"
    })).toThrow("valid native BTC destination");
  });
  test("rejects fractional, zero, or unsafe amount encodings", () => {
    for (const amountBaseUnits of ["0", "1.5", "-1", "01", 1]) {
      expect(() => validateNativeWithdrawalRequest({
        destinationAddress, amountBaseUnits, idempotencyKey: "withdrawal-0001"
      })).toThrow("positive integer string");
    }
  });
  test("requires an idempotency key", () => {
    expect(() => validateNativeWithdrawalRequest({
      destinationAddress, amountBaseUnits: "1", idempotencyKey: ""
    })).toThrow("Idempotency-Key");
  });
});
