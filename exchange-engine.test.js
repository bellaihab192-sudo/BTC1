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
