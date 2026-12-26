const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const PAIR = "0xf0245493f058725c44e05515ce85d89467572093";
const BTC = "0x5542ba9116f2888615be7be1f082d712896ef047";
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";

function fail(message, status = 409) {
  throw Object.assign(new Error(message), { status });
}

export function nativeBtcAmountToTokenUnits(amount, tokenDecimals) {
  const decimals = Number(tokenDecimals);
  if (!Number.isInteger(decimals) || decimals < 8 || decimals > 18) {
    fail("official BNB BTC token precision is not verified (expected 8–18 decimals)", 503);
  }
  if (typeof amount !== "string" || !/^(?:0|[1-9][0-9]*)(?:[.][0-9]{1,8})?$/.test(amount)) {
    fail("native BTC amount must be a positive decimal with at most 8 places", 400);
  }
  const [whole, fraction = ""] = amount.split(".");
  const satoshis = BigInt(whole) * 100000000n + BigInt((fraction + "00000000").slice(0, 8));
  if (satoshis <= 0n) fail("native BTC amount must be greater than zero", 400);
  return {
    satoshis,
    tokenBaseUnits: satoshis * (10n ** BigInt(decimals - 8))
  };
}

function formatUnits(value, decimals) {
  const n = BigInt(value);
  const scale = 10n ** BigInt(decimals);
  const whole = n / scale;
  const fraction = (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

export function buildNativeBtcPancakeV2Quote({
  sourceAmount, tokenDecimals, marketQuote, liquiditySnapshot, slippageBps = 100
} = {}) {
  const { satoshis, tokenBaseUnits } = nativeBtcAmountToTokenUnits(sourceAmount, tokenDecimals);
  const bps = Number(slippageBps);
  if (!Number.isInteger(bps) || bps < 1 || bps > 500) fail("slippage must be between 1 and 500 basis points", 400);
  if (!marketQuote || marketQuote.chainId !== 56 ||
      marketQuote.network !== "bnb-smart-chain-mainnet" ||
      marketQuote.source !== "PancakeSwap V2 Router getAmountsOut" ||
      !/^0x[0-9a-f]{64}$/i.test(marketQuote.blockHash || "") ||
      !marketQuote.bestRoute) {
    fail("PancakeSwap V2 did not return a canonical BNB Mainnet quote");
  }
  const route = marketQuote.bestRoute;
  if (route.provider !== "PancakeSwap V2" ||
      route.pairAddress?.toLowerCase() !== PAIR ||
      route.path?.length !== 2 || route.path[0] !== "BTC" || route.path[1] !== "WBNB" ||
      route.tokenPath?.length !== 2 ||
      route.tokenPath[0]?.toLowerCase() !== BTC ||
      route.tokenPath[1]?.toLowerCase() !== WBNB ||
      route.blockHash?.toLowerCase() !== marketQuote.blockHash.toLowerCase() ||
      String(route.blockNumber) !== String(marketQuote.blockNumber) ||
      BigInt(route.amountInBaseUnits || "0") !== tokenBaseUnits ||
      BigInt(route.amountOutBaseUnits || "0") <= 0n) {
    fail("PancakeSwap quote does not match the configured BTC/WBNB Pair and source amount");
  }
  const pair = liquiditySnapshot?.pairs?.find(item =>
    item.asset === "BTC" && item.quoteAsset === "WBNB" &&
    item.pair?.toLowerCase() === PAIR
  );
  if (!liquiditySnapshot || liquiditySnapshot.chainId !== 56 ||
      liquiditySnapshot.network !== "bnb-mainnet" ||
      String(liquiditySnapshot.blockNumber) !== String(marketQuote.blockNumber) ||
      liquiditySnapshot.blockHash?.toLowerCase() !== marketQuote.blockHash.toLowerCase() ||
      liquiditySnapshot.factory?.toLowerCase() !== FACTORY ||
      pair?.pairContractVerified !== true || pair?.liquidityVerified !== true ||
      pair?.reservesPositive !== true || pair?.balancesCoverReserves !== true ||
      Number(pair.assetDecimals) !== Number(tokenDecimals) ||
      BigInt(pair.reserveAssetRaw || "0") <= 0n ||
      BigInt(pair.reserveQuoteRaw || "0") <= 0n) {
    fail("BTC/WBNB Pair reserves and token balances are not verified at the exact quote block");
  }
  const amountOut = BigInt(route.amountOutBaseUnits);
  const minAmountOut = amountOut * BigInt(10000 - bps) / 10000n;
  if (minAmountOut <= 0n) fail("minimum BNB output rounds to zero");
  return Object.freeze({
    status: "quote_only",
    source: {
      network: "btc-mainnet-v10",
      asset: "BTC",
      amount: sourceAmount,
      amountSatoshis: satoshis.toString()
    },
    bridgeRepresentation: {
      network: "bnb-smart-chain-mainnet",
      chainId: 56,
      token: BTC,
      decimals: Number(tokenDecimals),
      amountBaseUnits: tokenBaseUnits.toString(),
      conversion: "1 native BTC : 1 official BTC BEP-20 target (bridge release required)"
    },
    destination: {
      network: "bnb-smart-chain-mainnet",
      asset: "BNB",
      amount: formatUnits(amountOut, 18),
      amountBaseUnits: amountOut.toString(),
      minimumAmount: formatUnits(minAmountOut, 18),
      minimumAmountBaseUnits: minAmountOut.toString(),
      decimals: 18,
      outputMethod: "PancakeSwap V2 swapExactTokensForETH unwraps WBNB to native BNB"
    },
    market: {
      dex: "PancakeSwap V2",
      factory: FACTORY,
      pair: PAIR,
      router: "0x10ED43C718714eb63d5aA57B78B54704E256024E",
      path: route.path,
      blockNumber: String(marketQuote.blockNumber),
      blockHash: marketQuote.blockHash,
      slippageBps: bps
    },
    executionEnabled: false,
    bridgeReleaseRequired: true,
    reason: "This is a live BNB-side market quote only. Native BTC finality, audited deployed bridge escrow, BTC token release and funded custody are not yet enabled; no cross-chain swap can be executed."
  });
}
