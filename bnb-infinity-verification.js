const BNB_CHAIN_ID = "0x38";
const DEFAULT_RPC = "https://bsc-dataseed.binance.org/";
const TOKEN_ADDRESS = "0x5542ba9116f2888615be7be1f082d712896ef047";
const DISCOVERY_LOOKBACK_BLOCKS = 50000;
const LOG_CHUNK_BLOCKS = 2000;
const BIN_SCAN_LIMIT_PER_DIRECTION = 64;
const BIN_INITIALIZE_TOPIC = "0xddfde5903015c0eb1671976c6c8f760f1328bec57f15286b6bdab2f955cab9c9";

export const BNB_INFINITY_CONTRACTS = Object.freeze({
  universalRouter: "0xd9C500DfF816a1Da21A48A732d3498Bf09dc9AEB",
  vault: "0x238a358808379702088667322f80aC48bAd5e6c4",
  clPoolManager: "0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b",
  binPoolManager: "0xC697d2898e0D09264376196696c51D7aBbbAA4a9",
  binQuoter: "0xC631f4B0Fc2Dd68AD45f74B2942628db117dD359"
});

const BIN_SELECTORS = Object.freeze({
  poolIdToPoolKey: "0x0e2d484a",
  getSlot0: "0xc815641c",
  getBin: "0x4580c3c5",
  getNextNonEmptyBin: "0xbf7b7286",
  routerVault: "0xfbfa77cf",
  routerClPoolManager: "0x40679361",
  routerBinPoolManager: "0x1a6ae425",
  vaultAppReserve: "0x322c3620"
});

function fail(message, status = 503) {
  throw Object.assign(new Error(message), { status });
}

function hexQuantity(value) {
  return "0x" + BigInt(value).toString(16);
}

function wordAt(data, index) {
  const start = 2 + index * 64;
  const word = data.slice(start, start + 64);
  if (word.length !== 64 || !/^[0-9a-f]{64}$/i.test(word)) {
    fail("invalid ABI word in Bin PoolManager response");
  }
  return BigInt("0x" + word);
}

function addressAt(data, index) {
  return "0x" + wordAt(data, index).toString(16).padStart(40, "0").slice(-40);
}

