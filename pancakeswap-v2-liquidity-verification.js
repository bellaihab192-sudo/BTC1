const CHAIN_ID = "0x38";
const FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73";
const ASSETS = Object.freeze([
  { symbol: "BTC", address: "0x5542ba9116f2888615be7be1f082d712896ef047", role: "official-btc" },
  { symbol: "BTCB", address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", role: "external-btcb" },
  { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", role: "route-intermediate" }
]);
const QUOTE_ASSETS = Object.freeze([
  { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" },
  { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" }
]);
const SELECTOR = Object.freeze({
  getPair: "0xe6a43905", factory: "0xc45a0155", token0: "0x0dfe1681", token1: "0xd21220a7",
  getReserves: "0x0902f1ac", balanceOf: "0x70a08231", decimals: "0x313ce567"
});
const ZERO = "0x0000000000000000000000000000000000000000";

function word(value, index = 0) {
  const part = value.slice(2 + index * 64, 2 + (index + 1) * 64);
  if (!/^[0-9a-f]{64}$/i.test(part)) throw new Error("Invalid ABI response");
  return BigInt("0x" + part);
}
function addressWord(value) {
  return "0x" + word(value).toString(16).padStart(40, "0").slice(-40);
}
function addressArg(address) {
  if (!/^0x[0-9a-f]{40}$/i.test(address)) throw new Error("Invalid address");
  return address.slice(2).toLowerCase().padStart(64, "0");
}
async function makeRpc(url, fetchImpl = fetch) {
  if (!url || !/^https:\/\//i.test(url)) throw new Error("BNB_MAINNET_RPC_URL must be configured with HTTPS");
  let id = 0;
  return async (method, params = []) => {
    const response = await fetchImpl(url, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("BNB RPC HTTP " + response.status);
    const body = await response.json();
    if (body.error || !Object.hasOwn(body || {}, "result")) throw new Error(body.error?.message || "Invalid BNB RPC response");
    return body.result;
  };
}

export async function readPancakeV2LiquidityStatus({ rpcUrl = Bun.env.BNB_MAINNET_RPC_URL, blockNumber: requestedBlockNumber, fetchImpl = fetch } = {}) {
  const rpc = await makeRpc(rpcUrl, fetchImpl);
  const [chainId, latestBlockHex] = await Promise.all([rpc("eth_chainId"), rpc("eth_blockNumber")]);
  if (String(chainId).toLowerCase() !== CHAIN_ID) {
    throw Object.assign(new Error("RPC is not connected to BNB Mainnet (chainId 56)"), { status: 503 });
  }
  if (typeof latestBlockHex !== "string" || !/^0x[0-9a-f]+$/i.test(latestBlockHex)) throw new Error("Invalid BNB block number");
  const latestHeight = BigInt(latestBlockHex);
  let targetHeight;
  try { targetHeight = requestedBlockNumber === undefined || requestedBlockNumber === null || requestedBlockNumber === "" ? latestHeight : BigInt(requestedBlockNumber); }
  catch { throw Object.assign(new Error("Invalid requested BNB block number"), { status: 400 }); }
  if (targetHeight < 0n || targetHeight > latestHeight) throw Object.assign(new Error("Requested BNB block is outside the canonical RPC head"), { status: 400 });
  const blockHex = "0x" + targetHeight.toString(16);
  const pinnedBlock = await rpc("eth_getBlockByNumber", [blockHex, false]);
  if (!pinnedBlock || String(pinnedBlock.number).toLowerCase() !== blockHex.toLowerCase() || !/^0x[0-9a-f]{64}$/i.test(pinnedBlock.hash || "")) {
    throw Object.assign(new Error("Requested BNB block is unavailable or has no canonical hash"), { status: 503 });
  }
  const blockHash = pinnedBlock.hash;
  const blockNumber = Number(targetHeight);
  if (!Number.isSafeInteger(blockNumber)) throw new Error("BNB block number exceeds safe integer range");

  // Pin every read to one block so pair metadata, reserves and balances are comparable.
  const [factoryCode, ...assetCodes] = await Promise.all([
    rpc("eth_getCode", [FACTORY, blockHex]),
    ...ASSETS.map(asset => rpc("eth_getCode", [asset.address, blockHex]))
  ]);
  if (!factoryCode || factoryCode === "0x") {
    throw Object.assign(new Error("PancakeSwap V2 factory has no contract code at the pinned block"), { status: 503 });
  }
  const assetStatuses = ASSETS.map((asset, index) => ({
    ...asset, contractCodePresent: typeof assetCodes[index] === "string" && assetCodes[index] !== "0x",
    pairs: []
  }));

  for (const asset of assetStatuses) {
    const quoteAssets = asset.symbol === "BTC"
      ? [...QUOTE_ASSETS, ASSETS.find(item => item.symbol === "BTCB")]
      : asset.symbol === "BTCB"
        ? [...QUOTE_ASSETS]
        : [{ symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" }];
    if (!asset.contractCodePresent) {
      for (const quote of quoteAssets) asset.pairs.push({
        quoteAsset: quote.symbol, quoteToken: quote.address, pair: null,
        pairExists: false, pairContractVerified: false, liquidityVerified: false,
        error: "asset contract has no code at pinned block"
      });
      continue;
    }
    const assetDecimalsData = await rpc("eth_call", [{ to: asset.address, data: SELECTOR.decimals }, blockHex]);
    const assetDecimals = Number(word(assetDecimalsData));
    if (!Number.isInteger(assetDecimals) || assetDecimals < 0 || assetDecimals > 36) {
      throw new Error("Invalid " + asset.symbol + " decimals response");
    }
    for (const quote of quoteAssets) {
      const pairData = await rpc("eth_call", [{
        to: FACTORY, data: SELECTOR.getPair + addressArg(asset.address) + addressArg(quote.address)
      }, blockHex]);
      const pair = addressWord(pairData);
      if (pair.toLowerCase() === ZERO) {
        asset.pairs.push({ quoteAsset: quote.symbol, quoteToken: quote.address, pair: null,
          pairExists: false, pairContractVerified: false, liquidityVerified: false });
        continue;
      }
      const [pairCode, quoteCode, pairFactoryData, token0Data, token1Data, reservesData, quoteDecimalsData] = await Promise.all([
        rpc("eth_getCode", [pair, blockHex]),
        rpc("eth_getCode", [quote.address, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.factory }, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.token0 }, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.token1 }, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.getReserves }, blockHex]),
        rpc("eth_call", [{ to: quote.address, data: SELECTOR.decimals }, blockHex])
      ]);
      const pairFactory = addressWord(pairFactoryData).toLowerCase();
      const token0 = addressWord(token0Data).toLowerCase();
      const token1 = addressWord(token1Data).toLowerCase();
      const assetIs0 = token0 === asset.address.toLowerCase();
      const assetIs1 = token1 === asset.address.toLowerCase();
      const quoteMatches = assetIs0 ? token1 === quote.address.toLowerCase()
        : assetIs1 && token0 === quote.address.toLowerCase();
      if (!pairCode || pairCode === "0x" || !quoteCode || quoteCode === "0x" ||
          pairFactory !== FACTORY.toLowerCase() || (!assetIs0 && !assetIs1) || !quoteMatches) {
        asset.pairs.push({ quoteAsset: quote.symbol, quoteToken: quote.address, pair,
          pairExists: true, pairContractVerified: false, liquidityVerified: false,
          pairFactory, token0, token1, error: "pair or quote-token contract is absent, pair factory identity or token ordering does not match" });
        continue;
      }
      const reserveAsset = word(reservesData, assetIs0 ? 0 : 1);
      const reserveQuote = word(reservesData, assetIs0 ? 1 : 0);
      const [assetBalanceData, quoteBalanceData] = await Promise.all([
        rpc("eth_call", [{ to: asset.address, data: SELECTOR.balanceOf + addressArg(pair) }, blockHex]),
        rpc("eth_call", [{ to: quote.address, data: SELECTOR.balanceOf + addressArg(pair) }, blockHex])
      ]);
      const assetBalance = word(assetBalanceData);
      const quoteBalance = word(quoteBalanceData);
      const quoteDecimals = Number(word(quoteDecimalsData));
      const reservesPositive = reserveAsset > 0n && reserveQuote > 0n;
      const balancesCoverReserves = assetBalance >= reserveAsset && quoteBalance >= reserveQuote;
      asset.pairs.push({
        quoteAsset: quote.symbol, quoteToken: quote.address, pair, pairExists: true,
        pairContractVerified: true, pairFactoryVerified: true, quoteTokenContractPresent: true, pairFactory, token0, token1,
        reserveAssetRaw: reserveAsset.toString(), reserveQuoteRaw: reserveQuote.toString(),
        assetDecimals, quoteDecimals,
        pairAssetBalanceRaw: assetBalance.toString(), pairQuoteBalanceRaw: quoteBalance.toString(),
        reservesPositive, balancesCoverReserves,
        liquidityVerified: reservesPositive && balancesCoverReserves,
        blockNumber
      });
    }
  }

  const flatPairs = assetStatuses.flatMap(asset => asset.pairs.map(pair => ({
    asset: asset.symbol, assetRole: asset.role, ...pair
  })));
  const officialBtcPoolsVerified = assetStatuses
    .filter(asset => asset.role === "official-btc")
    .some(asset => asset.pairs.some(pair => pair.liquidityVerified === true));
  const btcbPoolsVerified = assetStatuses
    .filter(asset => asset.role === "external-btcb")
    .some(asset => asset.pairs.some(pair => pair.liquidityVerified === true));
  // Refuse a mixed snapshot if a same-height BNB reorg occurred during reserve reads.
  const finalPinnedBlock = await rpc("eth_getBlockByNumber", [blockHex, false]);
  if (!finalPinnedBlock || String(finalPinnedBlock.number).toLowerCase() !== blockHex.toLowerCase() ||
      String(finalPinnedBlock.hash || "").toLowerCase() !== blockHash.toLowerCase()) {
    throw Object.assign(new Error("Canonical BNB liquidity block changed during verification; retry the snapshot"), { status: 503 });
  }
  return {
    network: "bnb-mainnet", chainId: 56, blockNumber, blockHash,
    dex: "PancakeSwap V2", factory: FACTORY,
    assets: assetStatuses.map(({ symbol, address, role, contractCodePresent }) =>
      ({ symbol, address, role, contractCodePresent })),
    pairs: flatPairs,
    officialBtcPoolsVerified, btcbPoolsVerified,
    externalPoolLiquidityVerified: officialBtcPoolsVerified,
    tradingEnabled: false,
    note: "Read-only BNB Mainnet snapshot. BTC and BTCB are audited as separate assets. Pool reserves do not prove native-chain backing, bridge settlement, or custody."
  };
}
