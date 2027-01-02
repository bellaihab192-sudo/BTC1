import postgres from "postgres";

const CHAIN_ID = "0x38";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const POLL_MS = 15000;
let sqlClient;
let running = false;
let started = false;

function fail(message) { throw new Error(message); }
function isAddress(value) { return typeof value === "string" && /^0x[0-9a-f]{40}$/i.test(value); }
function normalizeHash(value) { return typeof value === "string" ? value.toLowerCase() : ""; }
function parseHex(value, label) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) fail("invalid BNB RPC " + label);
  return BigInt(value);
}
function addressTopic(value) {
  if (!isAddress(value)) fail("invalid BNB address in transfer evidence");
  return "0x" + value.slice(2).toLowerCase().padStart(64, "0");
}
function logIndexOf(log) {
  const n = Number(parseHex(log.logIndex, "log index"));
  if (!Number.isSafeInteger(n) || n < 0) fail("invalid BNB transfer log index");
  return n;
}

/** Return audited transition steps for fresh canonical evidence. */
export function bnbReverseDepositTransitionSteps(currentStatus, nextStatus, blockChanged = false) {
  const allowed = new Set(["awaiting_source_deposit","source_detected","source_confirmed","reorged"]);
  if (!allowed.has(currentStatus) || !["source_detected","source_confirmed"].includes(nextStatus)) return [];
  const needsReorg = (blockChanged && ["source_detected","source_confirmed"].includes(currentStatus)) ||
    (currentStatus === "source_confirmed" && nextStatus === "source_detected");
  return needsReorg && currentStatus !== "reorged" ? ["reorged", nextStatus] : [nextStatus];
}

async function recordBnbReverseReorg(db, order) {
  return db.begin(async tx => {
    const [locked] = await tx`SELECT id,status,source_tx_hash,source_block_hash FROM bnb_to_native_btc_orders WHERE id=${order.id} FOR UPDATE`;
    if (!locked || locked.source_tx_hash?.toLowerCase() !== String(order.source_tx_hash).toLowerCase()) return false;
    if (!["source_detected","source_confirmed"].includes(locked.status)) return false;
    await tx`UPDATE bnb_to_native_btc_orders SET status='reorged',source_confirmations=0,updated_at=now() WHERE id=${order.id}`;
    return true;
  });
}

/**
 * Verify one BNB Mainnet transaction against its receipt, canonical block,
 * registry identity and exact native/ERC-20 transfer evidence.
 * Returns evidence only; it never credits balances or releases native BTC.
 */
