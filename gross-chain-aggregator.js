const CHAIN_ID = "0x38";
const BTC_TOKEN = "0x5542ba9116f2888615be7be1f082d712896ef047";
const BTCB_TOKEN = "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c";
const V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const V2_FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const GET_PAIR = "0xe6a43905";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const QUOTE_TOKENS = Object.freeze([
  { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" },
  { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" }
]);
const GET_AMOUNTS_OUT = "0xd06ca61f";

function fail(message, status = 503) {
  throw Object.assign(new Error(message), { status });
}
function word(hex, index = 0) {
  const value = hex.slice(2 + index * 64, 2 + (index + 1) * 64);
  if (!/^[0-9a-f]{64}$/i.test(value)) fail("Malformed PancakeSwap quote response");
  return BigInt("0x" + value);
}
function encodePath(path) {
  // getAmountsOut(uint256,address[]) has two head words: amountIn and path offset.
  const offset = (64n).toString(16).padStart(64, "0");
  const length = BigInt(path.length).toString(16).padStart(64, "0");
  return offset + length + path.map(address => {
    if (!/^0x[0-9a-f]{40}$/i.test(address)) fail("Invalid route token address", 400);
    return address.slice(2).toLowerCase().padStart(64, "0");
  }).join("");
}
function decodeAmounts(hex, expectedLength) {
  if (typeof hex !== "string" || !/^0x[0-9a-f]+$/i.test(hex)) fail("Invalid PancakeSwap quote response");
  const offset = Number(word(hex));
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % 32 !== 0) fail("Invalid quote array offset");
  const start = 2 + offset * 2;
  const lengthHex = "0x" + hex.slice(start, start + 64);
  if (!/^0x[0-9a-f]{64}$/i.test(lengthHex) || Number(BigInt(lengthHex)) !== expectedLength) fail("Unexpected quote path length");
  const amounts = [];
  for (let i = 0; i < expectedLength; i++) amounts.push(word("0x" + hex.slice(start + 64 + i * 64, start + 128 + i * 64)).toString());
  return amounts;
}
function quantity(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) fail("Invalid BNB RPC quantity");
  return BigInt(value);
}

