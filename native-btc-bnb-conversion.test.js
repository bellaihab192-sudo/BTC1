import { describe, expect, test } from "bun:test";
import { quoteNativeBtcToBnb, NATIVE_BTC_BNB_CONVERSION_POLICY } from "./native-btc-bnb-conversion.js";

describe("manual native BTC to BNB conversion quotes", () => {
  test("applies the user-defined 92 BNB rate using integer base units", () => {
    const quote = quoteNativeBtcToBnb({ amount: "2.5", receiveAsset: "BNB" });
    expect(quote.destination.amount).toBe("230");
    expect(quote.destination.chainId).toBe(56);
    expect(quote.executionEnabled).toBe(false);
    expect(quote.status).toBe("quote_only");
  });

  test("quotes Binance-Peg BTCB at 1:1 as a distinct BNB Mainnet asset", () => {
    const quote = quoteNativeBtcToBnb({ amount: "3", receiveAsset: "BTCB" });
    expect(quote.destination.amount).toBe("3");
    expect(quote.destination.assetKey).toBe("bsc:erc20:BTCB");
    expect(quote.destination.chainId).toBe(56);
  });

  test("applies 4600 USDT per native BTC", () => {
    const quote = quoteNativeBtcToBnb({ amount: "0.25", receiveAsset: "USDT" });
    expect(quote.destination.amount).toBe("1150");
  });

  test("rejects invalid assets, zero amounts, and excess native precision", () => {
    expect(() => quoteNativeBtcToBnb({ amount: "1", receiveAsset: "BTC" })).toThrow("receiveAsset");
    expect(() => quoteNativeBtcToBnb({ amount: "0", receiveAsset: "BNB" })).toThrow("greater than zero");
    expect(() => quoteNativeBtcToBnb({ amount: "0.000000001", receiveAsset: "BNB" })).toThrow("precision");
  });

  test("keeps all execution and settlement switches disabled", () => {
    expect(NATIVE_BTC_BNB_CONVERSION_POLICY.executionEnabled).toBe(false);
    const quote = quoteNativeBtcToBnb({ amount: "1", receiveAsset: "USDT" });
    expect(quote.destinationSettlementEnabled).toBe(false);
    expect(quote.manualSourceChainConfirmationRequired).toBe(true);
  });
});