export function verifyBnbReverseDepositEvidence({ order, asset, receipt, transaction, canonicalBlock, headBlock }) {
  if (!order || !asset || !receipt || !transaction || !canonicalBlock) fail("incomplete BNB deposit evidence");
  if (Number(order.source_chain_id) !== 56 || Number(asset.chain_id) !== 56) fail("source network is not BNB Mainnet chain 56");
  if (asset.symbol !== order.source_asset_symbol || Number(asset.decimals) !== Number(order.source_decimals)) fail("BNB source asset registry identity mismatch");
  if (normalizeHash(asset.token_address) !== normalizeHash(order.source_token_address)) fail("BNB source contract does not match the verified asset registry");
  if (asset.verification_status !== "verified") fail("BNB source asset is not verified");
  if (!isAddress(order.source_custody_address)) fail("invalid BNB custody address");
  const txHash = normalizeHash(order.source_tx_hash);
  if (!/^0x[0-9a-f]{64}$/.test(txHash) || normalizeHash(receipt.transactionHash) !== txHash || normalizeHash(transaction.hash) !== txHash) fail("BNB transaction hash mismatch");
  if (parseHex(transaction.chainId, "transaction chain ID") !== 56n) fail("BNB transaction chain ID is not 56");
  if (parseHex(receipt.status, "receipt status") !== 1n) fail("BNB transaction receipt is not successful");
  const blockNumber = parseHex(receipt.blockNumber, "receipt block number");
  const blockHash = normalizeHash(receipt.blockHash);
  if (parseHex(transaction.blockNumber, "transaction block number") !== blockNumber ||
      normalizeHash(transaction.blockHash) !== blockHash) fail("BNB transaction mined block does not match its receipt");
  if (!/^0x[0-9a-f]{64}$/.test(blockHash) || normalizeHash(canonicalBlock.hash) !== blockHash ||
      parseHex(canonicalBlock.number, "canonical block number") !== blockNumber) fail("BNB transaction is not in the canonical block");
  const head = BigInt(headBlock);
  if (head < blockNumber) fail("BNB head is behind the transaction block");
  const confirmations = Number(head - blockNumber + 1n);
  const required = Number(order.source_required_confirmations);
  if (!Number.isSafeInteger(required) || required < 1) fail("invalid required BNB confirmation count");

  const custody = order.source_custody_address.toLowerCase();
  const transactionSender = String(transaction.from || "").toLowerCase();
  if (!isAddress(transactionSender)) fail("BNB transaction sender is invalid");
  if (order.source_asset_symbol === "BNB" && order.source_sender_address &&
      transactionSender !== String(order.source_sender_address).toLowerCase()) fail("BNB sender does not match the submitted sender");

  let sender = transactionSender;
  let amount;
  let eventIndex;
  if (order.source_asset_symbol === "BNB") {
    if (normalizeHash(transaction.to) !== custody) fail("native BNB transfer recipient does not match custody address");
    if (transaction.input && normalizeHash(transaction.input) !== "0x") fail("native BNB deposit must be a direct transfer without contract calldata");
    amount = parseHex(transaction.value, "native transfer value");
    eventIndex = 0;
  } else {
    if (normalizeHash(transaction.to) !== normalizeHash(order.source_token_address)) fail("BNB transaction did not call the registered token contract");
    const matches = (receipt.logs || []).filter(log =>
      normalizeHash(log.address) === normalizeHash(order.source_token_address) &&
      Array.isArray(log.topics) && normalizeHash(log.topics[0]) === TRANSFER_TOPIC &&
      normalizeHash(log.topics[2]) === addressTopic(custody)
    );
    if (matches.length !== 1) fail("expected exactly one matching ERC-20 Transfer event to custody");
    const log = matches[0];
    const senderTopic = normalizeHash(log.topics[1]);
    if (!/^0x0{24}[0-9a-f]{40}$/.test(senderTopic)) fail("ERC-20 Transfer sender topic is not canonically padded");
    const logSender = "0x" + senderTopic.slice(-40);
    if (!isAddress(logSender) || (order.source_sender_address && logSender !== String(order.source_sender_address).toLowerCase())) fail("ERC-20 transfer sender does not match the submitted sender");
    // For ERC-20, the Transfer event identifies the token sender; transaction.from may be a relayer/router.
    sender = logSender;
    if (typeof log.data !== "string" || !/^0x[0-9a-f]{64}$/i.test(log.data)) fail("ERC-20 Transfer amount must be one canonical uint256 word");
    amount = parseHex(log.data, "ERC-20 transfer amount");
    eventIndex = logIndexOf(log);
    if (order.source_event_index !== null && order.source_event_index !== undefined &&
        Number(order.source_event_index) !== eventIndex) fail("BNB Transfer event index does not match the submitted evidence");
  }
  const minAmount = BigInt(String(order.min_source_amount_base_units));
  const quotedAmount = BigInt(String(order.source_amount_base_units));
  if (amount < minAmount || amount > quotedAmount) fail("BNB transfer amount is outside the quoted amount bounds");

  return {
    transactionHash: txHash,
    eventIndex,
    sender,
    blockNumber: blockNumber.toString(),
    blockHash,
    amountBaseUnits: amount.toString(),
    confirmations,
    requiredConfirmations: required,
    final: confirmations >= required
  };
}