export async function getGrossChainPancakeQuotes({
  amountInBaseUnits,
  tokenInSymbol,
  tokenOutSymbol,
  rpcUrl = Bun.env.BNB_MAINNET_RPC_URL,
  fetchImpl = fetch
} = {}) {
  if (typeof amountInBaseUnits !== "string" || !/^[1-9][0-9]*$/.test(amountInBaseUnits)) {
    fail("amountInBaseUnits must be a positive integer string", 400);
  }
  if (!rpcUrl || !/^https:\/\//i.test(rpcUrl)) fail("BNB Mainnet HTTPS RPC is not configured");
  let id = 0;
  const rpc = async (method, params) => {
    const requestId = ++id;
    const response = await fetchImpl(rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) fail("BNB RPC HTTP " + response.status);
    const payload = await response.json();
    if (payload?.id !== requestId || !Object.hasOwn(payload || {}, "result")) {
      fail("Invalid BNB RPC " + method + " response (missing or mismatched JSON-RPC id/result)");
    }
    if (payload.error) {
      const detail = typeof payload.error.message === "string" ? payload.error.message : JSON.stringify(payload.error);
      fail("BNB RPC " + method + " error: " + detail);
    }
    return payload.result;
  };
  const [chainId, blockHex] = await Promise.all([
    rpc("eth_chainId", []), rpc("eth_blockNumber", [])
  ]);
  if (String(chainId).toLowerCase() !== CHAIN_ID) fail("Aggregator accepts BNB Mainnet only (chain ID 56)");
  const [routerCode, tokenCode, btcbCode] = await Promise.all([
    rpc("eth_getCode", [V2_ROUTER, blockHex]),
    rpc("eth_getCode", [BTC_TOKEN, blockHex]),
    rpc("eth_getCode", [BTCB_TOKEN, blockHex])
  ]);
  if (!routerCode || routerCode === "0x") fail("PancakeSwap V2 Router is not deployed at the configured address");
  if (!tokenCode || tokenCode === "0x") fail("Configured BTC BEP-20 token has no contract code on BNB Mainnet");
  if (!btcbCode || btcbCode === "0x") fail("Configured BTCB token has no contract code on BNB Mainnet");
  const blockNumber = quantity(blockHex).toString();
  const block = await rpc("eth_getBlockByNumber", [blockHex, false]);
  if (!block || String(block.number).toLowerCase() !== String(blockHex).toLowerCase() ||
      !/^0x[0-9a-f]{64}$/i.test(block.hash || "")) fail("could not pin the canonical BNB quote block");
  const blockHash = block.hash;
  const wbnb = QUOTE_TOKENS[0];
  const usdt = QUOTE_TOKENS[1];
  const assets = {
    BTC: { symbol: "BTC", address: BTC_TOKEN },
    BTCB: { symbol: "BTCB", address: BTCB_TOKEN },
    WBNB: wbnb,
    USDT: usdt
  };
  let paths;
  if (tokenInSymbol === undefined && tokenOutSymbol === undefined) {
    paths = [
      { symbols: ["BTC", "WBNB"], addresses: [BTC_TOKEN, wbnb.address] },
      { symbols: ["BTC", "USDT"], addresses: [BTC_TOKEN, usdt.address] },
      { symbols: ["BTC", "WBNB", "USDT"], addresses: [BTC_TOKEN, wbnb.address, usdt.address] },
      { symbols: ["BTCB", "WBNB"], addresses: [BTCB_TOKEN, wbnb.address] },
      { symbols: ["BTCB", "USDT"], addresses: [BTCB_TOKEN, usdt.address] },
      { symbols: ["BTCB", "WBNB", "USDT"], addresses: [BTCB_TOKEN, wbnb.address, usdt.address] }
    ];
  } else {
    const input = assets[tokenInSymbol];
    const output = assets[tokenOutSymbol];
    const bridgeAssets = ["BTC", "BTCB"];
    const quoteAssets = ["WBNB", "USDT"];
    const supportedPair = (bridgeAssets.includes(tokenInSymbol) && (bridgeAssets.includes(tokenOutSymbol) || quoteAssets.includes(tokenOutSymbol))) ||
      (quoteAssets.includes(tokenInSymbol) && bridgeAssets.includes(tokenOutSymbol));
    if (!input || !output || tokenInSymbol === tokenOutSymbol || !supportedPair) {
      fail("supported routes are BTC/BTCB, BTC-or-BTCB/WBNB and BTC-or-BTCB/USDT", 400);
    }
    paths = [{ symbols: [tokenInSymbol, tokenOutSymbol], addresses: [input.address, output.address] }];
    if (quoteAssets.includes(tokenOutSymbol) && tokenOutSymbol === "USDT" && bridgeAssets.includes(tokenInSymbol)) {
      paths.push({ symbols: [tokenInSymbol, "WBNB", "USDT"], addresses: [input.address, wbnb.address, usdt.address] });
    }
    if (tokenInSymbol === "USDT" && bridgeAssets.includes(tokenOutSymbol)) {
      paths.push({ symbols: ["USDT", "WBNB", tokenOutSymbol], addresses: [usdt.address, wbnb.address, output.address] });
    }
  }
  const quotes = [];
  const failedRoutes = [];
  for (const route of paths) {
    try {
      // Verify the direct BTC/BTCB V2 pair exists before asking the Router for a quote.
      // Router reverts for a missing/empty pair; the Factory read gives the UI a precise reason.
      if (route.symbols.length === 2 &&
          ((route.symbols[0] === "BTC" && route.symbols[1] === "BTCB") ||
           (route.symbols[0] === "BTCB" && route.symbols[1] === "BTC"))) {
        const factoryData = GET_PAIR +
          route.addresses[0].slice(2).toLowerCase().padStart(64, "0") +
          route.addresses[1].slice(2).toLowerCase().padStart(64, "0");
        const pairResult = await rpc("eth_call", [{ to: V2_FACTORY, data: factoryData }, blockHex]);
        if (typeof pairResult !== "string" || !/^0x[0-9a-f]{64}$/i.test(pairResult)) {
          fail("PancakeSwap Factory returned a malformed BTC/BTCB pair address");
        }
        const pairAddress = "0x" + pairResult.slice(-40);
        if (pairAddress.toLowerCase() === ZERO_ADDRESS) {
          failedRoutes.push({ path: route.symbols, reason: "PancakeSwap V2 BTC/BTCB pair does not exist on BNB Mainnet" });
          continue;
        }
      }
      const calldata = GET_AMOUNTS_OUT + BigInt(amountInBaseUnits).toString(16).padStart(64, "0") + encodePath(route.addresses);
      const result = await rpc("eth_call", [{ to: V2_ROUTER, data: calldata }, blockHex]);
      const amounts = decodeAmounts(result, route.addresses.length);
      quotes.push({
        provider: "PancakeSwap V2",
        network: "bnb-smart-chain-mainnet",
        chainId: 56,
        path: route.symbols,
        tokenPath: route.addresses,
        amountInBaseUnits: amounts[0],
        amountOutBaseUnits: amounts.at(-1),
        amountsBaseUnits: amounts,
        blockNumber
      });
    } catch (error) {
      failedRoutes.push({ path: route.symbols, reason: error?.message || "Route quote failed" });
    }
  }
  quotes.sort((a, b) => {
    const x = BigInt(a.amountOutBaseUnits), y = BigInt(b.amountOutBaseUnits);
    return x === y ? 0 : x > y ? -1 : 1;
  });
  return {
    aggregator: "Gross Chain Aggregator",
    network: "bnb-smart-chain-mainnet",
    chainId: 56,
    source: "PancakeSwap V2 Router getAmountsOut",
    blockNumber,
    blockHash,
    bestRoute: quotes[0] || null,
    routes: quotes,
    failedRoutes,
    crossChainRoutesEnabled: false,
    executionEnabled: false,
    tradingEnabled: false,
    note: "Read-only quote discovery. Cross-chain execution requires a separately deployed and verified BTC bridge, token mapping, custody proof and settlement adapter. No approval, signature or transaction is performed."
  };
}
