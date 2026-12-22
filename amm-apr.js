const SCALE = 1_000_000n;

function decimalPercent(value) {
  const whole = value / SCALE;
  const fraction = (value % SCALE).toString().padStart(6, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

// Annualized trailing-24h fee APR, denominated in the official native BTC asset.
// Pool ordering is counter-asset (asset0) / btc-native (asset1).
export function calculateNativeBtcFeeApr({ reserve0, reserve1, asset0Id, asset1Id,
  swaps = [], quoteAssetId = "btc-native", poolStatus = "disabled", decimals0 = 18, decimals1 = 8 }) {
  const r0 = BigInt(reserve0);
  const r1 = BigInt(reserve1);
  if (asset1Id !== quoteAssetId) {
    throw new TypeError("native BTC must be asset1 for this APR calculation");
  }
  if (poolStatus !== "active" || r0 <= 0n || r1 <= 0n) {
    return { aprPercent: null, feeAprAvailable: false, reason: "pool-not-active-or-no-verified-liquidity",
      fee24hQuoteBaseUnits: "0", tvlQuoteBaseUnits: (2n * r1).toString(), methodology: "trailing-24h-fees-annualized" };
  }
  let feesQuote = 0n;
  for (const swap of swaps) {
    const fee = BigInt(swap.feeBaseUnits || "0");
    if (fee < 0n) throw new TypeError("fee amount cannot be negative");
    if (swap.assetInId === asset1Id) feesQuote += fee;
    else if (swap.assetInId === asset0Id) {
      const numerator = fee * r1 * (10n ** BigInt(decimals0));
      const denominator = r0 * (10n ** BigInt(decimals1));
      feesQuote += numerator / denominator;
    }
  }
  const tvlQuote = 2n * r1;
  if (feesQuote <= 0n || tvlQuote <= 0n) {
    return { aprPercent: null, feeAprAvailable: false, reason: "no-fees-recorded-in-trailing-24h",
      fee24hQuoteBaseUnits: feesQuote.toString(), tvlQuoteBaseUnits: tvlQuote.toString(),
      methodology: "trailing-24h-fees-annualized" };
  }
  const aprScaled = (feesQuote * 36500n * SCALE) / tvlQuote;
  return { aprPercent: decimalPercent(aprScaled), feeAprAvailable: true, reason: null,
    fee24hQuoteBaseUnits: feesQuote.toString(), tvlQuoteBaseUnits: tvlQuote.toString(),
    methodology: "trailing-24h-fees-annualized", estimateOnly: true };
}
