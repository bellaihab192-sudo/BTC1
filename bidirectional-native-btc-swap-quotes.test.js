import { describe, expect, test } from "bun:test";
import { quoteBnbAssetToNativeBtc } from "./bidirectional-native-btc-swap-quotes.js";

describe("BNB Mainnet asset to native V31 BTC reverse quotes", () => {
  test("quotes BNB to native BTC using the configured reference ratio", () => {
    const q = quoteBnbAssetToNativeBtc({ amount: "92", sourceAsset: "BNB" });
    expect(q.destination.amount).toBe("1");
    expect(q.destination.amountSatoshis).toBe("100000000");
    expect(q.executionEnabled).toBe(false);
    expect(q.status).toBe("quote_only");
  });

  test("quotes BTCB and USDT in the reverse direction", () => {
    expect(quoteBnbAssetToNativeBtc({ amount: "1", sourceAsset: "BTCB" }).destination.amount).toBe("1");
    expect(quoteBnbAssetToNativeBtc({ amount: "4600", sourceAsset: "USDT" }).destination.amount).toBe("1");
  });

  test("rejects unknown assets, invalid amounts and precision loss", () => {
    expect(() => quoteBnbAssetToNativeBtc({ amount: "1", sourceAsset: "DOGE" })).toThrow();
    expect(() => quoteBnbAssetToNativeBtc({ amount: "0", sourceAsset: "BNB" })).toThrow();
    expect(() => quoteBnbAssetToNativeBtc({ amount: "0.000000000000000001", sourceAsset: "USDT" })).toThrow();
  });

  test("never represents a quote as an executed or settled swap", () => {
    const q = quoteBnbAssetToNativeBtc({ amount: "92", sourceAsset: "BNB" });
    expect(q.executionEnabled).toBe(false);
    expect(q.nativeReserveReleaseRequired).toBe(true);
    expect(q.sourceFinalityRequired).toBe(true);
  });
});
