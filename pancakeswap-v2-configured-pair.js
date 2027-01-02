const CHAIN_ID = "0x38";
const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
export const CONFIGURED_PANCAKESWAP_V2_PAIR = "0xf0245493f058725c44e05515ce85d89467572093";
const SELECTOR = Object.freeze({
  factory: "0xc45a0155", token0: "0x0dfe1681", token1: "0xd21220a7",
  reserves: "0x0902f1ac", balanceOf: "0x70a08231", decimals: "0x313ce567"
});
const OFFICIAL_BTC = "0x5542ba9116f2888615be7be1f082d712896ef047";
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
function fail(message, status = 503) { throw Object.assign(new Error(message), { status }); }
function decodeWord(hex, index = 0) {
  const part = hex.slice(2 + index * 64, 2 + (index + 1) * 64);
  if (!/^[0-9a-f]{64}$/i.test(part)) fail("Malformed Pair ABI response");
  return BigInt("0x" + part);
}
function decodeAddress(hex) {
  return "0x" + decodeWord(hex).toString(16).padStart(40, "0").slice(-40);
}
function addressArg(address) {
  if (!/^0x[0-9a-f]{40}$/i.test(address)) fail("Invalid address", 400);
  return address.slice(2).toLowerCase().padStart(64, "0");
}
async function makeRpc(url, fetchImpl) {
  if (!url || !/^https:\/\//i.test(url)) fail("BNB_MAINNET_RPC_URL must be configured with HTTPS");
  let id = 0;
  return async (method, params) => {
    const requestId = ++id;
    const response = await fetchImpl(url, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) fail("BNB RPC HTTP " + response.status);
    const payload = await response.json();
    if (payload?.id !== requestId || payload?.error || !Object.hasOwn(payload || {}, "result")) {
      fail(payload?.error?.message || "Invalid BNB RPC response");
    }
    return payload.result;
  };
}
export async function readConfiguredPancakeV2Pair({
  pairAddress = CONFIGURED_PANCAKESWAP_V2_PAIR,
  rpcUrl = Bun.env.BNB_MAINNET_RPC_URL,
  fetchImpl = fetch
} = {}) {
  if (!/^0x[0-9a-f]{40}$/i.test(pairAddress)) fail("Invalid configured Pair address", 400);
  const pair = pairAddress.toLowerCase();
  const rpc = await makeRpc(rpcUrl, fetchImpl);
  const [chainId, blockHex] = await Promise.all([rpc("eth_chainId", []), rpc("eth_blockNumber", [])]);
  if (String(chainId).toLowerCase() !== CHAIN_ID) fail("RPC is not connected to BNB Mainnet chain ID 56");
  const block = BigInt(blockHex);
  const [factoryCode, pairCode] = await Promise.all([
    rpc("eth_getCode", [FACTORY, blockHex]), rpc("eth_getCode", [pair, blockHex])
  ]);
  if (!factoryCode || factoryCode === "0x") fail("PancakeSwap V2 Factory contract code is missing");
  if (!pairCode || pairCode === "0x") {
    return { network: "bnb-mainnet", chainId: 56, blockNumber: block.toString(), pair,
      pairExists: false, pairContractVerified: false, liquidityVerified: false, tradingEnabled: false,
      reason: "Configured Pair has no contract code at the pinned block" };
  }
  const [factoryData, token0Data, token1Data, reservesData] = await Promise.all([
    rpc("eth_call", [{ to: pair, data: SELECTOR.factory }, blockHex]),
    rpc("eth_call", [{ to: pair, data: SELECTOR.token0 }, blockHex]),
    rpc("eth_call", [{ to: pair, data: SELECTOR.token1 }, blockHex]),
    rpc("eth_call", [{ to: pair, data: SELECTOR.reserves }, blockHex])
  ]);
  const factory = decodeAddress(factoryData);
  const token0 = decodeAddress(token0Data);
  const token1 = decodeAddress(token1Data);
  const expectedTokens = new Set([OFFICIAL_BTC, WBNB]);
  if (factory !== FACTORY || token0 === token1 || !expectedTokens.has(token0) || !expectedTokens.has(token1)) {
    return { network: "bnb-mainnet", chainId: 56, blockNumber: block.toString(), pair,
      pairExists: true, pairContractVerified: false, factory, token0, token1,
      liquidityVerified: false, tradingEnabled: false,
      reason: "Pair factory or token identities do not match the configured BTC/WBNB assets" };
  }
  const [factoryPairData, code0, code1, decimals0Data, decimals1Data] = await Promise.all([
    rpc("eth_call", [{ to: FACTORY, data: "0xe6a43905" + addressArg(token0) + addressArg(token1) }, blockHex]),
    rpc("eth_getCode", [token0, blockHex]), rpc("eth_getCode", [token1, blockHex]),
    rpc("eth_call", [{ to: token0, data: SELECTOR.decimals }, blockHex]),
    rpc("eth_call", [{ to: token1, data: SELECTOR.decimals }, blockHex])
  ]);
  const factoryPair = decodeAddress(factoryPairData);
  if (factoryPair !== pair || !code0 || code0 === "0x" || !code1 || code1 === "0x") {
    return { network: "bnb-mainnet", chainId: 56, blockNumber: block.toString(), pair,
      pairExists: true, pairContractVerified: false, factory, factoryPair, token0, token1,
      liquidityVerified: false, tradingEnabled: false,
      reason: "Factory registry or token contract code does not verify this Pair" };
  }
  const [balance0Data, balance1Data] = await Promise.all([
    rpc("eth_call", [{ to: token0, data: SELECTOR.balanceOf + addressArg(pair) }, blockHex]),
    rpc("eth_call", [{ to: token1, data: SELECTOR.balanceOf + addressArg(pair) }, blockHex])
  ]);
  const reserve0 = decodeWord(reservesData, 0);
  const reserve1 = decodeWord(reservesData, 1);
  const balance0 = decodeWord(balance0Data);
  const balance1 = decodeWord(balance1Data);
  const decimals0 = Number(decodeWord(decimals0Data));
  const decimals1 = Number(decodeWord(decimals1Data));
  const reservesPositive = reserve0 > 0n && reserve1 > 0n;
  // Token balances may exceed stored reserves (e.g. direct donations). That
  // does not invalidate the pool; a deficit below either recorded reserve does.
  const balancesCoverReserves = balance0 >= reserve0 && balance1 >= reserve1;
  const liquidityVerified = reservesPositive && balancesCoverReserves;
  return {
    network: "bnb-mainnet", chainId: 56, dex: "PancakeSwap V2", factory, pair,
    pairExists: true, pairContractVerified: true, token0, token1, decimals0, decimals1,
    reserve0Raw: reserve0.toString(), reserve1Raw: reserve1.toString(),
    pairBalance0Raw: balance0.toString(), pairBalance1Raw: balance1.toString(),
    reservesPositive, balancesCoverReserves, liquidityVerified,
    tradingEnabled: false, blockNumber: block.toString(),
    reason: liquidityVerified ? "On-chain reserves are positive and actual token balances cover them; execution remains separately gated"
      : "Pair exists but reserves are empty or actual token balances are below recorded reserves"
  };
}
