export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

export function toHexBlock(value) {
  const block = BigInt(value);
  if (block < 0n) throw new Error("Block number cannot be negative");
  return "0x" + block.toString(16);
}

export function normalizeHash(value) {
  const hash = String(value || "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid 32-byte transaction or block hash");
  return hash;
}

export function normalizeAddress(value) {
  const address = String(value || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error("Invalid EVM address");
  return address;
}

export function decodeAbiText(value) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error("Invalid ABI string response");
  }
  const data = value.slice(2);
  if (data.length === 64) {
    return data.match(/.{2}/g).map(byte => String.fromCharCode(parseInt(byte, 16)))
      .join("").replace(/\0+$/, "");
  }
  if (data.length < 128) throw new Error("Invalid ABI dynamic string response");
  const offset = Number(BigInt("0x" + data.slice(0, 64))) * 2;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 64 > data.length) {
    throw new Error("Invalid ABI string offset");
  }
  const length = Number(BigInt("0x" + data.slice(offset, offset + 64)));
  if (!Number.isSafeInteger(length) || length < 0 || length > 256) {
    throw new Error("Invalid ABI string length");
  }
  const bytes = data.slice(offset + 64, offset + 64 + length * 2);
  if (bytes.length !== length * 2) throw new Error("Truncated ABI string");
  return new TextDecoder().decode(new Uint8Array((bytes.match(/.{2}/g) || [])
    .map(byte => parseInt(byte, 16))));
}

export function addressFromTopic(topic) {
  const value = String(topic || "");
  if (!/^0x[0-9a-f]{64}$/i.test(value)) throw new Error("Invalid indexed address topic");
  return "0x" + value.slice(-40).toLowerCase();
}

export function confirmationsAt(head, blockNumber) {
  const current = BigInt(head);
  const included = BigInt(blockNumber);
  if (included > current) return 0;
  const count = current - included + 1n;
  return count > 2147483647n ? 2147483647 : Number(count);
}

export function decodeTransferLog(log, asset, wallets) {
  if (!log || !Array.isArray(log.topics) || log.topics.length !== 3) return null;
  if (String(log.topics[0]).toLowerCase() !== TRANSFER_TOPIC) return null;
  const contract = normalizeAddress(log.address);
  if (contract !== normalizeAddress(asset.address)) return null;
  const from = addressFromTopic(log.topics[1]);
  const to = addressFromTopic(log.topics[2]);
  const link = wallets.get(to);
  if (!link) return null;
  if (typeof log.data !== "string" || !/^0x[0-9a-f]+$/i.test(log.data)) throw new Error("Invalid ERC-20 transfer amount");
  const amount = BigInt(log.data);
  if (amount <= 0n) return null;
  return {
    link, from, to, amount: amount.toString(),
    txHash: normalizeHash(log.transactionHash),
    blockHash: normalizeHash(log.blockHash),
    blockNumber: BigInt(log.blockNumber).toString(),
    eventIndex: (() => {
      const index = BigInt(log.logIndex);
      if (index < 0n) throw new Error("Negative ERC-20 log index");
      return index.toString();
    })()
  };
}

export function chunkValues(values, size = 100) {
  if (!Number.isInteger(size) || size < 1 || size > 1000) throw new Error('Invalid chunk size');
  const chunks = [];
  for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size));
  return chunks;
}

export function isSuccessfulCanonicalReceipt(receipt, txHash, blockHash, blockNumber) {
  if (!receipt || receipt.status === undefined || receipt.status === null) return false;
  if (BigInt(receipt.status) !== 1n) return false;
  return normalizeHash(receipt.transactionHash) === normalizeHash(txHash) &&
    normalizeHash(receipt.blockHash) === normalizeHash(blockHash) &&
    BigInt(receipt.blockNumber) === BigInt(blockNumber);
}


