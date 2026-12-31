const BTC_DECIMALS = 8;
const BNB_DECIMALS = 18;

// User-authorized reference ratios only; these are not market prices.
const REFERENCE_RATES = Object.freeze({
  BNB: Object.freeze({ btcPerUnitNumerator: 1n, btcPerUnitDenominator: 92n }),
  BTCB: Object.freeze({ btcPerUnitNumerator: 1n, btcPerUnitDenominator: 1n }),
  USDT: Object.freeze({ btcPerUnitNumerator: 1n, btcPerUnitDenominator: 4600n })
});

function fail(message) {
  throw Object.assign(new Error(message), { status: 400 });
}
function pow10(decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) fail("unsupported asset precision");
  return 10n ** BigInt(decimals);
}
function parseUnits(value, decimals, label) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$/.test(value)) fail("invalid " + label);
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) fail(label + " exceeds asset precision");
  return BigInt(whole) * pow10(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals));
}
function formatUnits(value, decimals) {
  const whole = value / pow10(decimals);
  const fraction = (value % pow10(decimals)).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

/**
 * Non-executable reverse quote: a user-specified BNB Mainnet asset amount
 * expressed as native V31 BTC using the project's reference conversion ratios.
 * No source asset is locked and no native BTC is released by this function.
 */
export function quoteBnbAssetToNativeBtc({ amount, sourceAsset, sourceDecimals = BNB_DECIMALS } = {}) {
  const rate = REFERENCE_RATES[sourceAsset];
  if (!rate) fail("sourceAsset must be BNB, BTCB, or USDT");
  const sourceBaseUnits = parseUnits(amount, sourceDecimals, "source amount");
  if (sourceBaseUnits <= 0n) fail("source amount must be greater than zero");

  const numerator = sourceBaseUnits * rate.btcPerUnitNumerator * pow10(BTC_DECIMALS);
  const denominator = pow10(sourceDecimals) * rate.btcPerUnitDenominator;
  if (numerator % denominator !== 0n) fail("conversion result is below one satoshi precision");
  const btcSatoshis = numerator / denominator;
  if (btcSatoshis <= 0n) fail("native BTC output rounds to zero");

  return Object.freeze({
    status: "quote_only",
    source: {
      network: "bnb-smart-chain-mainnet",
      chainId: 56,
      asset: sourceAsset,
      amount,
      decimals: sourceDecimals,
      amountBaseUnits: sourceBaseUnits.toString()
    },
    destination: {
      network: "btc-mainnet-v10",
      asset: "BTC",
      amount: formatUnits(btcSatoshis, BTC_DECIMALS),
      decimals: BTC_DECIMALS,
      amountSatoshis: btcSatoshis.toString()
    },
    referenceRate: {
      source: sourceAsset,
      destination: "BTC",
      ratio: sourceAsset === "BNB" ? "92 BNB : 1 BTC" :
        sourceAsset === "BTCB" ? "1 BTCB : 1 BTC" : "4600 USDT : 1 BTC",
      source: "project-configured-reference-ratio-not-market-price"
    },
    executionEnabled: false,
    sourceFinalityRequired: true,
    nativeReserveReleaseRequired: true,
    reason: "A verified BNB deposit, finality/reorg checks, inventory reconciliation and V31 native reserve signing/broadcast confirmation are required before BTC can be released."
  });
}
