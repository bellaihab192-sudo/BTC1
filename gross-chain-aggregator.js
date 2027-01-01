const CHAIN_ID = "0x38";
const BTC_TOKEN = "0x5542ba9116f2888615be7be1f082d712896ef047";
const BTCB_TOKEN = "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c";
const V2_ROUTER = "0x10ED43C718714eb63d5aA57B78B54704E256024E";
const V2_FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const CONFIGURED_BTC_WBNB_PAIR = "0xf0245493f058725c44e05515ce85d89467572093";
const GET_PAIR = "0xe6a43905";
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

async function verifyRoutePairs(addresses, rpc, blockHex) {
  const proofs = [];
  for (let i = 0; i < addresses.length - 1; i++) {
    const tokenA = addresses[i].toLowerCase();
    const tokenB = addresses[i + 1].toLowerCase();
    const pairData = await rpc("eth_call", [{
      to: V2_FACTORY,
      data: GET_PAIR + tokenA.slice(2).padStart(64, "0") + tokenB.slice(2).padStart(64, "0")
    }, blockHex]);
    const pair = "0x" + word(pairData).toString(16).padStart(40, "0").slice(-40);
    if (pair.toLowerCase() === "0x0000000000000000000000000000000000000000") {
      throw new Error("No PancakeSwap V2 pair exists for " + tokenA + " / " + tokenB);
    }
    const [code, factoryData, token0Data, token1Data, reservesData, balanceAData, balanceBData] = await Promise.all([
      rpc("eth_getCode", [pair, blockHex]),
      rpc("eth_call", [{ to: pair, data: "0xc45a0155" }, blockHex]),
      rpc("eth_call", [{ to: pair, data: "0x0dfe1681" }, blockHex]),
      rpc("eth_call", [{ to: pair, data: "0xd21220a7" }, blockHex]),
      rpc("eth_call", [{ to: pair, data: "0x0902f1ac" }, blockHex]),
      rpc("eth_call", [{ to: tokenA, data: "0x70a08231" + pair.slice(2).toLowerCase().padStart(64, "0") }, blockHex]),
      rpc("eth_call", [{ to: tokenB, data: "0x70a08231" + pair.slice(2).toLowerCase().padStart(64, "0") }, blockHex])
    ]);
    const token0 = "0x" + word(token0Data).toString(16).padStart(40, "0").slice(-40);
    const token1 = "0x" + word(token1Data).toString(16).padStart(40, "0").slice(-40);
    const pairFactory = "0x" + word(factoryData).toString(16).padStart(40, "0").slice(-40);
    if (!code || code === "0x" || pairFactory.toLowerCase() !== V2_FACTORY.toLowerCase() || !(
      (token0.toLowerCase() === tokenA && token1.toLowerCase() === tokenB) ||
      (token0.toLowerCase() === tokenB && token1.toLowerCase() === tokenA)
    )) throw new Error("PancakeSwap pair contract or token ordering failed verification");
    const aIs0 = token0.toLowerCase() === tokenA;
    const reserveA = word(reservesData, aIs0 ? 0 : 1);
    const reserveB = word(reservesData, aIs0 ? 1 : 0);
    const balanceA = word(balanceAData);
    const balanceB = word(balanceBData);
    if (reserveA <= 0n || reserveB <= 0n || balanceA < reserveA || balanceB < reserveB) {
      throw new Error("PancakeSwap pair has empty or inconsistent on-chain liquidity");
    }
    proofs.push({
      pair, tokenA, tokenB, token0, token1,
      reserveARaw: reserveA.toString(), reserveBRaw: reserveB.toString(),
      balanceARaw: balanceA.toString(), balanceBRaw: balanceB.toString(),
      liquidityVerified: true
    });
  }
  return { pairsVerified: proofs.length === addresses.length - 1, pairProofs: proofs };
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
    if (payload?.id !== requestId || payload?.error || !Object.hasOwn(payload || {}, "result")) fail("Invalid BNB RPC " + method + " response");
    return payload.result;
  };
  const [chainId, blockHex] = await Promise.all([
    rpc("eth_chainId", []), rpc("eth_blockNumber", [])
  ]);
  if (String(chainId).toLowerCase() !== CHAIN_ID) fail("Aggregator accepts BNB Mainnet only (chain ID 56)");
  const [routerCode, factoryCode, tokenCode, btcbCode] = await Promise.all([
    rpc("eth_getCode", [V2_ROUTER, blockHex]),
    rpc("eth_getCode", [V2_FACTORY, blockHex]),
    rpc("eth_getCode", [BTC_TOKEN, blockHex]),
    rpc("eth_getCode", [BTCB_TOKEN, blockHex])
  ]);
  if (!routerCode || routerCode === "0x") fail("PancakeSwap V2 Router is not deployed at the configured address");
  if (!factoryCode || factoryCode === "0x") fail("PancakeSwap V2 Factory is not deployed at the configured address");
  if (!tokenCode || tokenCode === "0x") fail("Configured BTC BEP-20 token has no contract code on BNB Mainnet");
  if (!btcbCode || btcbCode === "0x") fail("Configured BTCB token has no contract code on BNB Mainnet");
  const pinnedBlock = await rpc("eth_getBlockByNumber", [blockHex, false]);
  if (!pinnedBlock || String(pinnedBlock.number).toLowerCase() !== blockHex.toLowerCase() || !/^0x[0-9a-f]{64}$/i.test(pinnedBlock.hash || "")) fail("Could not pin canonical BNB quote block");
  const blockHash = pinnedBlock.hash;
  const blockNumber = quantity(blockHex).toString();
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
      let pairAddress = null;
      if (route.symbols.length === 2 &&
          new Set(route.symbols).size === 2 &&
          route.symbols.includes("BTC") && route.symbols.includes("WBNB")) {
        const pairData = await rpc("eth_call", [{
          to: V2_FACTORY,
          data: GET_PAIR + route.addresses[0].slice(2).toLowerCase().padStart(64, "0") +
            route.addresses[1].slice(2).toLowerCase().padStart(64, "0")
        }, blockHex]);
        pairAddress = "0x" + word(pairData).toString(16).padStart(40, "0").slice(-40);
        if (pairAddress.toLowerCase() !== CONFIGURED_BTC_WBNB_PAIR) {
          throw new Error("Factory BTC/WBNB Pair does not match the configured Pair address");
        }
      }
      const pairProof = await verifyRoutePairs(route.addresses, rpc, blockHex);
      const calldata = GET_AMOUNTS_OUT + BigInt(amountInBaseUnits).toString(16).padStart(64, "0") + encodePath(route.addresses);
      const result = await rpc("eth_call", [{ to: V2_ROUTER, data: calldata }, blockHex]);
      const amounts = decodeAmounts(result, route.addresses.length);
      quotes.push({
        provider: "PancakeSwap V2",
        pairAddress,
        network: "bnb-smart-chain-mainnet",
        chainId: 56,
        path: route.symbols,
        tokenPath: route.addresses,
        amountInBaseUnits: amounts[0],
        amountOutBaseUnits: amounts.at(-1),
        amountsBaseUnits: amounts,
        pairsVerified: pairProof.pairsVerified,
        pairProofs: pairProof.pairProofs,
        blockNumber,
        blockHash
      });
    } catch (error) {
      failedRoutes.push({ path: route.symbols, reason: error?.message || "Route quote failed" });
    }
  }
  quotes.sort((a, b) => {
    const x = BigInt(a.amountOutBaseUnits), y = BigInt(b.amountOutBaseUnits);
    return x === y ? 0 : x > y ? -1 : 1;
  });
  // Detect a same-height reorg while the pinned-number reads were in flight.
  const finalPinnedBlock = await rpc("eth_getBlockByNumber", [blockHex, false]);
  if (!finalPinnedBlock || String(finalPinnedBlock.number).toLowerCase() !== blockHex.toLowerCase() ||
      String(finalPinnedBlock.hash || "").toLowerCase() !== blockHash.toLowerCase()) {
    fail("Canonical BNB quote block changed during quote discovery; retry the quote");
  }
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
