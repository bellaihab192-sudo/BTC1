import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const RPC_URL = Bun.env.BNB_MAINNET_RPC_URL || "https://bsc-dataseed.bnbchain.org";
const LOGS_RPC_URL = Bun.env.BNB_MAINNET_LOGS_RPC_URL || RPC_URL;
const CHAIN_ID = "0x38";
const CHAIN_ID_DECIMAL = 56;
const START_BLOCK = 47214308n;
const SAFE_CONFIRMATIONS = 12n;
const MAX_BLOCKS_PER_BATCH = 2000n;
const TOKEN = "0x5542ba9116f2888615be7be1f082d712896ef047";
const MANAGER = "0xc697d2898e0d09264376196696c51d7abbbaa4a9";
const INITIALIZE_TOPIC = "0xddfde5903015c0eb1671976c6c8f760f1328bec57f15286b6bdab2f955cab9c9";

let sql;
let localInFlight = null;

function db() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(DATABASE_URL, { max: 2, idle_timeout: 15, connect_timeout: 10 });
  return sql;
}

function quantity(value, label) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) {
    throw new Error("invalid " + label + " from BNB RPC");
  }
  return BigInt(value);
}

function word(data, index) {
  const start = 2 + index * 64;
  const value = data.slice(start, start + 64);
  if (value.length !== 64 || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error("malformed Bin Initialize event data");
  }
  return BigInt("0x" + value);
}

function topicAddress(topic) {
  if (typeof topic !== "string" || !/^0x[0-9a-f]{64}$/i.test(topic)) return null;
  return "0x" + topic.slice(-40).toLowerCase();
}

export function buildBtcBinInitializeFilters(fromBlock, toBlock) {
  const tokenTopic = "0x" + TOKEN.slice(2).toLowerCase().padStart(64, "0");
  const from = "0x" + BigInt(fromBlock).toString(16);
  const to = "0x" + BigInt(toBlock).toString(16);
  return [
    { address: MANAGER, topics: [INITIALIZE_TOPIC, null, tokenTopic], fromBlock: from, toBlock: to },
    { address: MANAGER, topics: [INITIALIZE_TOPIC, null, null, tokenTopic], fromBlock: from, toBlock: to }
  ];
}

export function decodeBinInitializeLog(log) {
  if (!log || String(log.address || "").toLowerCase() !== MANAGER ||
      !Array.isArray(log.topics) || log.topics.length !== 4 ||
      String(log.topics[0]).toLowerCase() !== INITIALIZE_TOPIC ||
      !/^0x[0-9a-f]{64}$/i.test(log.topics[1] || "") ||
      typeof log.data !== "string" || !/^0x[0-9a-f]{256}$/i.test(log.data)) return null;

  const currency0 = topicAddress(log.topics[2]);
  const currency1 = topicAddress(log.topics[3]);
  if (!currency0 || !currency1 || currency0 >= currency1 ||
      (currency0 !== TOKEN && currency1 !== TOKEN)) return null;

  const hooks = "0x" + log.data.slice(2 + 12, 2 + 64).slice(-40).toLowerCase();
  const fee = word(log.data, 1);
  const parameters = "0x" + log.data.slice(2 + 128, 2 + 192).toLowerCase();
  const activeId = word(log.data, 3);
  const blockNumber = quantity(log.blockNumber, "log block number");
  const blockHash = String(log.blockHash || "").toLowerCase();
  const transactionHash = String(log.transactionHash || "").toLowerCase();
  const logIndex = Number(quantity(log.logIndex, "log index"));
  if (!/^0x[0-9a-f]{64}$/.test(blockHash) ||
      !/^0x[0-9a-f]{64}$/.test(transactionHash) ||
      !Number.isSafeInteger(logIndex) || logIndex < 0 ||
      fee > 0xffffffffn || activeId > 0xffffffn) {
    throw new Error("Bin Initialize log identity or fields are invalid");
  }

  return {
    poolId: String(log.topics[1]).toLowerCase(),
    currency0,
    currency1,
    hooks,
    fee: fee.toString(),
    parameters,
    activeId: Number(activeId),
    blockNumber: blockNumber.toString(),
    blockHash,
    transactionHash,
    logIndex
  };
}

