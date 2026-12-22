const BNB_CHAIN_ID = "0x38";
const DEFAULT_RPC = "https://bsc-dataseed.binance.org/";

export const BNB_INFINITY_CONTRACTS = Object.freeze({
  universalRouter: "0xd9C500DfF816a1Da21A48A732d3498Bf09dc9AEB",
  vault: "0x238a358808379702088667322f80aC48bAd5e6c4",
  clPoolManager: "0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b",
  binPoolManager: "0xC697d2898e0D09264376196696c51D7aBbbAA4a9"
});

const TOKEN_ADDRESS = "0x5542ba9116f2888615be7be1f082d712896ef047";

const CL_INITIALIZE_TOPIC = "0x426cc62fe6a33a40ba2788c2c87a9c34ee4582b95bc9fa5a7bb7ae70b750b99c";
const DISCOVERY_LOOKBACK_BLOCKS = 50000;
const LOG_CHUNK_BLOCKS = 2000;

function topicAddress(topic) {
  if (typeof topic !== "string" || !/^0x[0-9a-f]{64}$/i.test(topic)) return null;
  return "0x" + topic.slice(-40).toLowerCase();
}

async function discoverClTokenPools(rpc, tokenAddress, latestBlock) {
  const to = BigInt(latestBlock);
  const from = to > BigInt(DISCOVERY_LOOKBACK_BLOCKS)
    ? to - BigInt(DISCOVERY_LOOKBACK_BLOCKS) + 1n : 0n;
  const token = tokenAddress.toLowerCase();
  const pools = new Map();
  for (let start = from; start <= to; start += BigInt(LOG_CHUNK_BLOCKS)) {
    const end = start + BigInt(LOG_CHUNK_BLOCKS) - 1n > to
      ? to : start + BigInt(LOG_CHUNK_BLOCKS) - 1n;
    const logs = await rpc("eth_getLogs", [{
      address: BNB_INFINITY_CONTRACTS.clPoolManager,
      fromBlock: "0x" + start.toString(16),
      toBlock: "0x" + end.toString(16),
      topics: [CL_INITIALIZE_TOPIC]
    }]);
    if (!Array.isArray(logs)) fail("invalid CL Initialize log response");
    for (const log of logs) {
      const topics = log?.topics;
      if (!Array.isArray(topics) || topics.length !== 4 ||
          String(topics[0]).toLowerCase() !== CL_INITIALIZE_TOPIC) continue;
      const currency0 = topicAddress(topics[2]);
      const currency1 = topicAddress(topics[3]);
      if (!currency0 || !currency1 || (currency0 !== token && currency1 !== token)) continue;
      const poolId = String(topics[1]).toLowerCase();
      if (!/^0x[0-9a-f]{64}$/.test(poolId)) continue;
      pools.set(poolId, {
        poolId,
        currency0,
        currency1,
        counterCurrency: currency0 === token ? currency1 : currency0,
        initializeBlock: log.blockNumber || null,
        manager: BNB_INFINITY_CONTRACTS.clPoolManager
      });
    }
  }
  return { pools: [...pools.values()], fromBlock: from.toString(), toBlock: to.toString() };
}


function fail(message, status = 503) {
  throw Object.assign(new Error(message), { status });
}

export async function readBnbInfinityDeploymentStatus({
  rpcUrl = DEFAULT_RPC,
  fetchImpl = fetch,
  timeoutMs = 10000
} = {}) {
  if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) {
    fail("BNB Mainnet RPC URL must use HTTPS");
  }

  let requestId = 0;
  async function rpc(method, params) {
    const id = ++requestId;
    let response;
    try {
      response = await fetchImpl(rpcUrl, {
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
    if (payload?.error || payload?.id !== id || !Object.hasOwn(payload || {}, "result")) {
      fail("invalid BNB Mainnet RPC response for " + method);
    }
    return payload.result;
  }

  const chainId = await rpc("eth_chainId", []);
  if (String(chainId).toLowerCase() !== BNB_CHAIN_ID) {
    fail("RPC endpoint is not BNB Smart Chain Mainnet (chain ID 56)");
  }
  const blockNumber = await rpc("eth_blockNumber", []);
  if (typeof blockNumber !== "string" || !/^0x[0-9a-f]+$/i.test(blockNumber)) {
    fail("invalid BNB block number");
  }

  const contracts = {
    btcToken: TOKEN_ADDRESS,
    ...BNB_INFINITY_CONTRACTS
  };
  const entries = Object.entries(contracts);
  const codeResults = await Promise.all(entries.map(async ([name, address]) => {
    const code = await rpc("eth_getCode", [address, "latest"]);
    const deployed = typeof code === "string" && /^0x(?:[0-9a-f]{2})+$/i.test(code);
    return [name, { address, deployed }];
  }));
  const checks = Object.fromEntries(codeResults);
  const missing = Object.entries(checks).filter(([, value]) => !value.deployed).map(([name]) => name);

  return {
    network: "bnb-smart-chain-mainnet",
    chainId: 56,
    blockNumber: BigInt(blockNumber).toString(),
    contracts: checks,
    allContractsDeployed: missing.length === 0,
    missingContracts: missing,
    poolDiscovery: "cl-initialize-events-last-50000-blocks",\n    clDiscoveryWindow: { fromBlock: clDiscovery.fromBlock, toBlock: clDiscovery.toBlock, complete: false },\n    clPoolsContainingBtcToken: clDiscovery.pools,\n    clPoolCount: clDiscovery.pools.length,
    liquidityVerified: false,
    quoteVerified: false,
    tradingEnabled: false,
    verification: "read-only-bytecode-presence"
  };
}
