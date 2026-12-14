import { describe, expect, test } from "bun:test";
import { matchLimitOrder } from "./exchange-engine.js";

describe("spot limit matching core", () => {
  const base = { marketId: "BTC-USD", status: "open" };

  test("matches best price first, then time priority, at maker price", () => {
    const result = matchLimitOrder(
      { id: "t1", ...base, side: "buy", price: "101", quantity: "3", createdAt: 10 },
      [
        { id: "s2", ...base, side: "sell", price: "100", quantity: "1", createdAt: 20 },
        { id: "s1", ...base, side: "sell", price: "99", quantity: "1", createdAt: 30 },
        { id: "s0", ...base, side: "sell", price: "99", quantity: "1", createdAt: 10 },
        { id: "s3", ...base, side: "sell", price: "102", quantity: "5", createdAt: 1 },
      ]
    );
    expect(result.trades.map(t => [t.makerOrderId, t.price, t.quantity])).toEqual([
      ["s0", "99", "1"], ["s1", "99", "1"], ["s2", "100", "1"]
    ]);
    expect(result.remainingQuantity).toBe("0");
    expect(result.filled).toBe(true);
  });

  test("does not cross unrelated markets or non-marketable prices", () => {
    const result = matchLimitOrder(
      { id: "b1", ...base, side: "buy", price: "99", quantity: "2", createdAt: 1 },
      [
        { id: "a", ...base, side: "sell", price: "100", quantity: "2", createdAt: 1 },
        { id: "b", ...base, marketId: "ETH-USD", side: "sell", price: "90", quantity: "2", createdAt: 1 },
      ]
    );
    expect(result.trades).toEqual([]);
    expect(result.remainingQuantity).toBe("2");
    expect(result.filled).toBe(false);
  });

  test("sell taker matches highest bid first", () => {
    const result = matchLimitOrder(
      { id: "s1", ...base, side: "sell", price: "98", quantity: "2", createdAt: 3 },
      [
        { id: "b1", ...base, side: "buy", price: "99", quantity: "1", createdAt: 2 },
        { id: "b2", ...base, side: "buy", price: "100", quantity: "1", createdAt: 1 },
      ]
    );
    expect(result.trades.map(t => [t.makerOrderId, t.price])).toEqual([["b2", "100"], ["b1", "99"]]);
  });

  test("rejects malformed or non-positive order values", () => {
    expect(() => matchLimitOrder(
      { id: "x", ...base, side: "buy", price: "-1", quantity: "1", createdAt: 1 }, []
    )).toThrow();
  });

  test("preserves 18-decimal quantities without floating-point rounding", () => {
    const result = matchLimitOrder(
      { id: "t2", ...base, side: "buy", price: "1", quantity: "0.000000000000000003", createdAt: 1 },
      [{ id: "m1", ...base, side: "sell", price: "0.1", quantity: "0.000000000000000002", createdAt: 1 }]
    );
    expect(result.trades[0].quantity).toBe("0.000000000000000002");
    expect(result.remainingQuantity).toBe("0.000000000000000001");
  });
});


describe("additional matching safety cases", () => {
  const base = { marketId: "BTC-USD", status: "open" };

  test("uses deterministic order-id tie break when timestamps are equal", () => {
    const result = matchLimitOrder(
      { id: "t2", ...base, side: "buy", price: "10", quantity: "2", createdAt: 1 },
      [
        { id: "maker-z", ...base, side: "sell", price: "10", quantity: "1", createdAt: 5 },
        { id: "maker-a", ...base, side: "sell", price: "10", quantity: "1", createdAt: 5 },
      ]
    );
    expect(result.trades.map(t => t.makerOrderId)).toEqual(["maker-a", "maker-z"]);
    expect(result.remainingQuantity).toBe("0");
  });

  test("supports partially filled makers and never overfills the taker", () => {
    const result = matchLimitOrder(
      { id: "t3", ...base, side: "buy", price: "20", quantity: "2.5", createdAt: 10 },
      [
        { id: "m1", ...base, side: "sell", price: "19", quantity: "9", remainingQuantity: "1.25", createdAt: 1, status: "partially_filled" },
        { id: "m2", ...base, side: "sell", price: "20", quantity: "9", remainingQuantity: "2", createdAt: 2 },
      ]
    );
    expect(result.trades.map(t => t.quantity)).toEqual(["1.25", "1.25"]);
    expect(result.trades.reduce((sum, t) => sum + BigInt(t.quantity.replace(".", "").padEnd(19, "0")), 0n)).toBe(2500000000000000000n);
    expect(result.remainingQuantity).toBe("0");
    expect(result.filled).toBe(true);
  });

  test("ignores exhausted and zero-remaining resting orders", () => {
    const result = matchLimitOrder(
      { id: "t4", ...base, side: "buy", price: "10", quantity: "1", createdAt: 10 },
      [
        { id: "m0", ...base, side: "sell", price: "9", quantity: "5", remainingQuantity: "0", createdAt: 1 },
        { id: "m1", ...base, side: "sell", price: "9", quantity: "1", remainingQuantity: "0.5", createdAt: 2, status: "partially_filled" },
      ]
    );
    expect(result.trades.map(t => t.makerOrderId)).toEqual(["m1"]);
    expect(result.trades[0].quantity).toBe("0.5");
    expect(result.remainingQuantity).toBe("0.5");
  });

  test("rejects invalid side, missing identifiers, and invalid timestamps", () => {
    expect(() => matchLimitOrder(
      { id: "x", ...base, side: "hold", price: "1", quantity: "1", createdAt: 1 }, []
    )).toThrow();
    expect(() => matchLimitOrder(
      { ...base, side: "buy", price: "1", quantity: "1", createdAt: 1 }, []
    )).toThrow();
    expect(() => matchLimitOrder(
      { id: "x", ...base, side: "buy", price: "1", quantity: "1", createdAt: "not-a-date" },
      [{ id: "m", ...base, side: "sell", price: "1", quantity: "1", createdAt: "also-not-a-date" }]
    )).toThrow();
  });

  test("does not mutate incoming or resting order objects", () => {
    const incoming = { id: "t5", ...base, side: "buy", price: "5", quantity: "2", createdAt: 2 };
    const maker = { id: "m5", ...base, side: "sell", price: "4", quantity: "1", createdAt: 1 };
    const incomingBefore = structuredClone(incoming);
    const makerBefore = structuredClone(maker);
    matchLimitOrder(incoming, [maker]);
    expect(incoming).toEqual(incomingBefore);
    expect(maker).toEqual(makerBefore);
  });

  test("does not match the incoming order against itself", () => {
    const result = matchLimitOrder(
      { id: "same", ...base, side: "buy", price: "10", quantity: "1", createdAt: 1 },
      [{ id: "same", ...base, side: "sell", price: "9", quantity: "1", createdAt: 1 }]
    );
    expect(result.trades).toEqual([]);
    expect(result.remainingQuantity).toBe("1");
  });


});
