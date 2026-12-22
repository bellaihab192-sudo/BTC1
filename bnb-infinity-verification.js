const BNB_CHAIN_ID = "0x38";
const DEFAULT_RPC = "https://bsc-dataseed.binance.org/";

export const BNB_INFINITY_CONTRACTS = Object.freeze({
  universalRouter: "0xd9C500DfF816a1Da21A48A732d3498Bf09dc9AEB",
  vault: "0x238a358808379702088667322f80aC48bAd5e6c4",
  clPoolManager: "0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b",
  binPoolManager: "0xC697d2898e0D09264376196696c51D7aBbbAA4a9"
});

const TOKEN_ADDRESS = "0x5542ba9116f2888615be7be1f082d712896ef047";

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
    poolDiscovery: "not_performed",
    liquidityVerified: false,
    quoteVerified: false,
    tradingEnabled: false,
    verification: "read-only-bytecode-presence"
  };
}
