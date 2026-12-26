import { describe, expect, test } from "bun:test";
import { toBaseUnits, listExchangeMarkets, listExchangeAssets, validateMainnetWithdrawalRequest } from "./exchange-service.js";

describe("Bitcoin Mainnet withdrawal request validation", () => {
  test("accepts a valid Mainnet destination and integer base units", () => {
    const request = validateMainnetWithdrawalRequest({
      destinationAddress: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
      amountBaseUnits: "100000000",
      feeBaseUnits: "1000",
      idempotencyKey: "withdrawal-request-0001"
    });
    expect(request.amountBaseUnits).toBe("100000000");
    expect(request.destinationAddress).toStartWith("bc1q");
  });
  test("rejects non-integer amounts and missing idempotency keys", () => {
    expect(() => validateMainnetWithdrawalRequest({
      destinationAddress: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
      amountBaseUnits: "1.5", feeBaseUnits: "0", idempotencyKey: "withdrawal-request-0001"
    })).toThrow("positive integer");
    expect(() => validateMainnetWithdrawalRequest({
      destinationAddress: "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh",
      amountBaseUnits: "1", feeBaseUnits: "0", idempotencyKey: ""
    })).toThrow("idempotency key");
  });
});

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

  test("registers Bitcoin Mainnet BTC as the sole branded native asset", async () => {
    if (!Bun.env.DATABASE_URL) return;
    const assets = await listExchangeAssets();
    const nativeAssets = assets.filter(asset => asset.isNative);
    expect(nativeAssets).toHaveLength(1);
    expect(nativeAssets[0]).toMatchObject({
      id: "btc-native",
      name: "Bitcoin Mainnet",
      symbol: "BTC",
      decimals: 8,
      isNative: true,
      logoUrl: "https://cryptologos.cc/logos/bitcoin-btc-logo.png"
    });
  });
});
