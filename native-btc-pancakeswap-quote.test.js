import { describe, expect, test } from "bun:test";
import { buildNativeBtcPancakeV2Quote, nativeBtcAmountToTokenUnits } from "./native-btc-pancakeswap-quote.js";

const BTC = "0x5542ba9116f2888615be7be1f082d712896ef047";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
const PAIR = "0xf0245493f058725c44e05515ce85d89467572093";
const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const blockHash = "0x" + "a".repeat(64);

function fixture() {
  const marketQuote = {
    network: "bnb-smart-chain-mainnet", chainId: 56,
    source: "PancakeSwap V2 Router getAmountsOut",
    blockNumber: "123456", blockHash,
    bestRoute: {
      provider: "PancakeSwap V2", pairAddress: PAIR,
      path: ["BTC", "WBNB"], tokenPath: [BTC, WBNB],
      amountInBaseUnits: "1000000000000000000",
      amountOutBaseUnits: "92000000000000000000",
      blockNumber: "123456", blockHash
    }
  };
  const liquiditySnapshot = {
    network: "bnb-mainnet", chainId: 56, factory: FACTORY,
    blockNumber: 123456, blockHash,
    pairs: [{
      asset: "BTC", quoteAsset: "WBNB", pair: PAIR,
      pairContractVerified: true, liquidityVerified: true,
      reservesPositive: true, balancesCoverReserves: true,
      assetDecimals: 18, reserveAssetRaw: "1000000000000000000",
      reserveQuoteRaw: "92000000000000000000"
    }]
  };
  return { marketQuote, liquiditySnapshot };
}

describe("native BTC to PancakeSwap V2 BNB quote", () => {
  test("converts native satoshis to the verified BEP-20 BTC precision", () => {
    expect(nativeBtcAmountToTokenUnits("1.25", 18)).toEqual({
      satoshis: 125000000n, tokenBaseUnits: 1250000000000000000n
    });
  });

  test("returns a quote from the exact Factory Pair and same canonical block", () => {
    const { marketQuote, liquiditySnapshot } = fixture();
    marketQuote.bestRoute.amountInBaseUnits = "1000000000000000000";
    const quote = buildNativeBtcPancakeV2Quote({
      sourceAmount: "1", tokenDecimals: 18, marketQuote, liquiditySnapshot, slippageBps: 100
    });
    expect(quote.source.amountSatoshis).toBe("100000000");
    expect(quote.destination.amount).toBe("92");
    expect(quote.destination.minimumAmount).toBe("91.08");
    expect(quote.market.factory).toBe(FACTORY);
    expect(quote.market.pair).toBe(PAIR);
    expect(quote.executionEnabled).toBe(false);
    expect(quote.bridgeReleaseRequired).toBe(true);
  });

  test("rejects stale block, wrong factory/pair, and unverified or one-sided liquidity", () => {
    const base = fixture();
    expect(() => buildNativeBtcPancakeV2Quote({
      sourceAmount: "1", tokenDecimals: 18, ...base,
      liquiditySnapshot: { ...base.liquiditySnapshot, blockHash: "0x" + "b".repeat(64) }
    })).toThrow("reserves and token balances");
    expect(() => buildNativeBtcPancakeV2Quote({
      sourceAmount: "1", tokenDecimals: 18, ...base,
      liquiditySnapshot: { ...base.liquiditySnapshot, factory: "0x" + "1".repeat(40) }
    })).toThrow("reserves and token balances");
    expect(() => buildNativeBtcPancakeV2Quote({
      sourceAmount: "1", tokenDecimals: 18, ...base,
      liquiditySnapshot: { ...base.liquiditySnapshot, pairs: [{ ...base.liquiditySnapshot.pairs[0], liquidityVerified: false }] }
    })).toThrow("reserves and token balances");
    expect(() => buildNativeBtcPancakeV2Quote({
      sourceAmount: "1", tokenDecimals: 18, ...base,
      marketQuote: { ...base.marketQuote, bestRoute: { ...base.marketQuote.bestRoute, pairAddress: "0x" + "2".repeat(40) } }
    })).toThrow("configured BTC/WBNB Pair");
  });

  test("rejects invalid amount precision, invalid slippage, and route amount mismatch", () => {
    expect(() => nativeBtcAmountToTokenUnits("0.000000001", 18)).toThrow("at most 8");
    expect(() => nativeBtcAmountToTokenUnits("0", 18)).toThrow("greater than zero");
    const base = fixture();
    expect(() => buildNativeBtcPancakeV2Quote({
      sourceAmount: "1", tokenDecimals: 18, ...base, slippageBps: 501
    })).toThrow("slippage");
    expect(() => buildNativeBtcPancakeV2Quote({
      sourceAmount: "2", tokenDecimals: 18, ...base
    })).toThrow("source amount");
  });
});
