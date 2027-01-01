const SWAP_SELECTOR = "5c11d795"; // swapExactTokensForTokensSupportingFeeOnTransferTokens
const APPROVE_SELECTOR = "095ea7b3";
const MAX_UINT256 = (1n << 256n) - 1n;

function fail(message) { throw new TypeError(message); }
function address(value, field = "address") {
  if (typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value)) fail("invalid " + field);
  return value.toLowerCase();
}
function word(value) {
  const n = BigInt(value);
  if (n < 0n || n > MAX_UINT256) fail("uint256 out of range");
  return n.toString(16).padStart(64, "0");
}
function addressWord(value) { return address(value).slice(2).padStart(64, "0"); }

export function parseTokenAmount(value, decimals) {
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 18) fail("unsupported token decimals");
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)) fail("invalid token amount");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > d) fail("amount exceeds token precision");
  const amount = BigInt(whole) * (10n ** BigInt(d)) + BigInt((fraction + "0".repeat(d)).slice(0, d) || "0");
  if (amount <= 0n) fail("amount must be positive");
  return amount;
}

export function minAmountOut(quotedAmountOut, slippageBps) {
  const quoted = BigInt(quotedAmountOut);
  const bps = Number(slippageBps);
  if (quoted <= 0n) fail("quote output must be positive");
  if (!Number.isInteger(bps) || bps < 1 || bps > 500) fail("slippage must be between 1 and 500 basis points");
  const minimum = quoted * BigInt(10000 - bps) / 10000n;
  if (minimum <= 0n) fail("minimum output rounds to zero");
  return minimum;
}

export function encodeApprove(spender, amount) {
  return "0x" + APPROVE_SELECTOR + addressWord(spender) + word(amount);
}

export function encodeExactInputSwap({ amountIn, amountOutMin, path, recipient, deadline }) {
  if (!Array.isArray(path) || path.length < 2 || path.length > 3) fail("unsupported PancakeSwap path");
  const normalizedPath = path.map((item, index) => address(item, "path token " + index));
  if (new Set(normalizedPath).size !== normalizedPath.length) fail("cyclic token path is not allowed");
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= BigInt(Math.floor(Date.now() / 1000))) fail("swap deadline must be in the future");
  const dynamicOffset = 160n;
  const array = word(normalizedPath.length) + normalizedPath.map(addressWord).join("");
  return "0x" + SWAP_SELECTOR +
    word(amountIn) +
    word(amountOutMin) +
    word(dynamicOffset) +
    addressWord(recipient) +
    word(deadlineValue) +
    array;
}

export function formatTokenAmount(baseUnits, decimals, maxFraction = 8) {
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 18) fail("unsupported token decimals");
  const value = BigInt(baseUnits);
  const base = 10n ** BigInt(d);
  const whole = value / base;
  const fraction = (value % base).toString().padStart(d, "0").slice(0, Math.min(d, maxFraction)).replace(/0+$/, "");
  return whole.toString() + (fraction ? "." + fraction : "");
}

export function assertCrossVenueLiquidityLinked(status) {
  if (!status || status.chainId !== 56 || status.crossVenueLiquidityLinked !== true) {
    fail("native Mainnet BTC reserve is not linked to BNB custody through a verified bridge");
  }
  const pairs = Array.isArray(status.pairs) ? status.pairs : [];
  if (!pairs.some(pair => pair.mappingVerified === true && pair.settlementVerified === true)) {
    fail("cross-chain asset mapping and bridge settlement are not verified");
  }
  return true;
}

export function encodeAddLiquidity({ tokenA, tokenB, amountADesired, amountBDesired, amountAMin, amountBMin, recipient, deadline }) {
  const a = address(tokenA, "tokenA");
  const b = address(tokenB, "tokenB");
  if (a === b) fail("liquidity tokens must be different");
  const desiredA = BigInt(amountADesired), desiredB = BigInt(amountBDesired);
  const minA = BigInt(amountAMin), minB = BigInt(amountBMin);
  if (desiredA <= 0n || desiredB <= 0n || minA < 0n || minB < 0n || minA > desiredA || minB > desiredB) fail("invalid liquidity amounts");
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= BigInt(Math.floor(Date.now() / 1000))) fail("liquidity deadline must be in the future");
  return "0xe8e33700" +
    addressWord(a) +
    addressWord(b) +
    word(desiredA) +
    word(desiredB) +
    word(minA) +
    word(minB) +
    addressWord(recipient) +
    word(deadlineValue);
}

