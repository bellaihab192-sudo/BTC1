import { describe, expect, test } from "bun:test";
import { calculateNativeBtcFeeApr } from "./amm-apr.js";

describe("native BTC AMM fee APR", () => {
  test("returns unavailable for disabled or unfunded pools", () => {
    const result = calculateNativeBtcFeeApr({ reserve0:"1000", reserve1:"2000",
      asset0Id:"ethereum", asset1Id:"btc-native", poolStatus:"disabled" });
    expect(result.aprPercent).toBe(null);
    expect(result.feeAprAvailable).toBe(false);
  });

  test("annualizes actual trailing-24h fees in native BTC quote units", () => {
    const result = calculateNativeBtcFeeApr({ reserve0:"100000", reserve1:"200000", decimals0:0, decimals1:0,
      asset0Id:"ethereum", asset1Id:"btc-native", poolStatus:"active",
      swaps:[{assetInId:"btc-native",feeBaseUnits:"100"},{assetInId:"ethereum",feeBaseUnits:"100"}] });
    // With equal decimal scales in this fixture, counter-asset fee converts at the 2:1 reserve ratio.
    expect(result.fee24hQuoteBaseUnits).toBe("300");
    expect(result.tvlQuoteBaseUnits).toBe("400000");
    expect(result.aprPercent).toBe("27.375");
    expect(result.estimateOnly).toBe(true);
  });

  test("converts counter-asset fees across different token decimal scales", () => {
    const result = calculateNativeBtcFeeApr({ reserve0:"100000000000000000000",
      reserve1:"20000000000", decimals0:18, decimals1:8,
      asset0Id:"ethereum", asset1Id:"btc-native", poolStatus:"active",
      swaps:[{assetInId:"ethereum",feeBaseUnits:"1000000000000000000"}] });
    expect(result.fee24hQuoteBaseUnits).toBe("200000000");
    expect(result.tvlQuoteBaseUnits).toBe("40000000000");
    expect(result.aprPercent).toBe("182.5");
  });

  test("does not invent APR when no fees were earned", () => {
    const result = calculateNativeBtcFeeApr({ reserve0:"100", reserve1:"200",
      asset0Id:"bnb-smart-chain", asset1Id:"btc-native", poolStatus:"active", swaps:[] });
    expect(result.aprPercent).toBe(null);
    expect(result.reason).toBe("no-fees-recorded-in-trailing-24h");
  });

  test("rejects pools whose quote asset is not native BTC", () => {
    expect(() => calculateNativeBtcFeeApr({ reserve0:"1", reserve1:"1",
      asset0Id:"btc-native", asset1Id:"ethereum", poolStatus:"active" }))
      .toThrow("native BTC must be asset1");
  });
});
