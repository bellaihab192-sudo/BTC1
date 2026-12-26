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

/**
 * PancakeSwap V2 unwraps the WBNB output and transfers native BNB to recipient.
 * The route must still end at the canonical WBNB contract.
 */
export function encodeExactInputSwapToNative({ amountIn, amountOutMin, path, recipient, deadline, wbnb }) {
  if (!Array.isArray(path) || path.length !== 2) fail("native BNB withdrawal requires a directly verified two-token path");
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

export function formatTokenAmount(baseUnits, decimals, maxFraction = 8) {
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 18) fail("unsupported token decimals");
  const value = BigInt(baseUnits);
  const base = 10n ** BigInt(d);
  const whole = value / base;
  const fraction = (value % base).toString().padStart(d, "0").slice(0, Math.min(d, maxFraction)).replace(/0+$/, "");
  return whole.toString() + (fraction ? "." + fraction : "");
}

/**
 * A BNB-only PancakeSwap trade must be backed by the exact BNB pair.
 * Native Bitcoin Mainnet reserve linkage is deliberately not a prerequisite
 * for trading assets that already exist and are funded on BNB Mainnet.
 */
export function assertPancakeV2PairTradable({ route, liquidity, tokenIn, tokenOut, btcToken, btcbToken }) {
  if (!route || !Array.isArray(route.tokenPath) || route.tokenPath.length !== 2) {
    fail("only a directly verified PancakeSwap V2 pair is enabled");
  }
  if (!liquidity || liquidity.chainId !== 56 || !Array.isArray(liquidity.pairs)) {
    fail("BNB Mainnet liquidity snapshot is unavailable");
  }
  const bridgeAssets = [address(btcToken, "BTC token"), address(btcbToken, "BTCB token")];
  const input = address(tokenIn, "input token");
  const output = address(tokenOut, "output token");
  const path = route.tokenPath.map((item, index) => address(item, "route token " + index));
  if (path[0] !== input || path[1] !== output) fail("quoted route does not match selected token pair");
  if (!bridgeAssets.includes(input) && !bridgeAssets.includes(output)) {
    fail("this execution panel supports directly verified BTC or BTCB pairs only");
  }
  const pair = liquidity.pairs.find(item =>
    String(item.token || "").toLowerCase() === input &&
    String(item.quoteToken || "").toLowerCase() === output ||
    String(item.token || "").toLowerCase() === output &&
    String(item.quoteToken || "").toLowerCase() === input
  );
  if (!pair || pair.pairContractVerified !== true || pair.liquidityVerified !== true ||
      pair.tradingEligible !== true || pair.reservesPositive !== true ||
      pair.balancesCoverReserves !== true) {
    fail("the exact BTC/BTCB pair has no verified two-sided PancakeSwap liquidity");
  }
  return pair;
}