export function assertVerifiedAssetCatalogue(assets) {
  const required = ["BTC", "BTCB", "USDT", "WBNB"];
  if (!Array.isArray(assets) || assets.length !== required.length) {
    throw new Error("Exactly four verified BNB Mainnet ERC-20 assets are required before scanning");
  }
  const symbols = assets.map(asset => String(asset.symbol || ""));
  if (new Set(symbols).size !== required.length || required.some(symbol => !symbols.includes(symbol))) {
    throw new Error("Verified BNB asset catalogue is incomplete or contains unexpected symbols");
  }
  const addresses = assets.map(asset => normalizeAddress(asset.address));
  if (new Set(addresses).size !== required.length) {
    throw new Error("Verified BNB asset contracts must have unique addresses");
  }
  for (const asset of assets) {
    if (asset.verification_status !== "verified") {
      throw new Error("BNB asset is not independently verified: " + asset.symbol);
    }
    if (!Number.isInteger(Number(asset.decimals)) || Number(asset.decimals) < 0 || Number(asset.decimals) > 18) {
      throw new Error("Invalid verified decimals for BNB asset " + asset.symbol);
    }
  }
  return true;
}


export function assertBnbAssetCatalogueIdentity(assets) {
  const expected = {
    BTC: { address: "0x5542ba9116f2888615be7be1f082d712896ef047", decimals: 18 },
    BTCB: { address: "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c", decimals: 18 },
    USDT: { address: "0x55d398326f99059ff775485246999027b3197955", decimals: 18 },
    WBNB: { address: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c", decimals: 18 }
  };
  if (!Array.isArray(assets) || assets.length !== Object.keys(expected).length) {
    throw new Error("BNB Mainnet ERC-20 catalogue must contain exactly BTC, BTCB, USDT and WBNB");
  }
  const seen = new Set();
  for (const asset of assets) {
    const symbol = String(asset.symbol || "");
    const rule = expected[symbol];
    if (!rule || seen.has(symbol)) throw new Error("Unexpected or duplicate BNB asset: " + symbol);
    seen.add(symbol);
    if (!["pending", "verified"].includes(String(asset.verification_status || ""))) {
      throw new Error("BNB asset has an unsupported verification state: " + symbol);
    }
    if (normalizeAddress(asset.address) !== rule.address || Number(asset.decimals) !== rule.decimals) {
      throw new Error("BNB asset catalogue identity mismatch: " + symbol);
    }
  }
  if (seen.size !== Object.keys(expected).length) {
    throw new Error("BNB Mainnet ERC-20 catalogue is incomplete");
  }
  return true;
}

export function initialCheckpoint(startBlock, headBlock) {
  const start = startBlock === "latest" ? BigInt(headBlock) : BigInt(startBlock);
  if (start < 1n) throw new Error("BNB observer start block must be at least 1");
  return start - 1n;
}


export function bnbRpcEndpointList(primary, fallback) {
  const endpoints = [...new Set([primary, fallback]
    .map(value => String(value || "").trim())
    .filter(Boolean))];
  for (const endpoint of endpoints) {
    let parsed;
    try { parsed = new URL(endpoint); } catch { throw new Error("Invalid BNB RPC endpoint URL"); }
    if (parsed.protocol !== "https:") throw new Error("BNB RPC endpoints must use HTTPS");
  }
  return endpoints;
}

export function shouldFailoverBnbRpc(status, retryAttempt = 0) {
  const code = Number(status);
  if (code === 401 || code === 403) return true;
  return [429, 500, 502, 503, 504].includes(code) && Number(retryAttempt) >= 3;
}


export function shouldFailoverBnbNetworkError(retryAttempt = 0) {
  return Number(retryAttempt) >= 3;
}

export async function verifyBnbRpcChainId(endpoint, fetchImpl = fetch) {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Configured BNB fallback RPC rejected chain verification (HTTP " + response.status + ")");
  const body = await response.json();
  if (body.error || String(body.result || "").toLowerCase() !== "0x38") {
    throw new Error("Configured BNB fallback RPC is not BNB Mainnet (chain ID 56)");
  }
  return true;
}