function getDb() {
  const url = Bun.env.DATABASE_URL || "";
  if (!url) fail("DATABASE_URL is required for BNB reverse deposit observation");
  if (!sqlClient) sqlClient = postgres(url, { max: 2, idle_timeout: 15, connect_timeout: 10 });
  return sqlClient;
}

export function resolveBnbFallbackRpcUrl(env = Bun.env) {
  return env.BNB_MAINNET_RPC_FALLBACK_URL || env.BNB_MAINNET_LOGS_RPC_URL || "";
}

export function createBnbMainnetRpc({ rpcUrl = Bun.env.BNB_MAINNET_RPC_URL || "", fallbackRpcUrl = resolveBnbFallbackRpcUrl(), fetchImpl = fetch } = {}) {
  const endpoints = [...new Set([rpcUrl, fallbackRpcUrl].filter(Boolean))];
  if (!endpoints.length || endpoints.some(url => typeof url !== "string" || !/^https:\/\//i.test(url))) {
    fail("BNB Mainnet RPC endpoints must use HTTPS");
  }
  const validated = new Set();
  const requestIds = new Map(endpoints.map(url => [url, 0]));
  async function request(url, method, params) {
    const requestId = requestIds.get(url) + 1;
    requestIds.set(url, requestId);
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const payload = await response.json();
    if (payload?.id !== requestId || payload?.error || !Object.hasOwn(payload || {}, "result")) {
      throw new Error("invalid JSON-RPC response");
    }
    return payload.result;
  }
  return async (method, params = []) => {
    const failures = [];
    for (const endpoint of endpoints) {
      try {
        if (!validated.has(endpoint)) {
          const chainId = String(await request(endpoint, "eth_chainId", [])).toLowerCase();
          if (chainId !== CHAIN_ID) throw new Error("wrong chain ID");
          validated.add(endpoint);
        }
        return await request(endpoint, method, params);
      } catch (error) {
        failures.push(error?.message || "RPC request failed");
      }
    }
    fail("all configured BNB Mainnet RPC endpoints failed validation or request: " + failures.join("; "));
  };
}

export async function syncBnbReverseDepositsOnce({ db = getDb(), rpcUrl = Bun.env.BNB_MAINNET_RPC_URL || "", fallbackRpcUrl = resolveBnbFallbackRpcUrl(), fetchImpl = fetch } = {}) {
  const rpc = createBnbMainnetRpc({ rpcUrl, fallbackRpcUrl, fetchImpl });
  if (String(await rpc("eth_chainId", [])).toLowerCase() !== CHAIN_ID) fail("configured RPC is not BNB Smart Chain Mainnet (chain ID 56)");
  const head = parseHex(await rpc("eth_blockNumber", []), "head block");
  const orders = await db`
    SELECT o.*, a.chain_id AS asset_chain_id, a.symbol AS asset_symbol,
           a.token_address AS asset_token_address, a.decimals AS asset_decimals,
           a.verification_status AS asset_verification_status
      FROM bnb_to_native_btc_orders o
      JOIN bnb_mainnet_assets a ON a.symbol=o.source_asset_symbol
     WHERE o.source_tx_hash IS NOT NULL
       AND o.status IN ('awaiting_source_deposit','source_detected','source_confirmed','reorged')
     ORDER BY o.created_at
     LIMIT 100
  `;
  let detected=0, confirmed=0, reorged=0, unchanged=0;
  for (const order of orders) {
    const receipt = await rpc("eth_getTransactionReceipt", [order.source_tx_hash]);
    if (!receipt) {
      if (order.status === "source_detected" || order.status === "source_confirmed") {
        if (await recordBnbReverseReorg(db, order)) reorged++;
      } else if (order.status === "awaiting_source_deposit") {
        const pendingTransaction = await rpc("eth_getTransactionByHash", [order.source_tx_hash]);
        if (!pendingTransaction && new Date(order.quote_expires_at).getTime() <= Date.now()) {
          await db`UPDATE bnb_to_native_btc_orders SET status='expired',updated_at=now() WHERE id=${order.id} AND status='awaiting_source_deposit' AND source_tx_hash=${order.source_tx_hash}`;
          unchanged++;
        } else unchanged++;
      } else unchanged++;
      continue;
    }
    const transaction = await rpc("eth_getTransactionByHash", [order.source_tx_hash]);
    const blockNumber = parseHex(receipt.blockNumber, "receipt block number");
    const canonicalBlock = await rpc("eth_getBlockByNumber", ["0x" + blockNumber.toString(16), false]);
    const canonicalMismatch = !canonicalBlock ||
      normalizeHash(canonicalBlock.hash) !== normalizeHash(receipt.blockHash) ||
      parseHex(canonicalBlock.number, "canonical block number") !== blockNumber;
    if (canonicalMismatch) {
      if (order.status === "source_detected" || order.status === "source_confirmed") {
        if (await recordBnbReverseReorg(db, order)) reorged++;
      } else {
        unchanged++;
      }
      continue;
    }
    let evidence;
    try {
      evidence = verifyBnbReverseDepositEvidence({
        order: { ...order, source_chain_id: order.source_chain_id, source_asset_symbol: order.source_asset_symbol },
        asset: { chain_id: order.asset_chain_id, symbol: order.asset_symbol, token_address: order.asset_token_address, decimals: order.asset_decimals, verification_status: order.asset_verification_status },
        receipt, transaction, canonicalBlock, headBlock: head.toString()
      });
    } catch (error) {
      console.error("BNB reverse deposit evidence rejected for order", order.id, error?.message || error);
      unchanged++;
      continue;
    }
    const nextStatus = evidence.final ? "source_confirmed" : "source_detected";
    await db.begin(async tx => {
      const [locked] = await tx`SELECT id,status,source_tx_hash,source_block_hash FROM bnb_to_native_btc_orders WHERE id=${order.id} FOR UPDATE`;
      if (!locked || locked.source_tx_hash?.toLowerCase() !== evidence.transactionHash) return;
      if (!["awaiting_source_deposit","source_detected","source_confirmed","reorged"].includes(locked.status)) return;
      const steps = bnbReverseDepositTransitionSteps(
        locked.status,
        nextStatus,
        Boolean(locked.source_block_hash && locked.source_block_hash.toLowerCase() !== evidence.blockHash)
      );
      if (!steps.length) return;
      for (const status of steps) {
        if (status === "reorged") {
          await tx`UPDATE bnb_to_native_btc_orders SET status='reorged',source_confirmations=0,updated_at=now() WHERE id=${order.id}`;
        } else {
          await tx`
            UPDATE bnb_to_native_btc_orders
               SET source_sender_address=${evidence.sender},source_event_index=${evidence.eventIndex},
                   source_observed_amount_base_units=${evidence.amountBaseUnits},
                   source_block_number=${evidence.blockNumber},source_block_hash=${evidence.blockHash},
                   source_confirmations=${evidence.confirmations},status=${status},updated_at=now()
             WHERE id=${order.id}
          `;
        }
      }
    });
    if (evidence.final) confirmed++; else detected++;
  }
  return { chainId:56, headBlock:head.toString(), scannedOrders:orders.length, detected, confirmed, reorged, unchanged, settlementEnabled:false };
}

export function startBnbReverseDepositObserver({ intervalMs = POLL_MS } = {}) {
  if (started) return;
  started = true;
  const tick = async () => {
    if (running) return;
    running = true;
    try { console.log("BNB reverse deposit observation:", await syncBnbReverseDepositsOnce()); }
    catch (error) { console.error("BNB reverse deposit observer error:", error?.message || error); }
    finally { running = false; }
  };
  void tick();
  setInterval(tick, intervalMs);
}
