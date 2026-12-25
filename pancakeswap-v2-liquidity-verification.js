const CHAIN_ID = "0x38";
const TOKENS = Object.freeze([
  { symbol: "BTC", address: "0x5542ba9116f2888615be7be1f082d712896ef047" },
  { symbol: "BTCB", address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c" }
]);
const FACTORY = "0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73";
const QUOTE_ASSETS = Object.freeze([
  { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c" },
  { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955" }
]);
const SELECTOR = Object.freeze({
  getPair: "0xe6a43905",
  token0: "0x0dfe1681",
  token1: "0xd21220a7",
  getReserves: "0x0902f1ac",
  balanceOf: "0x70a08231",
  decimals: "0x313ce567"
});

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
function rpcQuantity(value) { return "0x" + BigInt(value).toString(16); }

async function makeRpc(url, fetchImpl = fetch) {
  if (!url) throw new Error("BNB_MAINNET_RPC_URL is not configured");
  let id = 0;
  return async (method, params = []) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("BNB RPC HTTP " + response.status);
    const body = await response.json();
    if (body.error) throw new Error(body.error.message || "BNB RPC error");
    return body.result;
  };
}

export async function readPancakeV2LiquidityStatus({ rpcUrl = Bun.env.BNB_MAINNET_RPC_URL, blockNumber, fetchImpl = fetch } = {}) {
  const rpc = await makeRpc(rpcUrl, fetchImpl);
  const [chainId, latestBlockHex] = await Promise.all([
    rpc("eth_chainId"), rpc("eth_blockNumber")
  ]);
  if (String(chainId).toLowerCase() !== CHAIN_ID) {
    throw Object.assign(new Error("RPC is not connected to BNB Mainnet (chainId 56)"), { status: 503 });
  }
  const latestHeight = BigInt(latestBlockHex);
  const requestedHeight = blockNumber === undefined || blockNumber === null || blockNumber === ""
    ? latestHeight : BigInt(blockNumber);
  if (requestedHeight < 0n || requestedHeight > latestHeight) {
    throw Object.assign(new Error("requested BNB block is outside the canonical RPC head"), { status: 400 });
  }
  const blockHex = rpcQuantity(requestedHeight);
  const pinnedBlock = blockNumber === undefined || blockNumber === null || blockNumber === ""
    ? null : await rpc("eth_getBlockByNumber", [blockHex, false]);
  if (blockNumber !== undefined && blockNumber !== null && blockNumber !== "" &&
      (!pinnedBlock || String(pinnedBlock.number).toLowerCase() !== blockHex.toLowerCase() ||
       !/^0x[0-9a-f]{64}$/i.test(pinnedBlock.hash || ""))) {
    throw Object.assign(new Error("requested BNB block is unavailable or has no canonical hash"), { status: 503 });
  }
  // Verify both owner-designated BTC representations against one explicitly pinned BNB Mainnet block.
  const [factoryCode, ...tokenCodes] = await Promise.all([
    rpc("eth_getCode", [FACTORY, blockHex]),
    ...TOKENS.map(token => rpc("eth_getCode", [token.address, blockHex]))
  ]);
  if (!factoryCode || factoryCode === "0x") {
    throw Object.assign(new Error("PancakeSwap V2 factory has no contract code at the pinned block"), { status: 503 });
  }

  const blockNumber = Number(BigInt(blockHex));
  const pairs = [];
  const tokenStatuses = [];
  for (let tokenIndex = 0; tokenIndex < TOKENS.length; tokenIndex++) {
    const token = TOKENS[tokenIndex];
    const tokenCode = tokenCodes[tokenIndex];
    // Include the direct BTC/BTCB pool in addition to BTC and BTCB quote routes.
    const tokenQuoteAssets = token.symbol === "BTC"
      ? [...QUOTE_ASSETS, TOKENS.find(candidate => candidate.symbol === "BTCB")]
      : QUOTE_ASSETS;
    if (!tokenCode || tokenCode === "0x") {
      tokenStatuses.push({ symbol: token.symbol, address: token.address, contractCodePresent: false });
      for (const quote of tokenQuoteAssets) pairs.push({
        tokenSymbol: token.symbol, token: token.address, quoteAsset: quote.symbol,
        quoteToken: quote.address, pair: null, pairExists: false, liquidityVerified: false,
        reason: "token contract code missing at pinned block"
      });
      continue;
    }
    const decimalsData = await rpc("eth_call", [{ to: token.address, data: SELECTOR.decimals }, blockHex]);
    const tokenDecimals = Number(word(decimalsData));
    if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 18) {
      throw Object.assign(new Error("invalid " + token.symbol + " token decimals"), { status: 503 });
    }
    tokenStatuses.push({ symbol: token.symbol, address: token.address, contractCodePresent: true, decimals: tokenDecimals });

    for (const quote of tokenQuoteAssets) {
      const pairData = await rpc("eth_call", [{
        to: FACTORY, data: SELECTOR.getPair + addressArg(token.address) + addressArg(quote.address)
      }, blockHex]);
      const pair = addressWord(pairData);
      if (pair.toLowerCase() === "0x0000000000000000000000000000000000000000") {
        pairs.push({ tokenSymbol: token.symbol, token: token.address, quoteAsset: quote.symbol, quoteToken: quote.address,
          pair: null, pairExists: false, reserves: null, liquidityVerified: false });
        continue;
      }
      const [pairCode, token0Data, token1Data, reservesData, quoteDecimalsData] = await Promise.all([
        rpc("eth_getCode", [pair, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.token0 }, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.token1 }, blockHex]),
        rpc("eth_call", [{ to: pair, data: SELECTOR.getReserves }, blockHex]),
        rpc("eth_call", [{ to: quote.address, data: SELECTOR.decimals }, blockHex])
      ]);
      const token0 = addressWord(token0Data).toLowerCase();
      const token1 = addressWord(token1Data).toLowerCase();
      const tokenIs0 = token0 === token.address.toLowerCase();
      const tokenIs1 = token1 === token.address.toLowerCase();
      const quoteMatches = tokenIs0 ? token1 === quote.address.toLowerCase() : token0 === quote.address.toLowerCase();
      if (!pairCode || pairCode === "0x" || (!tokenIs0 && !tokenIs1) || !quoteMatches) {
        pairs.push({ tokenSymbol: token.symbol, token: token.address, quoteAsset: quote.symbol, quoteToken: quote.address,
          pair, pairExists: true, pairContractVerified: false, liquidityVerified: false });
        continue;
      }
      const reserveToken = word(reservesData, tokenIs0 ? 0 : 1);
      const reserveQuote = word(reservesData, tokenIs0 ? 1 : 0);
      const [balanceTokenData, balanceQuoteData] = await Promise.all([
        rpc("eth_call", [{ to: token.address, data: SELECTOR.balanceOf + addressArg(pair) }, blockHex]),
        rpc("eth_call", [{ to: quote.address, data: SELECTOR.balanceOf + addressArg(pair) }, blockHex])
      ]);
      const balanceToken = word(balanceTokenData);
      const balanceQuote = word(balanceQuoteData);
      const quoteDecimals = Number(word(quoteDecimalsData));
      const tokenSideFunded = balanceToken > 0n;
      const quoteSideFunded = balanceQuote > 0n;
      const tokenReservePositive = reserveToken > 0n;
      const quoteReservePositive = reserveQuote > 0n;
      const reservesPositive = tokenReservePositive && quoteReservePositive;
      const tokenBalanceCoversReserve = balanceToken >= reserveToken;
      const quoteBalanceCoversReserve = balanceQuote >= reserveQuote;
      const balancesCoverReserves = tokenBalanceCoversReserve && quoteBalanceCoversReserve;
      const liquidityVerified = reservesPositive && balancesCoverReserves;
      // A one-sided or underfunded pair remains catalogued; it is not tradable liquidity.
      const pairFundingStatus = liquidityVerified
        ? "fully_funded"
        : tokenSideFunded && !quoteSideFunded
          ? "waiting_counter_asset"
          : quoteSideFunded && !tokenSideFunded
            ? "waiting_counter_asset"
            : tokenSideFunded && quoteSideFunded
              ? "balance_reserve_mismatch"
              : "empty";
      pairs.push({
        tokenSymbol: token.symbol, token: token.address,
        quoteAsset: quote.symbol, quoteToken: quote.address, pair, pairExists: true,
        pairContractVerified: true, token0, token1,
        reserveTokenRaw: reserveToken.toString(), reserveQuoteRaw: reserveQuote.toString(),
        tokenDecimals, quoteDecimals,
        pairTokenBalanceRaw: balanceToken.toString(), pairQuoteBalanceRaw: balanceQuote.toString(),
        tokenSideFunded, quoteSideFunded, tokenReservePositive, quoteReservePositive,
        tokenBalanceCoversReserve, quoteBalanceCoversReserve,
        reservesPositive, balancesCoverReserves, pairFundingStatus,
        liquidityVerified, tradingEligible: liquidityVerified,
        blockNumber
      });
    }
  }
  const externalPoolLiquidityVerified = pairs.some(pair => pair.liquidityVerified === true);
  return {
    network: "bnb-mainnet", chainId: 56, blockNumber, blockHash: pinnedBlock?.hash || null, tokens: tokenStatuses,
    tokenContractCodePresent: tokenStatuses.every(token => token.contractCodePresent),
    dex: "PancakeSwap V2", factory: FACTORY,
    pairs, externalPoolLiquidityVerified,
    tradingEnabled: false,
    note: "Read-only on-chain verification. This does not prove backing by the native-chain reserve, authorize deposits, or enable trading."
  };
}
