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
    eventIndex: BigInt(log.logIndex).toString()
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
    if (!Number.isInteger(Number(asset.decimals)) || Number(asset.decimals) < 0 || Number(asset.decimals) > 18) {
      throw new Error("Invalid verified decimals for BNB asset " + asset.symbol);
    }
  }
  return true;
}


export function initialCheckpoint(startBlock, headBlock) {
  const start = startBlock === "latest" ? BigInt(headBlock) : BigInt(startBlock);
  if (start < 1n) throw new Error("BNB observer start block must be at least 1");
  return start - 1n;
}
