import { describe, expect, test } from "bun:test";
import { assertCrossVenueLiquidityLinked, assertPancakeV2PairTradable, encodeAddLiquidity, encodeAddLiquidityETH, encodeRemoveLiquidityETH, encodeApprove, encodeExactInputSwap, encodeExactInputSwapToNative, formatTokenAmount, minAmountOut, parseTokenAmount } from "./pancakeswap-v2-swap.js";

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

describe("PancakeSwap V2 add-liquidity encoding", () => {
  test("encodes addLiquidity with exact tokens, amounts, recipient and deadline", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const data = encodeAddLiquidity({
      tokenA: BTC, tokenB: WBNB, amountADesired: 100n, amountBDesired: 200n,
      amountAMin: 99n, amountBMin: 198n, recipient: ACCOUNT, deadline
    });
    expect(data.slice(0, 10)).toBe("0xe8e33700");
    const words = data.slice(10).match(/.{64}/g);
    expect(words).toHaveLength(8);
    expect(words[0]).toBe(BTC.slice(2).toLowerCase().padStart(64, "0"));
    expect(words[1]).toBe(WBNB.slice(2).toLowerCase().padStart(64, "0"));
    expect(BigInt("0x" + words[2])).toBe(100n);
    expect(BigInt("0x" + words[3])).toBe(200n);
    expect(BigInt("0x" + words[4])).toBe(99n);
    expect(BigInt("0x" + words[5])).toBe(198n);
    expect(words[6]).toBe(ACCOUNT.slice(2).padStart(64, "0"));
    expect(BigInt("0x" + words[7])).toBe(BigInt(deadline));
  });
  test("rejects identical tokens, invalid amounts and expired deadlines", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    expect(() => encodeAddLiquidity({tokenA:BTC,tokenB:BTC,amountADesired:1n,amountBDesired:1n,amountAMin:1n,amountBMin:1n,recipient:ACCOUNT,deadline})).toThrow("different");
    expect(() => encodeAddLiquidity({tokenA:BTC,tokenB:WBNB,amountADesired:0n,amountBDesired:1n,amountAMin:0n,amountBMin:1n,recipient:ACCOUNT,deadline})).toThrow("amounts");
    expect(() => encodeAddLiquidity({tokenA:BTC,tokenB:WBNB,amountADesired:1n,amountBDesired:1n,amountAMin:1n,amountBMin:1n,recipient:ACCOUNT,deadline:1})).toThrow("future");
  });
});

describe("PancakeSwap V2 addLiquidityETH encoding", () => {
  test("encodes BTC token amount, BNB value floor, recipient and deadline", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const data = encodeAddLiquidityETH({
      token: BTC, amountTokenDesired: 100n, amountTokenMin: 99n,
      amountETHMin: 198n, recipient: ACCOUNT, deadline
    });
    expect(data.slice(0,10)).toBe("0xf305d719");
    const words=data.slice(10).match(/.{64}/g);
    expect(words).toHaveLength(6);
    expect(words[0]).toBe(BTC.slice(2).toLowerCase().padStart(64,"0"));
    expect(BigInt("0x"+words[1])).toBe(100n);
    expect(BigInt("0x"+words[2])).toBe(99n);
    expect(BigInt("0x"+words[3])).toBe(198n);
    expect(words[4]).toBe(ACCOUNT.slice(2).padStart(64,"0"));
    expect(BigInt("0x"+words[5])).toBe(BigInt(deadline));
  });
});


