const RPC_TIMEOUT_MS = 8000;

export function parseEvmChainId(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error("RPC returned an invalid eth_chainId value");
  }
  const id = BigInt(value);
  if (id <= 0n) throw new Error("RPC returned a non-positive EVM chain ID");
  return id.toString(10);
}

function parseExpectedChainId(value) {
  if (value == null || String(value).trim() === "") return null;
  const raw = String(value).trim();
  if (!/^(?:[1-9][0-9]*|0x[0-9a-fA-F]+)$/.test(raw)) {
    throw new Error("EVM_EXPECTED_CHAIN_ID must be a positive decimal or hexadecimal integer");
  }
  const id = BigInt(raw);
  if (id <= 0n) throw new Error("EVM_EXPECTED_CHAIN_ID must be positive");
  return id.toString(10);
}

export async function getEvmNetworkStatus({
  rpcUrl = Bun.env.EVM_RPC_URL || "",
  expectedChainId = Bun.env.EVM_EXPECTED_CHAIN_ID || "",
  fetchImpl = fetch
} = {}) {
  if (!rpcUrl) {
    return {
      configured: false,
      status: "rpc_not_configured",
      networkKey: "bitcoin-mainnet-evm",
      message: "EVM_RPC_URL is not configured; no chain ID has been assumed."
    };
  }
  let endpoint;
  try { endpoint = new URL(rpcUrl); }
  catch { throw new Error("EVM_RPC_URL is not a valid URL"); }
  if (endpoint.protocol !== "https:" && endpoint.hostname !== "localhost" && endpoint.hostname !== "127.0.0.1") {
    throw new Error("EVM_RPC_URL must use HTTPS outside localhost");
  }
  const expected = parseExpectedChainId(expectedChainId);
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error("EVM RPC returned HTTP " + response.status);
  const payload = await response.json();
  if (payload?.error) throw new Error("EVM RPC eth_chainId failed: " + String(payload.error.message || "unknown RPC error"));
  const detected = parseEvmChainId(payload?.result);
  const matchesExpected = expected === null ? null : detected === expected;
  return {
    configured: true,
    networkKey: "bitcoin-mainnet-evm",
    status: expected === null ? "detected_not_approved" : matchesExpected ? "chain_id_match" : "chain_id_mismatch",
    detectedChainId: detected,
    expectedChainId: expected,
    matchesExpected,
    message: expected === null
      ? "Chain ID was read from the configured EVM RPC but has not been approved."
      : matchesExpected
        ? "RPC Chain ID matches the explicitly configured expected Chain ID."
        : "RPC Chain ID does not match EVM_EXPECTED_CHAIN_ID."
  };
}