async function rpc(method, params, endpoint = RPC_URL) {
  if (!endpoint || !/^https:\/\//i.test(endpoint)) {
    throw new Error("BNB Mainnet RPC endpoint must use HTTPS");
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error("BNB RPC " + method + " returned HTTP " + response.status);
  const payload = await response.json();
  if (payload?.error) {
    throw new Error("BNB RPC " + method + " error " + JSON.stringify(payload.error));
  }
  if (payload?.id !== 1 || !Object.hasOwn(payload || {}, "result")) {
    throw new Error("BNB RPC returned an invalid " + method + " response");
  }
  return payload.result;
}

function hexQuantity(value) {
  return "0x" + BigInt(value).toString(16);
}

export function shouldFallbackToGeneralLogsRpc(error, requestedEndpoint, generalEndpoint) {
  if (!requestedEndpoint || !generalEndpoint || requestedEndpoint === generalEndpoint) return false;
  const message = String(error?.message || error || "");
  return isLogsRpcRateLimitedError(error) ||
    /-32005|limit exceeded|response size|too many results/i.test(message);
}

async function fetchLogsAdaptive(filter, depth = 0) {
  try {
    const result = await rpc("eth_getLogs", [filter], LOGS_RPC_URL);
    if (!Array.isArray(result)) throw new Error("BNB RPC returned a non-array eth_getLogs result");
    return result;
  } catch (error) {
    // A dedicated historical-log provider can be throttled while the general
    // BNB Mainnet RPC remains available. Retry this read-only range once there
    // before deferring the worker; never alter the persisted scan cursor here.
    let effectiveError = error;
    if (shouldFallbackToGeneralLogsRpc(error, LOGS_RPC_URL, RPC_URL)) {
      try {
        const fallback = await rpc("eth_getLogs", [filter], RPC_URL);
        if (!Array.isArray(fallback)) throw new Error("BNB fallback RPC returned a non-array eth_getLogs result");
        return fallback;
      } catch (fallbackError) {
        // If the general endpoint also enforces a range limit, continue with
        // the adaptive split below using that endpoint's error.
        effectiveError = fallbackError;
      }
    }
    const message = String(effectiveError?.message || effectiveError || "");
    const rangeLimited = /HTTP 413|(?:code\s*[:=]\s*)?-32005|limit exceeded|response size|too many results/i.test(message);
    const from = BigInt(filter.fromBlock);
    const to = BigInt(filter.toBlock);
    if (!rangeLimited) throw error;
    if (from >= to || depth >= 32) {
      throw new Error("minimum eth_getLogs range rejected by BNB RPC: " + message);
    }

    const midpoint = from + (to - from) / 2n;
    const left = await fetchLogsAdaptive({ ...filter, toBlock: hexQuantity(midpoint) }, depth + 1);
    const right = await fetchLogsAdaptive({ ...filter, fromBlock: hexQuantity(midpoint + 1n) }, depth + 1);
    return [...left, ...right];
  }
}

async function blockHashAt(height) {
  const block = await rpc("eth_getBlockByNumber", ["0x" + BigInt(height).toString(16), false]);
  const hash = String(block?.hash || "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new Error("BNB RPC did not return a canonical block hash");
  return hash;
}

async function scanOnce() {
  const chainId = await rpc("eth_chainId", []);
  if (String(chainId).toLowerCase() !== CHAIN_ID) throw new Error("RPC endpoint is not BNB Mainnet chain ID 56");
  const logsChainId = await rpc("eth_chainId", [], LOGS_RPC_URL);
  if (String(logsChainId).toLowerCase() !== CHAIN_ID) throw new Error("BNB logs RPC endpoint is not Mainnet chain ID 56");
  const head = quantity(await rpc("eth_blockNumber", []), "head block");
  const safeHead = head > SAFE_CONFIRMATIONS ? head - SAFE_CONFIRMATIONS : 0n;
  const client = db();

  return client.begin(async tx => {
    await tx.unsafe("SELECT pg_advisory_xact_lock($1, $2)", [CHAIN_ID_DECIMAL, 19019]);
    let rows = await tx.unsafe(
      "SELECT next_block::text, last_scanned_block::text, last_scanned_block_hash FROM bnb_bin_pool_scan_checkpoints WHERE chain_id=$1 AND manager_address=$2 FOR UPDATE",
      [CHAIN_ID_DECIMAL, MANAGER]
    );
    if (!rows.length) {
      await tx.unsafe(
        "INSERT INTO bnb_bin_pool_scan_checkpoints (chain_id,manager_address,next_block) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [CHAIN_ID_DECIMAL, MANAGER, START_BLOCK.toString()]
      );
      rows = await tx.unsafe(
        "SELECT next_block::text, last_scanned_block::text, last_scanned_block_hash FROM bnb_bin_pool_scan_checkpoints WHERE chain_id=$1 AND manager_address=$2 FOR UPDATE",
        [CHAIN_ID_DECIMAL, MANAGER]
      );
    }
    let cursor = BigInt(rows[0].next_block);
    let rewoundFrom = null;

    if (rows[0].last_scanned_block && rows[0].last_scanned_block_hash) {
      const last = BigInt(rows[0].last_scanned_block);
      const canonicalHash = await blockHashAt(last);
      if (canonicalHash !== String(rows[0].last_scanned_block_hash).toLowerCase()) {
        const rewindTo = last - 12n > START_BLOCK ? last - 12n : START_BLOCK;
        await tx.unsafe(
          "DELETE FROM bnb_bin_pool_initialize_logs WHERE chain_id=$1 AND manager_address=$2 AND block_number >= $3",
          [CHAIN_ID_DECIMAL, MANAGER, rewindTo.toString()]
        );
        cursor = rewindTo;
        rewoundFrom = last.toString();
        const priorBlock = rewindTo > START_BLOCK ? rewindTo - 1n : null;
        const priorHash = priorBlock === null ? null : await blockHashAt(priorBlock);
        await tx.unsafe(
          "UPDATE bnb_bin_pool_scan_checkpoints SET next_block=$1,last_scanned_block=$2,last_scanned_block_hash=$3,updated_at=now() WHERE chain_id=$4 AND manager_address=$5",
          [cursor.toString(), priorBlock?.toString() ?? null, priorHash, CHAIN_ID_DECIMAL, MANAGER]
        );
      }
    }

    if (cursor > safeHead) {
      const [count] = await tx.unsafe(
        "SELECT count(*)::text AS indexed_pools FROM bnb_bin_pool_initialize_logs WHERE chain_id=$1 AND manager_address=$2",
        [CHAIN_ID_DECIMAL, MANAGER]
      );
      return {
        network: "bnb-smart-chain-mainnet",
        chainId: 56,
        startBlock: START_BLOCK.toString(),
        safeHead: safeHead.toString(),
        nextBlock: cursor.toString(),
        batch: null,
        indexedBtcPools: Number(count.indexed_pools),
        caughtUp: true,
        reorgRewindFrom: rewoundFrom,
        readOnly: true
      };
    }

    const end = cursor + MAX_BLOCKS_PER_BATCH - 1n < safeHead
      ? cursor + MAX_BLOCKS_PER_BATCH - 1n : safeHead;
    const filters = buildBtcBinInitializeFilters(cursor, end);
    const currency0Logs = await fetchLogsAdaptive(filters[0]);
    const currency1Logs = await fetchLogsAdaptive(filters[1]);
    if (!Array.isArray(currency0Logs) || !Array.isArray(currency1Logs) ||
        currency0Logs.length + currency1Logs.length > 10000) {
      throw new Error("BNB RPC returned an invalid or oversized BTC Bin log batch");
    }
    const logs = [...currency0Logs, ...currency1Logs].sort((a, b) => {
      const blockOrder = quantity(a.blockNumber, "log block number") - quantity(b.blockNumber, "log block number");
      if (blockOrder !== 0n) return blockOrder < 0n ? -1 : 1;
      const left = quantity(a.logIndex, "log index");
      const right = quantity(b.logIndex, "log index");
      return left < right ? -1 : left > right ? 1 : 0;
    });

    let indexed = 0;
    for (const log of logs) {
      const decoded = decodeBinInitializeLog(log);
      if (!decoded) continue;
      await tx.unsafe(
        `INSERT INTO bnb_bin_pool_initialize_logs
          (chain_id,manager_address,pool_id,currency0,currency1,hooks,fee,parameters,active_id,block_number,block_hash,transaction_hash,log_index)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (chain_id,manager_address,transaction_hash,log_index) DO UPDATE SET
          pool_id=EXCLUDED.pool_id,currency0=EXCLUDED.currency0,currency1=EXCLUDED.currency1,
          hooks=EXCLUDED.hooks,fee=EXCLUDED.fee,parameters=EXCLUDED.parameters,
          active_id=EXCLUDED.active_id,block_number=EXCLUDED.block_number,block_hash=EXCLUDED.block_hash`,
        [CHAIN_ID_DECIMAL, MANAGER, decoded.poolId, decoded.currency0, decoded.currency1,
          decoded.hooks, decoded.fee, decoded.parameters, decoded.activeId, decoded.blockNumber,
          decoded.blockHash, decoded.transactionHash, decoded.logIndex]
      );
      indexed++;
    }

    const endHash = await blockHashAt(end);
    await tx.unsafe(
      "UPDATE bnb_bin_pool_scan_checkpoints SET next_block=$1,last_scanned_block=$2,last_scanned_block_hash=$3,updated_at=now() WHERE chain_id=$4 AND manager_address=$5",
      [(end + 1n).toString(), end.toString(), endHash, CHAIN_ID_DECIMAL, MANAGER]
    );
    const [count] = await tx.unsafe(
      "SELECT count(*)::text AS indexed_pools FROM bnb_bin_pool_initialize_logs WHERE chain_id=$1 AND manager_address=$2",
      [CHAIN_ID_DECIMAL, MANAGER]
    );

    return {
      network: "bnb-smart-chain-mainnet",
      chainId: 56,
      startBlock: START_BLOCK.toString(),
      safeHead: safeHead.toString(),
      nextBlock: (end + 1n).toString(),
      batch: { fromBlock: cursor.toString(), toBlock: end.toString(), blocks: Number(end - cursor + 1n), btcInitializeLogs: logs.length, btcPoolsIndexed: indexed },
      indexedBtcPools: Number(count.indexed_pools),
      caughtUp: end >= safeHead,
      reorgRewindFrom: rewoundFrom,
      readOnly: true
    };
  });
}

export async function advanceBnbBinPoolIndex() {
  if (localInFlight) return localInFlight;
  localInFlight = scanOnce().finally(() => { localInFlight = null; });
  return localInFlight;
}

export async function getBnbBinPoolIndexStatus() {
  const client = db();
  const rows = await client.unsafe(
    `SELECT c.next_block::text, c.last_scanned_block::text, c.last_scanned_block_hash,
       (SELECT count(*)::text FROM bnb_bin_pool_initialize_logs l
        WHERE l.chain_id=c.chain_id AND l.manager_address=c.manager_address) AS indexed_btc_pools
     FROM bnb_bin_pool_scan_checkpoints c WHERE c.chain_id=$1 AND c.manager_address=$2`,
    [CHAIN_ID_DECIMAL, MANAGER]
  );
  const checkpoint = rows[0] || null;
  return {
    network: "bnb-smart-chain-mainnet",
    chainId: 56,
    manager: MANAGER,
    token: TOKEN,
    startBlock: START_BLOCK.toString(),
    checkpoint,
    scanBatchLimit: Number(MAX_BLOCKS_PER_BATCH),
    safeConfirmations: Number(SAFE_CONFIRMATIONS),
    status: Bun.env.BNB_BIN_INDEXER_ENABLED !== "1" ? "disabled" : workerPaused ? "waiting-for-logs-rpc" : checkpoint ? "indexing" : "not-initialized",
    worker: {
      enabled: Bun.env.BNB_BIN_INDEXER_ENABLED === "1",
      started: workerStarted,
      paused: workerPaused,
      pauseReason: workerPauseReason,
      dedicatedLogsRpcConfigured: Boolean(Bun.env.BNB_MAINNET_LOGS_RPC_URL)
    },
    readOnly: true,
    liquidityVerified: false,
    quoteVerified: false,
    tradingEnabled: false
  };
}

let workerStarted = false;
let workerRunning = false;
let workerPaused = false;
let workerPauseReason = null;
const INITIAL_RATE_LIMIT_BACKOFF_MS = 120000;
const MAX_RATE_LIMIT_BACKOFF_MS = 30 * 60 * 1000;
let workerBackoffMs = INITIAL_RATE_LIMIT_BACKOFF_MS;
let workerNextAttemptAt = 0;

export function isLogsRpcRateLimitedError(error) {
  return /HTTP 429|too many requests|rate limit/i.test(String(error?.message || error || ""));
}

export function isPermanentLogsRpcError(error) {
  const message = String(error?.message || error || "");
  return /HTTP (?:401|403)|minimum eth_getLogs range rejected|Archive requests require|eth_getLogs.{0,40}(?:disabled|not supported)/i.test(message);
}

export function startBnbBinPoolIndexer() {
  if (workerStarted || Bun.env.BNB_BIN_INDEXER_ENABLED !== "1") return;
  workerStarted = true;
  const tick = async () => {
    if (workerRunning || workerPaused || Date.now() < workerNextAttemptAt) return;
    workerRunning = true;
    try {
      const result = await advanceBnbBinPoolIndex();
      workerBackoffMs = INITIAL_RATE_LIMIT_BACKOFF_MS;
      workerNextAttemptAt = 0;
      console.log("BNB Mainnet BTC Bin history indexer batch:", {
        nextBlock: result.nextBlock,
        safeHead: result.safeHead,
        indexedBtcPools: result.indexedBtcPools,
        caughtUp: result.caughtUp,
        batch: result.batch
      });
    } catch (error) {
      const message = error?.message || String(error);
      if (isLogsRpcRateLimitedError(error)) {
        workerNextAttemptAt = Date.now() + workerBackoffMs;
        console.warn("BNB Mainnet BTC Bin indexer rate limited; retrying after backoff:", {
          retryInMs: workerBackoffMs,
          message
        });
        workerBackoffMs = Math.min(workerBackoffMs * 2, MAX_RATE_LIMIT_BACKOFF_MS);
      } else if (isPermanentLogsRpcError(error)) {
        workerPaused = true;
        workerPauseReason = message;
        console.error("BNB Mainnet BTC Bin indexer paused; configure BNB_MAINNET_LOGS_RPC_URL with historical eth_getLogs access:", message);
      } else {
        console.error("BNB Mainnet BTC Bin history indexer failed:", message);
      }
    } finally {
      workerRunning = false;
    }
  };
  void tick();
  setInterval(tick, 5000);
}
