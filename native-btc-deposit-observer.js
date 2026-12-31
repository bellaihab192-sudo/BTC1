import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
// Never fall back to the retired generic node service. The V31 endpoint and
// its exact chain identity must be configured explicitly by the deployment.
const NODE_URL = (Bun.env.BTC_V31_NODE_URL || "").trim().replace(/\/$/, "");
const NODE_TOKEN = Bun.env.BTC_V31_NODE_TOKEN || "";
const NETWORK_ID = "btc-native"; // PostgreSQL registry ID, not the node's chain_id.
const EXPECTED_CHAIN_ID = (Bun.env.BTC_V31_CHAIN_ID || "").trim();
const ASSET_ID = "btc:native";
const GENESIS_HASH = (Bun.env.BTC_V31_GENESIS_HASH || "").trim().toLowerCase();
const POLL_MS = 15000;
const MAX_ORDERS_PER_TICK = 250;

let sql;
let started = false;
let running = false;

function db() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is required for native BTC deposit observation");
  if (!sql) sql = postgres(DATABASE_URL, { max: 2, idle_timeout: 15, connect_timeout: 10 });
  return sql;
}

async function nodeGet(path) {
  const headers = { accept: "application/json" };
  if (NODE_TOKEN) headers["x-token"] = NODE_TOKEN;
  const response = await fetch(NODE_URL + path, { headers, signal: AbortSignal.timeout(12000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error("native BTC node HTTP " + response.status + " at " + path);
  return response.json();
}

function assertV31NodeConfiguration() {
  if (!NODE_URL) throw new Error("BTC_V31_NODE_URL must explicitly identify the deployed V31 node");
  let endpoint;
  try { endpoint = new URL(NODE_URL); } catch { throw new Error("BTC_V31_NODE_URL is invalid"); }
  if (!["http:", "https:"].includes(endpoint.protocol) || !endpoint.hostname) {
    throw new Error("BTC_V31_NODE_URL must be an HTTP(S) V31 endpoint");
  }
  if (!EXPECTED_CHAIN_ID || !/^[A-Za-z0-9:_-]{3,128}$/.test(EXPECTED_CHAIN_ID)) {
    throw new Error("BTC_V31_CHAIN_ID must exactly match the deployed V31 node chain_id");
  }
  if (!/^[0-9a-f]{64}$/.test(GENESIS_HASH)) {
    throw new Error("BTC_V31_GENESIS_HASH must match the deployed V31 genesis_hash");
  }
}

function validTxid(value) { return typeof value === "string" && /^[0-9a-f]{64}$/.test(value); }
function safeInt(value, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid " + label);
  return n;
}

// Read-only scanner for the project's own native BTC Mainnet. It never scans
// Bitcoin Core Mainnet and never signs, broadcasts, credits balances or pays out.
export async function syncNativeBtcDepositsOnce() {
  assertV31NodeConfiguration();
  const client = db();
  const identity = await nodeGet("/api/v1/network/identity");
  if (!identity || identity.chain_id !== EXPECTED_CHAIN_ID || identity.asset_id !== ASSET_ID ||
      identity.symbol !== "BTC" || String(identity.genesis_hash || "").toLowerCase() !== GENESIS_HASH ||
      identity.network_status !== "mainnet_active") {
    throw new Error("native node identity/genesis/readiness is not verified for native BTC Mainnet");
  }
  const orders = await client.unsafe(
    `SELECT id, user_id, source_deposit_address, source_amount_sats::text AS source_amount_sats,
            native_required_confirmations, native_txid, native_output_index,
            native_block_hash, native_block_height, status
       FROM cross_chain_deposit_orders
      WHERE status IN ('awaiting_native_deposit','native_detected','native_confirmed')
      ORDER BY created_at
      LIMIT $1`,
    [MAX_ORDERS_PER_TICK]
  );
  const tip = await nodeGet("/api/v1/node/status");
  const tipHeight = safeInt(tip?.height, "native node tip height");
  if (tip?.network_id !== EXPECTED_CHAIN_ID || !tip?.tip_hash) throw new Error("native node canonical tip is unavailable");

  let detected = 0;
  let confirmed = 0;
  let reorged = 0;
  for (const order of orders) {
    // Re-check every previously confirmed deposit on every poll. A confirmed
    // status is not a payout authorization; a changed/missing canonical tx
    // freezes the order for manual reconciliation.
    if (order.status === "native_confirmed") {
      const prior = await nodeGet("/api/v1/tx?txid=" + encodeURIComponent(order.native_txid || ""));
      const canonical = prior?.status === "confirmed" &&
        String(prior.block_hash || "").toLowerCase() === String(order.native_block_hash || "").toLowerCase() &&
        Number(prior.height) === Number(order.native_block_height);
      const currentConfirmations = canonical ? tipHeight - Number(prior.height) + 1 : 0;
      const requiredPrior = safeInt(order.native_required_confirmations, "required confirmations");
      if (!canonical || currentConfirmations < requiredPrior) {
        await client.begin(async tx => {
          const [locked] = await tx.unsafe(
            "SELECT id,status FROM cross_chain_deposit_orders WHERE id=$1 FOR UPDATE", [order.id]
          );
          if (!locked || locked.status !== "native_confirmed") return;
          await tx.unsafe(
            "UPDATE cross_chain_deposit_orders SET status='reorg_detected',native_confirmations=$1,updated_at=now() WHERE id=$2",
            [currentConfirmations, order.id]
          );
          await tx.unsafe(
            "INSERT INTO cross_chain_deposit_events(deposit_order_id,event_type,event_data) VALUES($1,'reorg_detected',$2::jsonb)",
            [order.id, JSON.stringify({txid:order.native_txid, previous_block_hash:order.native_block_hash,
              previous_block_height:order.native_block_height, observed_status:prior?.status || "missing",
              current_confirmations:currentConfirmations, required:requiredPrior})]
          );
        });
        reorged++;
      } else {
        await client.unsafe(
          "UPDATE cross_chain_deposit_orders SET native_confirmations=$1,updated_at=now() WHERE id=$2 AND status='native_confirmed'",
          [currentConfirmations, order.id]
        );
      }
      continue;
    }
    const address = order.source_deposit_address;
    if (!/^btc[0-9a-f]{64}$/.test(address || "")) continue;
    const history = await nodeGet("/api/v1/wallet/history?address=" + encodeURIComponent(address));
    if (!history || history.network_id !== EXPECTED_CHAIN_ID || history.address !== address || !Array.isArray(history.transactions)) continue;

    for (const item of history.transactions) {
      if (!validTxid(item.txid)) continue;
      const txView = await nodeGet("/api/v1/tx?txid=" + encodeURIComponent(item.txid));
      if (!txView?.transaction || !["pending","confirmed"].includes(txView.status)) continue;
      const outputs = txView.transaction.outputs;
      if (!Array.isArray(outputs)) continue;
      const matches = outputs.map((output, index) => ({ output, index })).filter(({output}) =>
        output?.address === address &&
        (!output.asset_id || output.asset_id === ASSET_ID) &&
        String(output.value) === String(order.source_amount_sats)
      );
      if (matches.length !== 1) continue;
      const { index } = matches[0];
      const txid = item.txid.toLowerCase();
      if (txView.status === "pending") {
        await client.begin(async tx => {
          const [locked] = await tx.unsafe("SELECT id,status,native_txid,native_output_index FROM cross_chain_deposit_orders WHERE id=$1 FOR UPDATE", [order.id]);
          if (!locked || !["awaiting_native_deposit","native_detected"].includes(locked.status)) return;
          if (locked.native_txid && (locked.native_txid !== txid || locked.native_output_index !== index)) return;
          await tx.unsafe(
            "UPDATE cross_chain_deposit_orders SET native_txid=$1,native_output_index=$2,status='native_detected',updated_at=now() WHERE id=$3",
            [txid,index,order.id]
          );
          await tx.unsafe(
            "INSERT INTO cross_chain_deposit_events(deposit_order_id,event_type,event_data) VALUES($1,'native_detected',$2::jsonb)",
            [order.id,JSON.stringify({txid,output_index:index,source:"native-v31-wallet-history",confirmed:false})]
          );
        });
        detected++;
        break;
      }

      const blockHeight = safeInt(txView.height, "native transaction block height");
      const blockHash = String(txView.block_hash || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(blockHash) || blockHeight > tipHeight) continue;
      const confirmations = tipHeight - blockHeight + 1;
      const required = safeInt(order.native_required_confirmations, "required confirmations");
      const isFinal = confirmations >= required;
      await client.begin(async tx => {
        const [locked] = await tx.unsafe("SELECT id,status,native_txid,native_output_index FROM cross_chain_deposit_orders WHERE id=$1 FOR UPDATE", [order.id]);
        if (!locked || !["awaiting_native_deposit","native_detected"].includes(locked.status)) return;
        if (locked.native_txid && (locked.native_txid !== txid || locked.native_output_index !== index)) return;
        const nextStatus = isFinal ? "native_confirmed" : "native_detected";
        await tx.unsafe(
          `UPDATE cross_chain_deposit_orders
              SET native_txid=$1,native_output_index=$2,native_block_hash=$3,native_block_height=$4,
                  native_confirmations=$5,status=$6,updated_at=now()
            WHERE id=$7`,
          [txid,index,blockHash,blockHeight,confirmations,nextStatus,order.id]
        );
        await tx.unsafe(
          "INSERT INTO cross_chain_deposit_events(deposit_order_id,event_type,event_data) VALUES($1,$2,$3::jsonb)",
          [order.id,isFinal ? "native_confirmed" : "native_detected",
            JSON.stringify({txid,output_index:index,block_hash:blockHash,block_height:blockHeight,confirmations,required})]
        );
        // Deliberately stop at native_confirmed. An authenticated explicit
        // user-approval endpoint must enqueue any BNB settlement.
      });
      if (isFinal) confirmed++;
      break;
    }
  }
  return { networkId: NETWORK_ID, chainId: EXPECTED_CHAIN_ID, scannedOrders: orders.length, detected, confirmed, reorged, tipHeight };
}

export function startNativeBtcDepositObserverSync() {
  if (started || Bun.env.NATIVE_BTC_DEPOSIT_OBSERVER_ENABLED !== "true") return;
  started = true;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await syncNativeBtcDepositsOnce(); }
    catch (error) { console.error("Native BTC deposit observer sync failed:", error?.message || String(error)); }
    finally { running = false; }
  };
  void tick();
  setInterval(tick, POLL_MS);
}
