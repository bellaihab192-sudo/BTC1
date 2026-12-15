import { describe, expect, test } from "bun:test";
import { toBaseUnits, listExchangeMarkets, bitcoinAmountToSatoshis } from "./exchange-service.js";

describe("Bitcoin Mainnet withdrawal amount parsing", () => {
  test("converts BTC amounts to exact integer satoshis", () => {
    expect(bitcoinAmountToSatoshis("0.00000001")).toBe(1n);
    expect(bitcoinAmountToSatoshis("0.125")).toBe(12500000n);
    expect(bitcoinAmountToSatoshis("1")).toBe(100000000n);
    expect(bitcoinAmountToSatoshis("21000000")).toBe(2100000000000000n);
  });

  test("rejects zero, excess precision, malformed and over-supply amounts", () => {
    for (const value of ["0", "0.000000001", "-1", "01", "1e-8", "21000000.00000001"]) {
      expect(() => bitcoinAmountToSatoshis(value)).toThrow();
    }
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
});
