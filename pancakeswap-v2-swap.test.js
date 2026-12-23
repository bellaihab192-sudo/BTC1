import { describe, expect, test } from "bun:test";
import { assertCrossVenueLiquidityLinked, encodeApprove, encodeExactInputSwap, formatTokenAmount, minAmountOut, parseTokenAmount } from "./pancakeswap-v2-swap.js";

const BTC = "0x5542ba9116f2888615be7be1f082d712896ef047";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const ACCOUNT = "0x1111111111111111111111111111111111111111";

describe("PancakeSwap V2 wallet swap encoding", () => {
  test("parses exact token units without floating point", () => {
    expect(parseTokenAmount("1.23456789", 8)).toBe(123456789n);
    expect(() => parseTokenAmount("0.000000001", 8)).toThrow("precision");
    expect(() => parseTokenAmount("1e3", 18)).toThrow("invalid");
  });
  test("applies bounded slippage using integer arithmetic", () => {
    expect(minAmountOut("100000000", 100)).toBe(99000000n);
    expect(() => minAmountOut("100", 501)).toThrow("between");
    expect(() => minAmountOut("0", 100)).toThrow("positive");
  });
  test("encodes exact approve spender and amount", () => {
    const data = encodeApprove(ROUTER, 123n);
    expect(data.slice(0, 10)).toBe("0x095ea7b3");
    expect(data.slice(10, 74)).toBe(ROUTER.slice(2).toLowerCase().padStart(64, "0"));
    expect(BigInt("0x" + data.slice(74))).toBe(123n);
  });
  test("encodes fee-on-transfer-safe exact-input swap with route and recipient", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const data = encodeExactInputSwap({ amountIn: 100n, amountOutMin: 90n, path: [BTC, WBNB], recipient: ACCOUNT, deadline });
    expect(data.slice(0, 10)).toBe("0x5c11d795");
    expect(BigInt("0x" + data.slice(10, 74))).toBe(100n);
    expect(BigInt("0x" + data.slice(74, 138))).toBe(90n);
    expect(BigInt("0x" + data.slice(138, 202))).toBe(160n);
    expect(data.slice(202, 266)).toBe(ACCOUNT.slice(2).padStart(64, "0"));
    expect(BigInt("0x" + data.slice(266, 330))).toBe(BigInt(deadline));
    expect(BigInt("0x" + data.slice(330, 394))).toBe(2n);
    expect(data.slice(394, 458)).toBe(BTC.slice(2).padStart(64, "0"));
    expect(data.slice(458, 522)).toBe(WBNB.slice(2).toLowerCase().padStart(64, "0"));
  });
  test("rejects unsupported/cyclic paths and expired deadlines", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    expect(() => encodeExactInputSwap({ amountIn: 1n, amountOutMin: 1n, path: [BTC], recipient: ACCOUNT, deadline })).toThrow("path");
    expect(() => encodeExactInputSwap({ amountIn: 1n, amountOutMin: 1n, path: [BTC, BTC], recipient: ACCOUNT, deadline })).toThrow("cyclic");
    expect(() => encodeExactInputSwap({ amountIn: 1n, amountOutMin: 1n, path: [BTC, WBNB], recipient: ACCOUNT, deadline: 1 })).toThrow("future");
  });
  test("requires a verified native-chain to BNB bridge link", () => {
    expect(() => assertCrossVenueLiquidityLinked({ chainId: 56, crossVenueLiquidityLinked: false, pairs: [] }))
      .toThrow("native Mainnet BTC reserve is not linked");
    expect(() => assertCrossVenueLiquidityLinked({ chainId: 56, crossVenueLiquidityLinked: true, pairs: [{ mappingVerified: false, settlementVerified: false }] }))
      .toThrow("asset mapping and bridge settlement");
    expect(assertCrossVenueLiquidityLinked({ chainId: 56, crossVenueLiquidityLinked: true, pairs: [{ mappingVerified: true, settlementVerified: true }] })).toBe(true);
  });
  test("formats base units without Number conversion", () => {
    expect(formatTokenAmount("123456789", 8)).toBe("1.23456789");
  });
});