describe("PancakeSwap V2 verified BTC market pair execution guards", () => {
  const BTCB = "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c";
  const USDT = "0x55d398326f99059fF775485246999027B3197955";
  const verifiedPair = {
    asset: "BTC", quoteAsset: "BTCB", quoteToken: BTCB,
    pair: "0x2222222222222222222222222222222222222222",
    pairContractVerified: true, quoteTokenContractPresent: true,
    liquidityVerified: true, reservesPositive: true, balancesCoverReserves: true,
    reserveAssetRaw: "1000", reserveQuoteRaw: "2000", blockNumber: 12345
  };
  const verifiedWbnbPair = {
    ...verifiedPair, quoteAsset: "WBNB", quoteToken: WBNB,
    pair: "0x3333333333333333333333333333333333333333"
  };
  const verifiedUsdtPair = {
    ...verifiedPair, quoteAsset: "USDT", quoteToken: USDT,
    pair: "0x4444444444444444444444444444444444444444"
  };
  const verifiedBtcbUsdtPair = {
    ...verifiedPair, asset: "BTCB", quoteAsset: "USDT", quoteToken: USDT,
    pair: "0x5555555555555555555555555555555555555555"
  };
  const verifiedBtcbWbnbPair = {
    ...verifiedPair, asset: "BTCB", quoteAsset: "WBNB", quoteToken: WBNB,
    pair: "0x6666666666666666666666666666666666666666"
  };
  const snapshot = {
    chainId: 56, blockNumber: 12345, blockHash: "0x" + "a".repeat(64),
    assets: [
      { symbol: "BTC", address: BTC, contractCodePresent: true },
      { symbol: "BTCB", address: BTCB, contractCodePresent: true }
    ],
    pairs: [verifiedPair, verifiedWbnbPair, verifiedUsdtPair, verifiedBtcbUsdtPair, verifiedBtcbWbnbPair]
  };
  const args = {
    route: { tokenPath: [BTC, BTCB] }, liquidity: snapshot,
    tokenIn: BTC, tokenOut: BTCB
  };

  test("accepts the exact BTC/BTCB pair from the flat verifier snapshot", () => {
    expect(assertPancakeV2PairTradable(args)).toBe(verifiedPair);
  });

  test("accepts other allowlisted official BTC market pairs and either swap direction", () => {
    expect(assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [BTC, WBNB] }, tokenOut: WBNB
    })).toBe(verifiedWbnbPair);
    expect(assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [WBNB, BTC] }, tokenIn: WBNB, tokenOut: BTC
    })).toBe(verifiedWbnbPair);
    expect(assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [BTC, USDT] }, tokenOut: USDT
    })).toBe(verifiedUsdtPair);
    expect(assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [BTCB, USDT] }, tokenIn: BTCB, tokenOut: USDT
    })).toBe(verifiedBtcbUsdtPair);
    expect(assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [BTCB, WBNB] }, tokenIn: BTCB, tokenOut: WBNB
    })).toBe(verifiedBtcbWbnbPair);
  });

  test("rejects absent, empty, one-sided, unverified-token and stale pair evidence", () => {
    for (const patch of [
      { liquidityVerified: false }, { reservesPositive: false },
      { balancesCoverReserves: false }, { pairContractVerified: false },
      { quoteTokenContractPresent: false }, { reserveAssetRaw: "0" },
      { blockNumber: 12344 }
    ]) {
      expect(() => assertPancakeV2PairTradable({
        ...args, liquidity: { ...snapshot, pairs: [{ ...verifiedPair, ...patch }] }
      })).toThrow("verified two-sided");
    }
  });

  test("rejects wrong chain, unknown pairs, route mismatch and indirect paths", () => {
    expect(() => assertPancakeV2PairTradable({
      ...args, liquidity: { ...snapshot, chainId: 1 }
    })).toThrow("BNB Mainnet");
    expect(() => assertPancakeV2PairTradable({
      ...args, tokenOut: "0x9999999999999999999999999999999999999999",
      route: { tokenPath: [BTC, "0x9999999999999999999999999999999999999999"] }
    })).toThrow("verified two-sided");
    expect(() => assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [BTCB, BTC] }
    })).toThrow("route does not match");
    expect(() => assertPancakeV2PairTradable({
      ...args, route: { tokenPath: [BTC, WBNB, BTCB] }
    })).toThrow("directly verified");
  });

  test("encodes native BNB output only through canonical WBNB", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const data = encodeExactInputSwapToNative({
      amountIn: 100n, amountOutMin: 90n, path: [BTC, WBNB],
      recipient: ACCOUNT, deadline, wbnb: WBNB
    });
    expect(data.slice(0, 10)).toBe("0x791ac947");
    expect(BigInt("0x" + data.slice(10, 74))).toBe(100n);
    expect(BigInt("0x" + data.slice(74, 138))).toBe(90n);
    expect(data.slice(202, 266)).toBe(ACCOUNT.slice(2).padStart(64, "0"));
    expect(() => encodeExactInputSwapToNative({
      amountIn: 1n, amountOutMin: 1n, path: [BTC, BTCB],
      recipient: ACCOUNT, deadline, wbnb: WBNB
    })).toThrow("end in WBNB");
  });
});

describe("PancakeSwap V2 remove-liquidity encoding", () => {
  test("encodes removeLiquidityETH for the exact BTC token, LP amount, minima and wallet", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    const data = encodeRemoveLiquidityETH({
      token: BTC, liquidity: 123n, amountTokenMin: 45n,
      amountETHMin: 67n, recipient: ACCOUNT, deadline
    });
    expect(data.slice(0, 10)).toBe("0x02751cec");
    const words = data.slice(10).match(/.{64}/g);
    expect(words).toHaveLength(6);
    expect(words[0]).toBe(BTC.slice(2).toLowerCase().padStart(64, "0"));
    expect(BigInt("0x" + words[1])).toBe(123n);
    expect(BigInt("0x" + words[2])).toBe(45n);
    expect(BigInt("0x" + words[3])).toBe(67n);
    expect(words[4]).toBe(ACCOUNT.slice(2).padStart(64, "0"));
    expect(BigInt("0x" + words[5])).toBe(BigInt(deadline));
  });
  test("rejects zero LP amount and expired deadline", () => {
    const deadline = Math.floor(Date.now() / 1000) + 300;
    expect(() => encodeRemoveLiquidityETH({token:BTC,liquidity:0n,amountTokenMin:0n,amountETHMin:0n,recipient:ACCOUNT,deadline})).toThrow("removal amounts");
    expect(() => encodeRemoveLiquidityETH({token:BTC,liquidity:1n,amountTokenMin:0n,amountETHMin:0n,recipient:ACCOUNT,deadline:1})).toThrow("future");
  });
});
