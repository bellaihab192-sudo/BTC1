const BITCOIN_MAINNET_GENESIS =
  "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";

const READ_ONLY_METHODS = new Set([
  "getblockchaininfo",
  "getblockhash",
  "getblockheader",
  "getblockcount",
  "getindexinfo",
  "getmempoolinfo",
  "getnetworkinfo",
  "getpeerinfo",
  "getchaintips",
  "getrawmempool",
  "getrawtransaction",
  "gettxout",
  "estimatesmartfee"
]);

export class BitcoinCoreRpcError extends Error {
  constructor(message, code = "BITCOIN_CORE_RPC_ERROR") {
    super(message);
    this.name = "BitcoinCoreRpcError";
    this.code = code;
  }
}

export function createBitcoinCoreMainnetObserver({
  url,
  username,
  password,
  fetchImpl = fetch,
  timeoutMs = 8000
}) {
  if (!url || !username || !password) {
    throw new BitcoinCoreRpcError("Bitcoin Core RPC URL and credentials are required", "CONFIG_MISSING");
  }
  let endpoint;
  try {
    endpoint = new URL(url);
  } catch {
    throw new BitcoinCoreRpcError("Bitcoin Core RPC URL is invalid", "CONFIG_INVALID");
  }
  if (!["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new BitcoinCoreRpcError("Bitcoin Core RPC URL must be an HTTP(S) endpoint without embedded credentials or query parameters", "CONFIG_INVALID");
  }

  let requestId = 0;
  async function rpc(method, params = []) {
    if (!READ_ONLY_METHODS.has(method)) {
      throw new BitcoinCoreRpcError("RPC method is not in the read-only allowlist", "METHOD_BLOCKED");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(endpoint.toString(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Basic " + Buffer.from(username + ":" + password).toString("base64")
        },
        body: JSON.stringify({ jsonrpc: "1.0", id: ++requestId, method, params }),
        signal: controller.signal
      });
      if (!response.ok) throw new BitcoinCoreRpcError("Bitcoin Core RPC returned HTTP " + response.status, "HTTP_ERROR");
      const payload = await response.json();
      if (payload?.error) {
        throw new BitcoinCoreRpcError(payload.error.message || "Bitcoin Core RPC error", "RPC_ERROR");
      }
      if (!Object.prototype.hasOwnProperty.call(payload || {}, "result")) {
        throw new BitcoinCoreRpcError("Bitcoin Core RPC response is missing result", "INVALID_RESPONSE");
      }
      return payload.result;
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new BitcoinCoreRpcError("Bitcoin Core RPC request timed out", "TIMEOUT");
      }
      if (error instanceof BitcoinCoreRpcError) throw error;
      throw new BitcoinCoreRpcError("Bitcoin Core RPC request failed", "NETWORK_ERROR");
    } finally {
      clearTimeout(timeout);
    }
  }

  async function inspectTransaction(txid, previousBlockHash = null, previousState = null) {
    if (typeof txid !== "string" || !/^[0-9a-f]{64}$/.test(txid)) {
      throw new BitcoinCoreRpcError("Transaction ID must be 64 lowercase hexadecimal characters", "INVALID_TXID");
    }
    if (previousBlockHash !== null && !/^[0-9a-f]{64}$/.test(previousBlockHash)) {
      throw new BitcoinCoreRpcError("Previous block hash is invalid", "INVALID_BLOCK_HASH");
    }
    const mempool = await rpc("getrawmempool");
    if (!Array.isArray(mempool)) {
      throw new BitcoinCoreRpcError("Bitcoin Core returned an invalid mempool snapshot", "INVALID_RESPONSE");
    }
    const inMempool = mempool.includes(txid);
    let tx;
    try {
      tx = await rpc("getrawtransaction", previousBlockHash
        ? [txid, true, previousBlockHash]
        : [txid, true]);
    } catch (error) {
      if (error?.code === "RPC_ERROR" && !inMempool) {
        if (previousBlockHash) {
          try {
            const priorHeader = await rpc("getblockheader", [previousBlockHash]);
            if (Number.isInteger(priorHeader?.confirmations) && priorHeader.confirmations < 0) {
              return Object.freeze({
                txid, confirmations: 0, inMempool: false,
                blockHash: null, blockHeight: null, state: "reorged"
              });
            }
          } catch {
            // An unavailable historical header is not proof of a reorganization.
          }
        }
        return Object.freeze({
          txid, confirmations: 0, inMempool: false,
          blockHash: null, blockHeight: null, state: "unknown"
        });
      }
      throw error;
    }
    const confirmations = tx?.confirmations;
    if (!Number.isInteger(confirmations)) {
      throw new BitcoinCoreRpcError("Bitcoin Core returned invalid transaction confirmations", "INVALID_RESPONSE");
    }
    let blockHash = tx.blockhash || null;
    let blockHeight = null;
    if (confirmations > 0) {
      if (!blockHash) {
        throw new BitcoinCoreRpcError("Mined transaction is missing its block hash", "INVALID_RESPONSE");
      }
      const header = await rpc("getblockheader", [blockHash]);
      if (!Number.isSafeInteger(header?.height) || header.height < 0) {
        throw new BitcoinCoreRpcError("Bitcoin Core returned an invalid block height", "INVALID_RESPONSE");
      }
      blockHeight = header.height;
    }
    const observation = { txid, confirmations, inMempool, blockHash, blockHeight };
    return Object.freeze({
      ...observation,
      state: classifyMainnetTransactionObservation(observation, previousState)
    });
  }

  async function inspectMainnet() {
    const info = await rpc("getblockchaininfo");
    if (info?.chain !== "main") {
      throw new BitcoinCoreRpcError("Connected Bitcoin Core node is not on Mainnet", "WRONG_NETWORK");
    }
    const genesis = await rpc("getblockhash", [0]);
    if (genesis !== BITCOIN_MAINNET_GENESIS) {
      throw new BitcoinCoreRpcError("Bitcoin Core genesis hash does not match Bitcoin Mainnet", "GENESIS_MISMATCH");
    }
    const [height, mempool, indexes] = await Promise.all([
      rpc("getblockcount"),
      rpc("getmempoolinfo"),
      rpc("getindexinfo")
    ]);
    const txIndex = indexes?.txindex;
    if (!txIndex || txIndex.synced !== true) {
      throw new BitcoinCoreRpcError(
        "Bitcoin Core txindex is missing or not synchronized; reliable TXID lookup is unavailable",
        "TXINDEX_NOT_READY"
      );
    }
    if (!Number.isSafeInteger(height) || height < 0) {
      throw new BitcoinCoreRpcError("Bitcoin Core returned an invalid chain height", "INVALID_RESPONSE");
    }
    return Object.freeze({
      network: "bitcoin-mainnet",
      chain: "main",
      genesisHash: genesis,
      blockHeight: height,
      mempoolTransactions: Number.isSafeInteger(mempool?.size) ? mempool.size : null,
      txIndexReady: true,
      observerReady: true,
      signingEnabled: false,
      broadcastEnabled: false,
      checkedAt: new Date().toISOString()
    });
  }

  return Object.freeze({ rpc, inspectMainnet, inspectTransaction });
}