function encodeWord(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

function topicAddress(topic) {
  if (typeof topic !== "string" || !/^0x[0-9a-f]{64}$/i.test(topic)) return null;
  return "0x" + topic.slice(-40).toLowerCase();
}

function encodePoolIdCall(selector, poolId) {
  return selector + poolId.slice(2).toLowerCase();
}

function decodePoolKey(data, manager) {
  if (typeof data !== "string" || !/^0x[0-9a-f]{384}$/i.test(data)) return null;
  return {
    currency0: addressAt(data, 0),
    currency1: addressAt(data, 1),
    hooks: addressAt(data, 2),
    poolManager: addressAt(data, 3),
    fee: wordAt(data, 4).toString(),
    parameters: "0x" + data.slice(2 + 5 * 64, 2 + 6 * 64),
    manager
  };
}

function isInitializeCandidate(log) {
  // Bin Initialize has three indexed topics and four static ABI data words:
  // hooks, fee, parameters, activeId. The returned PoolKey is verified below.
  return Array.isArray(log?.topics) && log.topics.length === 4 &&
    String(log.topics[0]).toLowerCase() === BIN_INITIALIZE_TOPIC &&
    /^0x[0-9a-f]{64}$/i.test(log.topics[1] || "") &&
    typeof log.data === "string" && /^0x[0-9a-f]{256}$/i.test(log.data) &&
    wordAt(log.data, 3) > 0n && wordAt(log.data, 3) < 0xffffffn;
}

async function fetchLogsAdaptive(logsRpc, filter, depth = 0) {
  try {
    const logs = await logsRpc("eth_getLogs", [filter]);
    if (!Array.isArray(logs)) fail("invalid Bin Initialize log response");
    return logs;
  } catch (error) {
    const message = String(error?.message || error || "");
    if (!/(?:-32005|HTTP 413|limit exceeded|too many results|response size|response too large|query timeout)/i.test(message)) throw error;
    const from = BigInt(filter.fromBlock);
    const to = BigInt(filter.toBlock);
    if (from >= to || depth >= 32) fail("minimum eth_getLogs range rejected by BNB logs RPC: " + message);
    const midpoint = from + (to - from) / 2n;
    const left = await fetchLogsAdaptive(logsRpc, { ...filter, toBlock: hexQuantity(midpoint) }, depth + 1);
    const right = await fetchLogsAdaptive(logsRpc, { ...filter, fromBlock: hexQuantity(midpoint + 1n) }, depth + 1);
    return [...left, ...right];
  }
}

async function discoverBinTokenPools(rpc, logsRpc, tokenAddress, fromBlock, toBlock) {
  const token = tokenAddress.toLowerCase();
  const pools = new Map();
  for (let start = BigInt(fromBlock); start <= BigInt(toBlock); start += BigInt(LOG_CHUNK_BLOCKS)) {
    const end = start + BigInt(LOG_CHUNK_BLOCKS) - 1n > BigInt(toBlock)
      ? BigInt(toBlock) : start + BigInt(LOG_CHUNK_BLOCKS) - 1n;
    const logs = await fetchLogsAdaptive(logsRpc, {
      address: BNB_INFINITY_CONTRACTS.binPoolManager,
      topics: [BIN_INITIALIZE_TOPIC],
      fromBlock: hexQuantity(start),
      toBlock: hexQuantity(end)
    });
    for (const log of logs) {
      if (!isInitializeCandidate(log)) continue;
      const poolId = String(log.topics[1]).toLowerCase();
      const keyData = await rpc("eth_call", [{
        to: BNB_INFINITY_CONTRACTS.binPoolManager,
        data: encodePoolIdCall(BIN_SELECTORS.poolIdToPoolKey, poolId)
      }, hexQuantity(toBlock)]);
      const key = decodePoolKey(keyData, BNB_INFINITY_CONTRACTS.binPoolManager);
      if (!key || key.poolManager.toLowerCase() !== BNB_INFINITY_CONTRACTS.binPoolManager.toLowerCase()) continue;
      const eventCurrency0 = topicAddress(log.topics[2]);
      const eventCurrency1 = topicAddress(log.topics[3]);
      if (eventCurrency0 !== key.currency0 || eventCurrency1 !== key.currency1) continue;
      if (key.currency0 !== token && key.currency1 !== token) continue;
      pools.set(poolId, {
        poolId,
        currency0: key.currency0,
        currency1: key.currency1,
        counterCurrency: key.currency0 === token ? key.currency1 : key.currency0,
        hooks: key.hooks,
        fee: key.fee,
        parameters: key.parameters,
        initializeBlock: log.blockNumber || null,
        manager: BNB_INFINITY_CONTRACTS.binPoolManager
      });
    }
  }
  return [...pools.values()];
}

async function readVaultTokenBalanceAtBlock(rpc, tokenAddress, blockTag) {
  const token = String(tokenAddress || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(token) || token === "0x0000000000000000000000000000000000000000") {
    return { token: token || null, readable: false, reason: "not-an-erc20-address" };
  }
  const callData = "0x70a08231" + BNB_INFINITY_CONTRACTS.vault.slice(2).toLowerCase().padStart(64, "0");
  const data = await rpc("eth_call", [{ to: token, data: callData }, blockTag]);
  if (typeof data !== "string" || !/^0x[0-9a-f]{64}$/i.test(data)) {
    fail("invalid ERC20 balanceOf(Vault) response for " + token);
  }
  return {
    token,
    vault: BNB_INFINITY_CONTRACTS.vault,
    balanceRaw: BigInt(data).toString(),
    readable: true,
    scope: "entire-vault-not-pool-specific"
  };
}

async function readVaultAppReserveAtBlock(rpc, currencyAddress, blockTag) {
  const currency = String(currencyAddress || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(currency)) {
    return { currency: currency || null, readable: false, reason: "invalid-currency-address" };
  }
  const data = await rpc("eth_call", [{
    to: BNB_INFINITY_CONTRACTS.vault,
    data: BIN_SELECTORS.vaultAppReserve +
      BNB_INFINITY_CONTRACTS.binPoolManager.slice(2).toLowerCase().padStart(64, "0") +
      currency.slice(2).padStart(64, "0")
  }, blockTag]);
  if (typeof data !== "string" || !/^0x[0-9a-f]{64}$/i.test(data)) {
    fail("invalid Vault reservesOfApp response for " + currency);
  }
  return {
    currency,
    app: BNB_INFINITY_CONTRACTS.binPoolManager,
    reserveRaw: BigInt(data).toString(),
    readable: true,
    scope: "aggregate-bin-pool-manager-across-all-pools"
  };
}

async function readBinPoolAtBlock(rpc, pool, blockTag) {
  const manager = BNB_INFINITY_CONTRACTS.binPoolManager;
  const slotData = await rpc("eth_call", [{
    to: manager,
    data: encodePoolIdCall(BIN_SELECTORS.getSlot0, pool.poolId)
  }, blockTag]);
  if (typeof slotData !== "string" || !/^0x[0-9a-f]{192}$/i.test(slotData)) {
    fail("invalid Bin getSlot0 response for " + pool.poolId);
  }
  const activeId = Number(wordAt(slotData, 0));
  const protocolFee = wordAt(slotData, 1).toString();
  const lpFee = wordAt(slotData, 2).toString();
  if (!Number.isSafeInteger(activeId) || activeId <= 0 || activeId > 0xffffff) {
    fail("Bin pool returned an invalid activeId for " + pool.poolId);
  }

  async function getBin(binId) {
    const data = await rpc("eth_call", [{
      to: manager,
      data: BIN_SELECTORS.getBin + pool.poolId.slice(2) + encodeWord(binId)
    }, blockTag]);
    if (typeof data !== "string" || !/^0x[0-9a-f]{256}$/i.test(data)) {
      fail("invalid Bin getBin response for " + pool.poolId + " at bin " + binId);
    }
    return {
      binId,
      reserveX: wordAt(data, 0).toString(),
      reserveY: wordAt(data, 1).toString(),
      binLiquidity: wordAt(data, 2).toString(),
      totalShares: wordAt(data, 3).toString()
    };
  }

  async function nextNonEmpty(binId, swapForY) {
    const data = await rpc("eth_call", [{
      to: manager,
      data: BIN_SELECTORS.getNextNonEmptyBin + pool.poolId.slice(2) +
        encodeWord(swapForY ? 1 : 0) + encodeWord(binId)
    }, blockTag]);
    if (typeof data !== "string" || !/^0x[0-9a-f]{64}$/i.test(data)) {
      fail("invalid Bin getNextNonEmptyBin response for " + pool.poolId);
    }
    return Number(BigInt(data));
  }

  const bins = new Map();
  bins.set(activeId, await getBin(activeId));
  const directions = [{ name: "towardY", swapForY: true }, { name: "towardX", swapForY: false }];
  const directionStatus = {};
  for (const direction of directions) {
    let cursor = activeId;
    const visited = new Set([activeId]);
    let reachedSentinel = false;
    for (let i = 0; i < BIN_SCAN_LIMIT_PER_DIRECTION; i++) {
      const next = await nextNonEmpty(cursor, direction.swapForY);
      // PancakeSwap treats both zero and uint24 max as no-next-bin sentinels.
      if (next === 0 || next === 0xffffff) {
        reachedSentinel = true;
        break;
      }
      if (!Number.isSafeInteger(next) || next <= 0 || next >= 0xffffff || visited.has(next)) break;
      visited.add(next);
      if (!bins.has(next)) bins.set(next, await getBin(next));
      // A bin may already have been sampled from the opposite direction; still walk onward.
      cursor = next;
    }
    directionStatus[direction.name] = {
      complete: reachedSentinel,
      scannedSteps: visited.size - 1,
      stoppedAtCap: !reachedSentinel && visited.size - 1 >= BIN_SCAN_LIMIT_PER_DIRECTION
    };
  }

  const sampled = [...bins.values()];
  const reserveXSampled = sampled.reduce((sum, bin) => sum + BigInt(bin.reserveX), 0n).toString();
  const reserveYSampled = sampled.reduce((sum, bin) => sum + BigInt(bin.reserveY), 0n).toString();
  const [vaultCurrency0, vaultCurrency1, appReserve0, appReserve1] = await Promise.all([
    readVaultTokenBalanceAtBlock(rpc, pool.currency0, blockTag),
    readVaultTokenBalanceAtBlock(rpc, pool.currency1, blockTag),
    readVaultAppReserveAtBlock(rpc, pool.currency0, blockTag),
    readVaultAppReserveAtBlock(rpc, pool.currency1, blockTag)
  ]);
  const sampledReserveX = BigInt(reserveXSampled);
  const sampledReserveY = BigInt(reserveYSampled);
  return {
    activeId,
    protocolFee,
    lpFee,
    bins: sampled,
    sampledBinCount: sampled.length,
    directionStatus,
    scanLimitPerDirection: BIN_SCAN_LIMIT_PER_DIRECTION,
    sampleComplete: directionStatus.towardY.complete && directionStatus.towardX.complete,
    reserveXSampled,
    reserveYSampled,
    vaultCustody: {
      currency0: vaultCurrency0,
      currency1: vaultCurrency1,
      currency0CoversSampledBinReserve: vaultCurrency0.readable && BigInt(vaultCurrency0.balanceRaw) >= sampledReserveX,
      currency1CoversSampledBinReserve: vaultCurrency1.readable && BigInt(vaultCurrency1.balanceRaw) >= sampledReserveY,
      binPoolManagerCurrency0: appReserve0,
      binPoolManagerCurrency1: appReserve1,
      managerCurrency0CoversSampledBinReserve: appReserve0.readable && BigInt(appReserve0.reserveRaw) >= sampledReserveX,
      managerCurrency1CoversSampledBinReserve: appReserve1.readable && BigInt(appReserve1.reserveRaw) >= sampledReserveY,
      note: "reservesOfApp is the BinPoolManager aggregate across all its pools, not this individual pool; sampled-bin coverage is only a lower-bound consistency check. ERC20 balanceOf(Vault) is global custody, not app accounting."
    },
    quoteVerified: false
  };
}

export async function readBnbInfinityDeploymentStatus({
  rpcUrl = DEFAULT_RPC,
  logsRpcUrl = Bun.env.BNB_MAINNET_LOGS_RPC_URL || rpcUrl,
  fetchImpl = fetch,
  timeoutMs = 10000,
  discoveryLookbackBlocks = DISCOVERY_LOOKBACK_BLOCKS
} = {}) {
  if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) {
    fail("BNB Mainnet RPC URL must use HTTPS");
  }
  if (typeof logsRpcUrl !== "string" || !/^https:\/\//i.test(logsRpcUrl)) {
    fail("BNB Mainnet historical logs RPC URL must use HTTPS");
  }
  if (!Number.isSafeInteger(discoveryLookbackBlocks) || discoveryLookbackBlocks < 1) {
    fail("discoveryLookbackBlocks must be a positive safe integer");
  }

  let requestId = 0;
  async function rpc(method, params, endpoint = rpcUrl) {
    const id = ++requestId;
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      fail("BNB Mainnet RPC is unavailable");
    }
    if (!response?.ok) fail("BNB Mainnet RPC returned HTTP " + (response?.status || "error"));
    let payload;
    try { payload = await response.json(); } catch { fail("invalid BNB Mainnet RPC JSON"); }
    if (payload?.error) {
      throw new Error("BNB Mainnet RPC " + method + " error " + JSON.stringify(payload.error));
    }
    if (payload?.id !== id || !Object.hasOwn(payload || {}, "result")) {
      fail("invalid BNB Mainnet RPC response for " + method);
    }
    return payload.result;
  }

  const chainId = await rpc("eth_chainId", []);
  if (String(chainId).toLowerCase() !== BNB_CHAIN_ID) {
    fail("RPC endpoint is not BNB Smart Chain Mainnet (chain ID 56)");
  }
  const logsChainId = await rpc("eth_chainId", [], logsRpcUrl);
  if (String(logsChainId).toLowerCase() !== BNB_CHAIN_ID) {
    fail("historical logs RPC endpoint is not BNB Smart Chain Mainnet (chain ID 56)");
  }
  const blockNumberHex = await rpc("eth_blockNumber", []);
  if (typeof blockNumberHex !== "string" || !/^0x[0-9a-f]+$/i.test(blockNumberHex)) {
    fail("invalid BNB block number");
  }
  const pinnedBlock = BigInt(blockNumberHex);
  const blockTag = hexQuantity(pinnedBlock);
  const fromBlock = pinnedBlock > BigInt(discoveryLookbackBlocks)
    ? pinnedBlock - BigInt(discoveryLookbackBlocks) + 1n : 0n;

  const contracts = { btcToken: TOKEN_ADDRESS, ...BNB_INFINITY_CONTRACTS };
  const codeResults = await Promise.all(Object.entries(contracts).map(async ([name, address]) => {
    const code = await rpc("eth_getCode", [address, blockTag]);
    const deployed = typeof code === "string" && /^0x(?:[0-9a-f]{2})+$/i.test(code);
    return [name, { address, deployed }];
  }));
  const checks = Object.fromEntries(codeResults);
  const missing = Object.entries(checks).filter(([, value]) => !value.deployed).map(([name]) => name);

  const routerWiring = {};
  if (checks.universalRouter.deployed) {
    for (const [name, selector, expected] of [
      ["vault", BIN_SELECTORS.routerVault, BNB_INFINITY_CONTRACTS.vault],
      ["clPoolManager", BIN_SELECTORS.routerClPoolManager, BNB_INFINITY_CONTRACTS.clPoolManager],
      ["binPoolManager", BIN_SELECTORS.routerBinPoolManager, BNB_INFINITY_CONTRACTS.binPoolManager]
    ]) {
      let actual = null;
      let readError = null;
      try {
        const value = await rpc("eth_call", [{
          to: BNB_INFINITY_CONTRACTS.universalRouter,
          data: selector
        }, blockTag]);
        if (typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value)) {
          actual = addressAt(value, 0);
        } else {
          readError = "malformed-getter-response";
        }
      } catch {
        // A missing/reverting getter must fail closed without hiding the other
        // independent wiring results or turning a read-only status page into a 500.
        readError = "getter-call-failed";
      }
      routerWiring[name] = {
        expected,
        actual,
        matches: actual !== null && actual.toLowerCase() === expected.toLowerCase(),
        ...(readError ? { readError } : {})
      };
    }
  }
  const routerWiringVerified = Object.keys(routerWiring).length === 3 &&
    Object.values(routerWiring).every(item => item.matches);

  let binPools = [];
  if (checks.binPoolManager.deployed && checks.btcToken.deployed) {
    const discovered = await discoverBinTokenPools(rpc, (method, params) => rpc(method, params, logsRpcUrl), TOKEN_ADDRESS, fromBlock, pinnedBlock);
    binPools = await Promise.all(discovered.map(pool => readBinPoolAtBlock(rpc, pool, blockTag)
      .then(state => ({ ...pool, state }))));
  }

  return {
    network: "bnb-smart-chain-mainnet",
    chainId: 56,
    pinnedBlock: pinnedBlock.toString(),
    pinnedBlockTag: blockTag,
    contracts: checks,
    allContractsDeployed: missing.length === 0,
    missingContracts: missing,
    routerWiring,
    routerWiringVerified,
    poolDiscoveryStatus: fromBlock === 0n ? "full-history-scanned" : "incomplete-lookback",
    binDiscovery: {
      manager: BNB_INFINITY_CONTRACTS.binPoolManager,
      fromBlock: fromBlock.toString(),
      toBlock: pinnedBlock.toString(),
      complete: fromBlock === 0n,
      method: "BinPoolManager Initialize logs with PoolKey validation"
    },
    binPoolsContainingBtcToken: binPools,
    binPoolCount: binPools.length,
    binLiquidityVerified: binPools.some(pool =>
      BigInt(pool.state.reserveXSampled) > 0n || BigInt(pool.state.reserveYSampled) > 0n),
    binQuoteVerified: false,
    liquidityVerified: false,
    quoteVerified: false,
    tradingEnabled: false,
    verification: "read-only-pinned-block-bin-state"
  };
}
