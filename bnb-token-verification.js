const TOKEN_ADDRESS = "0x5542ba9116f2888615be7be1f082d712896ef047";
const BNB_CHAIN_ID = "0x38";
const DEFAULT_RPC = "https://bsc-dataseed.binance.org/";

function fail(message, status = 503) {
  throw Object.assign(new Error(message), { status });
}

function decodeAbiText(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return "";
  const data = value.slice(2);
  if (data.length === 64) {
    return data.match(/.{2}/g).map(byte => String.fromCharCode(parseInt(byte, 16))).join("").replace(/\0+$/, "");
  }
  if (data.length < 128) return "";
  const offset = Number(BigInt("0x" + data.slice(0, 64))) * 2;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 64 > data.length) return "";
  const length = Number(BigInt("0x" + data.slice(offset, offset + 64)));
  if (!Number.isSafeInteger(length) || length < 0 || length > 256) return "";
  const bytes = data.slice(offset + 64, offset + 64 + length * 2);
  if (bytes.length !== length * 2) return "";
  const pairs = bytes.match(/.{2}/g) || [];
  return new TextDecoder().decode(new Uint8Array(pairs.map(byte => parseInt(byte, 16))));
}

function decodeUint(value, field) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64,}$/.test(value)) fail("invalid " + field + " response");
  return BigInt(value);
}

export async function readBnbTokenStatus({
  rpcUrl = DEFAULT_RPC,
  fetchImpl = fetch,
  timeoutMs = 10000
} = {}) {
  if (typeof rpcUrl !== "string" || !/^https:\/\//i.test(rpcUrl)) fail("BNB Mainnet RPC URL must use HTTPS", 503);
  let requestId = 0;
  async function rpc(method, params) {
    let response;
    const id = ++requestId;
    try {
      response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      fail("BNB Mainnet RPC is unavailable", 503);
    }
    if (!response?.ok) fail("BNB Mainnet RPC returned HTTP " + (response?.status || "error"), 503);
    const payload = await response.json();
    if (payload?.error || payload?.id !== id || !Object.hasOwn(payload || {}, "result")) {
      fail("invalid BNB Mainnet RPC response for " + method, 503);
    }
    return payload.result;
  }

  const chainId = await rpc("eth_chainId", []);
  if (String(chainId).toLowerCase() !== BNB_CHAIN_ID) fail("RPC endpoint is not BNB Smart Chain Mainnet (chain ID 56)", 503);
  const blockNumber = await rpc("eth_blockNumber", []);
  if (typeof blockNumber !== "string" || !/^0x[0-9a-f]+$/i.test(blockNumber)) fail("invalid BNB block number", 503);
  const code = await rpc("eth_getCode", [TOKEN_ADDRESS, "latest"]);
  if (typeof code !== "string" || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) {
    fail("the owner-designated BTC token address has no deployed contract code on BNB Mainnet", 404);
  }

  async function call(selector) {
    return rpc("eth_call", [{ to: TOKEN_ADDRESS, data: "0x" + selector }, "latest"]);
  }
  const [nameRaw, symbolRaw, decimalsRaw, supplyRaw] = await Promise.all([
    call("06fdde03"), call("95d89b41"), call("313ce567"), call("18160ddd")
  ]);
  const name = decodeAbiText(nameRaw);
  const symbol = decodeAbiText(symbolRaw);
  if (!name || !symbol) fail("token name or symbol could not be decoded from the contract", 422);
  const decimalsValue = decodeUint(decimalsRaw, "decimals");
  if (decimalsValue > 18n) fail("token decimals exceed the supported precision limit", 422);
  if (name !== "Bitcoin" || symbol !== "BTC" || decimalsValue !== 8n) {
    fail("owner-designated BNB token metadata does not match the approved Bitcoin/BTC/8 identity", 422);
  }
  const totalSupply = decodeUint(supplyRaw, "totalSupply");

  return {
    network: "bnb-smart-chain-mainnet",
    chainId: 56,
    blockNumber: BigInt(blockNumber).toString(),
    contractAddress: TOKEN_ADDRESS,
    contractDeployed: true,
    tokenIdentityMatches: true,
    name,
    symbol,
    decimals: Number(decimalsValue),
    totalSupplyBaseUnits: totalSupply.toString(),
    sourceVerified: null,
    poolVerified: false,
    tradingEnabled: false,
    verification: "on-chain-metadata-read-only"
  };
}
