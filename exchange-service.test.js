import { describe, expect, test } from "bun:test";
import { toBaseUnits, listExchangeMarkets } from "./exchange-service.js";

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
