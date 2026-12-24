const SOURCE_ASSET = "btc:native";
const SOURCE_DECIMALS = 8;

// User-authorized fixed conversion ratios. These are policy quotes, not market prices.
const ROUTES = Object.freeze({
  BNB: Object.freeze({ assetKey: "bsc:native:BNB", numerator: 92n, denominator: 1n, decimals: 18 }),
  BTC: Object.freeze({ assetKey: "bsc:erc20:BTC", numerator: 1n, denominator: 1n, decimals: 18 }),
  USDT: Object.freeze({ assetKey: "bsc:erc20:USDT", numerator: 4600n, denominator: 1n, decimals: 18 })
});

function fail(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function pow10(decimals) {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) fail("unsupported asset precision");
  return 10n ** BigInt(decimals);
}

function parseUnits(value, decimals, field) {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?$/.test(value)) {
    fail("invalid " + field);
  }
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) fail(field + " exceeds native asset precision");
  return BigInt(whole) * pow10(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals));
}

function formatUnits(value, decimals) {
  const scale = pow10(decimals);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

/**
 * Produces a deterministic, non-executable quote for manually initiated
 * native-chain BTC -> BNB Mainnet conversion. It never signs, broadcasts,
 * locks, burns, mints, or transfers funds.
 */
export function quoteNativeBtcToBnb({ amount, receiveAsset, sourceDecimals = SOURCE_DECIMALS } = {}) {
  const route = ROUTES[receiveAsset];
  if (!route) fail("receiveAsset must be BNB, BTC, or USDT");
  const sourceBaseUnits = parseUnits(amount, sourceDecimals, "source amount");
  if (sourceBaseUnits <= 0n) fail("source amount must be greater than zero");

  const numerator = sourceBaseUnits * route.numerator * pow10(route.decimals);
  const denominator = pow10(sourceDecimals) * route.denominator;
  if (numerator % denominator !== 0n) fail("conversion result exceeds destination precision");
  const destinationBaseUnits = numerator / denominator;

  return Object.freeze({
    status: "quote_only",
    source: { assetKey: SOURCE_ASSET, amount, decimals: sourceDecimals, amountBaseUnits: sourceBaseUnits.toString() },
    destination: {
      network: "bnb-smart-chain-mainnet",
      chainId: 56,
      assetKey: route.assetKey,
      symbol: receiveAsset,
      amount: formatUnits(destinationBaseUnits, route.decimals),
      decimals: route.decimals,
      amountBaseUnits: destinationBaseUnits.toString()
    },
    fixedRate: { source: "1 BTC", destination: receiveAsset === "BNB" ? "92 BNB" : receiveAsset === "BTC" ? "1 BTC" : "4600 USDT" },
    executionEnabled: false,
    manualSourceChainConfirmationRequired: true,
    destinationSettlementEnabled: false,
    reason: "Bridge custody, source-chain lock finality, and BNB token contract verification are not yet approved."
  });
}

export const NATIVE_BTC_BNB_CONVERSION_POLICY = Object.freeze({
  sourceAsset: SOURCE_ASSET,
  sourceDecimals: SOURCE_DECIMALS,
  network: "bnb-smart-chain-mainnet",
  chainId: 56,
  routes: Object.freeze({
    BNB: "92 BNB per 1 native BTC",
    BTC: "1 official BTC token per 1 native BTC",
    USDT: "4600 USDT per 1 native BTC"
  }),
  executionEnabled: false
});