export { BITCOIN_MAINNET_GENESIS };


export function classifyMainnetTransactionObservation(observation, previousState = null) {
  const confirmations = observation?.confirmations;
  const inMempool = observation?.inMempool;
  const blockHash = observation?.blockHash ?? null;
  const blockHeight = observation?.blockHeight ?? null;

  if (!Number.isInteger(confirmations) || typeof inMempool !== "boolean") {
    throw new BitcoinCoreRpcError("Transaction observation is malformed", "INVALID_OBSERVATION");
  }
  if (confirmations < 0) return "conflicted";
  if (confirmations >= 6) {
    if (!/^[0-9a-f]{64}$/.test(blockHash || "") ||
        !Number.isSafeInteger(blockHeight) || blockHeight < 0) {
      throw new BitcoinCoreRpcError("Confirmed transaction is missing block identity", "INVALID_OBSERVATION");
    }
    return "confirmed";
  }
  if (confirmations > 0) {
    if (!/^[0-9a-f]{64}$/.test(blockHash || "") ||
        !Number.isSafeInteger(blockHeight) || blockHeight < 0) {
      throw new BitcoinCoreRpcError("Mined transaction is missing block identity", "INVALID_OBSERVATION");
    }
    return "confirming";
  }
  if (blockHash !== null || blockHeight !== null) {
    throw new BitcoinCoreRpcError("Unconfirmed transaction cannot have block identity", "INVALID_OBSERVATION");
  }
  if (inMempool) return "broadcast";
  if (["confirming", "confirmed"].includes(previousState)) return "reorged";
  return "unknown";
}