export function encodeAddLiquidityETH({ token, amountTokenDesired, amountTokenMin, amountETHMin, recipient, deadline }) {
  const tokenAddress = address(token, "token");
  const desiredToken = BigInt(amountTokenDesired), minToken = BigInt(amountTokenMin);
  const minEth = BigInt(amountETHMin);
  if (desiredToken <= 0n || minToken < 0n || minEth < 0n || minToken > desiredToken) fail("invalid liquidity amounts");
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= BigInt(Math.floor(Date.now() / 1000))) fail("liquidity deadline must be in the future");
  return "0xf305d719" +
    addressWord(tokenAddress) +
    word(desiredToken) +
    word(minToken) +
    word(minEth) +
    addressWord(recipient) +
    word(deadlineValue);
}


/**
 * Encode a direct PancakeSwap V2 token-to-native-BNB swap.
 * The final path token must be the canonical WBNB contract; the router
 * unwraps WBNB and sends native BNB to the wallet recipient.
 */
export function encodeExactInputSwapToNative({ amountIn, amountOutMin, path, recipient, deadline, wbnb }) {
  if (!Array.isArray(path) || path.length !== 2) fail("native BNB output requires a direct two-token path");
  const normalizedPath = path.map((item, index) => address(item, "path token " + index));
  if (normalizedPath[1] !== address(wbnb, "WBNB contract")) fail("native BNB output route must end in WBNB");
  if (normalizedPath[0] === normalizedPath[1]) fail("cyclic token path is not allowed");
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= BigInt(Math.floor(Date.now() / 1000))) fail("swap deadline must be in the future");
  const array = word(normalizedPath.length) + normalizedPath.map(addressWord).join("");
  return "0x791ac947" +
    word(amountIn) +
    word(amountOutMin) +
    word(160n) +
    addressWord(recipient) +
    word(deadlineValue) +
    array;
}

/**
 * Permit execution only against the exact directly verified BTC/BTCB pair.
 * This checks BNB-side pool facts only; it never asserts native-chain backing.
 */
export function assertPancakeV2PairTradable({ route, liquidity, tokenIn, tokenOut, btcToken, btcbToken }) {
  if (!route || !Array.isArray(route.tokenPath) || route.tokenPath.length !== 2) {
    fail("only a directly verified PancakeSwap V2 pair is enabled");
  }
  if (!liquidity || liquidity.chainId !== 56 || !Array.isArray(liquidity.assets) ||
      !Number.isSafeInteger(Number(liquidity.blockNumber))) {
    fail("BNB Mainnet liquidity snapshot is unavailable");
  }
  const btc = address(btcToken, "BTC token");
  const btcb = address(btcbToken, "BTCB token");
  const input = address(tokenIn, "input token");
  const output = address(tokenOut, "output token");
  if (!((input === btc && output === btcb) || (input === btcb && output === btc))) {
    fail("execution supports the exact BTC/BTCB pair only");
  }
  const path = route.tokenPath.map((item, index) => address(item, "route token " + index));
  if (path[0] !== input || path[1] !== output) fail("quoted route does not match selected token pair");
  const asset = liquidity.assets.find(item => address(item.address, "snapshot asset") === input);
  // The production verifier emits a flat pairs array, not nested assets[].pairs.
  const quote = liquidity.pairs?.find(item =>
    item.asset === (input === btc ? "BTC" : "BTCB") &&
    address(item.quoteToken, "quote token") === output
  );
  if (!asset || asset.contractCodePresent !== true || !quote ||
      !/^0x[0-9a-f]{40}$/i.test(quote.pair || "") ||
      quote.pairContractVerified !== true || quote.liquidityVerified !== true ||
      quote.reservesPositive !== true || quote.balancesCoverReserves !== true ||
      Number(quote.blockNumber) !== Number(liquidity.blockNumber) ||
      BigInt(quote.reserveAssetRaw || "0") <= 0n || BigInt(quote.reserveQuoteRaw || "0") <= 0n) {
    fail("the exact BTC/BTCB pair has no verified two-sided PancakeSwap liquidity");
  }
  return quote;
}


export function encodeRemoveLiquidityETH({ token, liquidity, amountTokenMin, amountETHMin, recipient, deadline }) {
  const tokenAddress = address(token, "token");
  const liquidityAmount = BigInt(liquidity);
  const minToken = BigInt(amountTokenMin), minEth = BigInt(amountETHMin);
  if (liquidityAmount <= 0n || minToken < 0n || minEth < 0n) fail("invalid removal amounts");
  const deadlineValue = BigInt(deadline);
  if (deadlineValue <= BigInt(Math.floor(Date.now() / 1000))) fail("liquidity deadline must be in the future");
  return "0x02751cec" +
    addressWord(tokenAddress) +
    word(liquidityAmount) +
    word(minToken) +
    word(minEth) +
    addressWord(recipient) +
    word(deadlineValue);
}
