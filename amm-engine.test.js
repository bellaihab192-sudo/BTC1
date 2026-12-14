import { describe, expect, test } from "bun:test";
import { quoteExactIn, quotePoolSwap } from "./amm-engine.js";

describe("constant-product AMM engine", () => {
  test("quotes exact input with fee and integer arithmetic", () => {
    const q = quoteExactIn({ reserveIn: "1000000", reserveOut: "2000000", amountIn: "10000", feeBps: 30 });
    expect(q.amountIn).toBe("10000");
    expect(q.feeAmount).toBe("30");
    expect(q.amountOut).toBe("19743");
    expect(q.reserveInAfter).toBe("1010000");
    expect(q.reserveOutAfter).toBe("1980257");
  });

  test("supports both pool directions", () => {
    expect(quotePoolSwap({ reserve0: "1000000", reserve1: "2000000", assetIn: "asset0", amountIn: "1000" }).direction).toBe("0_to_1");
    expect(quotePoolSwap({ reserve0: "1000000", reserve1: "2000000", assetIn: "asset1", amountIn: "1000" }).direction).toBe("1_to_0");
  });

  test("rejects invalid reserves, amounts and fee rates", () => {
    expect(() => quoteExactIn({ reserveIn: "0", reserveOut: "2", amountIn: "1" })).toThrow();
    expect(() => quoteExactIn({ reserveIn: "2", reserveOut: "2", amountIn: "0" })).toThrow();
    expect(() => quoteExactIn({ reserveIn: "2", reserveOut: "2", amountIn: "1", feeBps: 1001 })).toThrow();
  });

  test("does not use floating-point and rejects dust that rounds to zero", () => {
    expect(() => quoteExactIn({ reserveIn: "999999999999999999999999", reserveOut: "2", amountIn: "1", feeBps: 30 })).toThrow();
    const q = quoteExactIn({ reserveIn: "100000000000000000000000", reserveOut: "200000000000000000000000", amountIn: "1000000000000000000", feeBps: 0 });
    expect(BigInt(q.amountOut)).toBeGreaterThan(0n);
  });

  test("keeps output strictly below output reserve", () => {
    const q = quoteExactIn({ reserveIn: "1", reserveOut: "1000000", amountIn: "999999999999999999999", feeBps: 0 });
    expect(BigInt(q.amountOut)).toBeLessThan(1000000n);
  });
});
