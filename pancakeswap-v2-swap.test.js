import { describe, expect, test } from "bun:test";
import { assertPancakeV2PairTradable, encodeApprove, encodeExactInputSwap, encodeExactInputSwapToNative, formatTokenAmount, minAmountOut, parseTokenAmount } from "./pancakeswap-v2-swap.js";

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
  test("encodes BTC-to-native-BNB swap by unwrapping WBNB in PancakeSwap Router", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const data = encodeExactInputSwapToNative({
      amountIn: 100n, amountOutMin: 90n, path: [BTC, WBNB],
      recipient: ACCOUNT, deadline, wbnb: WBNB
    });
    expect(data.slice(0, 10)).toBe("0x791ac947");
    expect(BigInt("0x" + data.slice(10, 74))).toBe(100n);
    expect(BigInt("0x" + data.slice(74, 138))).toBe(90n);
    expect(BigInt("0x" + data.slice(138, 202))).toBe(160n);
    expect(data.slice(202, 266)).toBe(ACCOUNT.slice(2).padStart(64, "0"));
    expect(BigInt("0x" + data.slice(266, 330))).toBe(BigInt(deadline));
    expect(BigInt("0x" + data.slice(330, 394))).toBe(2n);
    expect(data.slice(394, 458)).toBe(BTC.slice(2).toLowerCase().padStart(64, "0"));
    expect(data.slice(458, 522)).toBe(WBNB.slice(2).toLowerCase().padStart(64, "0"));
    expect(() => encodeExactInputSwapToNative({
      amountIn: 100n, amountOutMin: 90n, path: [BTC, ACCOUNT],
      recipient: ACCOUNT, deadline, wbnb: WBNB
    })).toThrow("end in WBNB");
  });
  test("rejects unsupported/cyclic paths and expired deadlines", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    expect(() => encodeExactInputSwap({ amountIn: 1n, amountOutMin: 1n, path: [BTC], recipient: ACCOUNT, deadline })).toThrow("path");
    expect(() => encodeExactInputSwap({ amountIn: 1n, amountOutMin: 1n, path: [BTC, BTC], recipient: ACCOUNT, deadline })).toThrow("cyclic");
    expect(() => encodeExactInputSwap({ amountIn: 1n, amountOutMin: 1n, path: [BTC, WBNB], recipient: ACCOUNT, deadline: 1 })).toThrow("future");
  });
  test("allows a directly funded BNB BTC/WBNB pair without requiring native-chain bridge linkage", () => {
    const route = { tokenPath: [BTC, WBNB] };
    const liquidity = { chainId: 56, pairs: [{
      token: BTC, quoteToken: WBNB, pairContractVerified: true,
      liquidityVerified: true, tradingEligible: true,
      reservesPositive: true, balancesCoverReserves: true
    }] };
    expect(assertPancakeV2PairTradable({ route, liquidity, tokenIn: BTC, tokenOut: WBNB, btcToken: BTC, btcbToken: "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c" }).liquidityVerified).toBe(true);
  });
  test("allows a verified BTC/BTCB pair on BNB Mainnet", () => {
    const btcb = "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c";
    const liquidity = { chainId: 56, pairs: [{
      token: BTC, quoteToken: btcb, pairContractVerified: true,
      liquidityVerified: true, tradingEligible: true,
      reservesPositive: true, balancesCoverReserves: true
    }] };
    expect(assertPancakeV2PairTradable({ route: { tokenPath: [BTC, btcb] }, liquidity,
      tokenIn: BTC, tokenOut: btcb, btcToken: BTC, btcbToken: btcb }).tradingEligible).toBe(true);
  });
  test("allows a verified BTCB/WBNB pair on BNB Mainnet", () => {
    const btcb = "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c";
    const liquidity = { chainId: 56, pairs: [{
      token: btcb, quoteToken: WBNB, pairContractVerified: true,
      liquidityVerified: true, tradingEligible: true,
      reservesPositive: true, balancesCoverReserves: true
    }] };
    expect(assertPancakeV2PairTradable({ route: { tokenPath: [btcb, WBNB] }, liquidity,
      tokenIn: btcb, tokenOut: WBNB, btcToken: BTC, btcbToken: btcb }).tradingEligible).toBe(true);
  });
  test("rejects an unverified or one-sided BNB pair", () => {
    const route = { tokenPath: [BTC, WBNB] };
    const liquidity = { chainId: 56, pairs: [{
      token: BTC, quoteToken: WBNB, pairContractVerified: true,
      liquidityVerified: false, tradingEligible: false,
      reservesPositive: false, balancesCoverReserves: true
    }] };
    expect(() => assertPancakeV2PairTradable({ route, liquidity, tokenIn: BTC, tokenOut: WBNB, btcToken: BTC, btcbToken: "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c" })).toThrow("verified two-sided");
  });
  test("rejects routes that are not a directly verified BTC pair", () => {
    const route = { tokenPath: [BTC, WBNB, "0x55d398326f99059ff775485246999027b3197955"] };
    expect(() => assertPancakeV2PairTradable({ route, liquidity: { chainId: 56, pairs: [] }, tokenIn: BTC, tokenOut: "0x55d398326f99059ff775485246999027b3197955", btcToken: BTC, btcbToken: "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c" })).toThrow("directly verified");
  });
  test("formats base units without Number conversion", () => {
    expect(formatTokenAmount("123456789", 8)).toBe("1.23456789");
  });
});
