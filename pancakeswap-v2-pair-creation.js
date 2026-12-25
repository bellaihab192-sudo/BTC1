const CHAIN_ID = "0x38";
const FACTORY = "0xca143ce32fe78f1f7019d7d551a6402fc5350c73";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const CREATE_PAIR_SELECTOR = "0xc9c65396";
const GET_PAIR_SELECTOR = "0xe6a43905";

function normalizeAddress(value, label) {
  if (typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value)) {
    throw new TypeError(label + " must be a 20-byte EVM address");
  }
  const normalized = value.toLowerCase();
  if (normalized === ZERO_ADDRESS) throw new TypeError(label + " cannot be the zero address");
  return normalized;
}

function encodeAddress(address) {
  return address.slice(2).padStart(64, "0");
}

function decodeAddress(result) {
  if (typeof result !== "string" || !/^0x[0-9a-f]{64}$/i.test(result)) {
    throw new Error("Invalid PancakeSwap Factory getPair response");
  }
  return "0x" + result.slice(-40).toLowerCase();
}

function rpcQuantity(value) {
  return "0x" + BigInt(value).toString(16);
}

async function makeRpc(url, fetchImpl) {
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
    if (!("result" in body)) throw new Error("BNB RPC response is missing result");
    return body.result;
  };
}

/**
 * Prepares an unsigned PancakeSwap V2 Factory createPair transaction.
 * This function never signs, sends, or broadcasts a transaction.
 */
export async function preparePancakeV2CreatePair({
  tokenA,
  tokenB,
  from,
  rpcUrl = Bun.env.BNB_MAINNET_RPC_URL,
  fetchImpl = fetch
} = {}) {
  const a = normalizeAddress(tokenA, "tokenA");
  const b = normalizeAddress(tokenB, "tokenB");
  const wallet = normalizeAddress(from, "wallet address");
  if (a === b) throw new TypeError("tokenA and tokenB must be different addresses");

  const rpc = await makeRpc(rpcUrl, fetchImpl);
  const [chainId, blockHex] = await Promise.all([
    rpc("eth_chainId"), rpc("eth_blockNumber")
  ]);
  if (String(chainId).toLowerCase() !== CHAIN_ID) {
    throw Object.assign(new Error("RPC is not connected to BNB Mainnet (chainId 56)"), { status: 503 });
  }

  const [factoryCode, tokenACode, tokenBCode] = await Promise.all([
    rpc("eth_getCode", [FACTORY, blockHex]),
    rpc("eth_getCode", [a, blockHex]),
    rpc("eth_getCode", [b, blockHex])
  ]);
  if (!factoryCode || factoryCode === "0x") {
    throw Object.assign(new Error("PancakeSwap V2 Factory contract code is missing"), { status: 503 });
  }
  if (!tokenACode || tokenACode === "0x") throw new Error("tokenA has no contract code on BNB Mainnet");
  if (!tokenBCode || tokenBCode === "0x") throw new Error("tokenB has no contract code on BNB Mainnet");

  const pairData = await rpc("eth_call", [{
    to: FACTORY,
    data: GET_PAIR_SELECTOR + encodeAddress(a) + encodeAddress(b)
  }, blockHex]);
  const existingPair = decodeAddress(pairData);
  if (existingPair !== ZERO_ADDRESS) {
    return {
      network: "bnb-mainnet",
      chainId: 56,
      factory: FACTORY,
      method: "createPair(address,address)",
      tokenA: a,
      tokenB: b,
      existingPair,
      alreadyExists: true,
      checkedAtBlock: Number(BigInt(blockHex)),
      transaction: null,
      signed: false,
      broadcast: false,
      tradingEnabled: false,
      instruction: "This pair already exists. Do not submit a duplicate createPair transaction."
    };
  }

  const data = CREATE_PAIR_SELECTOR + encodeAddress(a) + encodeAddress(b);
  const transaction = {
    from: wallet,
    to: FACTORY,
    data,
    value: "0x0",
    chainId: CHAIN_ID
  };
  const estimatedGas = BigInt(await rpc("eth_estimateGas", [transaction]));
  if (estimatedGas <= 0n) throw new Error("BNB RPC returned an invalid gas estimate");
  // Add a modest buffer; the wallet still displays and controls the final gas settings.
  const gas = (estimatedGas * 120n + 99n) / 100n;

  return {
    network: "bnb-mainnet",
    chainId: 56,
    factory: FACTORY,
    method: "createPair(address,address)",
    tokenA: a,
    tokenB: b,
    existingPair: null,
    checkedAtBlock: Number(BigInt(blockHex)),
    estimatedGas: rpcQuantity(estimatedGas),
    transaction: { ...transaction, gas: rpcQuantity(gas) },
    signed: false,
    broadcast: false,
    tradingEnabled: false,
    instruction: "Review and sign this unsigned transaction in the connected wallet. The server does not sign or broadcast it."
  };
}
