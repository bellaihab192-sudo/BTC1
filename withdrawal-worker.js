import postgres from "postgres";
import { createBitcoinCoreMainnetObserver } from "./bitcoin-core-mainnet-observer.js";
import { readWorkerPolicy, assertSafePolicy, isSafeMainnetNetworkConfiguration, WITHDRAWAL_NETWORK, WITHDRAWAL_ASSET } from "./withdrawal-worker-policy.js";

const PORT = Number(Bun.env.PORT || 8082);
const POLL_MS = Math.max(5000, Math.min(60000, Number(Bun.env.WITHDRAWAL_POLL_MS) || 15000));
const STATUS_TOKEN = Bun.env.WITHDRAWAL_WORKER_STATUS_TOKEN || "";
const policy = readWorkerPolicy(Bun.env);
assertSafePolicy(policy);

let sql;
let lastCheck = null;
let lastError = null;
let checking = false;
let bitcoinObserver = null;
let bitcoinNodeStatus = {
  configured: false,
  observerReady: false,
  signingEnabled: false,
  broadcastEnabled: false,
  lastError: null
};

if (Bun.env.BITCOIN_CORE_RPC_URL && Bun.env.BITCOIN_CORE_RPC_USER && Bun.env.BITCOIN_CORE_RPC_PASSWORD) {
  try {
    bitcoinObserver = createBitcoinCoreMainnetObserver({
      url: Bun.env.BITCOIN_CORE_RPC_URL,
      username: Bun.env.BITCOIN_CORE_RPC_USER,
      password: Bun.env.BITCOIN_CORE_RPC_PASSWORD
    });
    bitcoinNodeStatus.configured = true;
  } catch (error) {
    bitcoinNodeStatus.lastError = error?.message || String(error);
  }
}

async function inspectBitcoinNode() {
  if (!bitcoinObserver) {
    bitcoinNodeStatus = {
      configured: false, observerReady: false,
      signingEnabled: false, broadcastEnabled: false,
      lastError: "Bitcoin Core RPC is not configured"
    };
    return bitcoinNodeStatus;
  }
  try {
    const state = await bitcoinObserver.inspectMainnet();
    bitcoinNodeStatus = { configured: true, ...state, lastError: null };
  } catch (error) {
    bitcoinNodeStatus = {
      configured: true, observerReady: false,
      signingEnabled: false, broadcastEnabled: false,
      lastError: error?.message || String(error)
    };
  }
  return bitcoinNodeStatus;
}

function database() {
  if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(Bun.env.DATABASE_URL, { max: 2, idle_timeout: 10, connect_timeout: 10 });
  return sql;
}

async function pollTrackedTransactions() {
  if (!bitcoinObserver) return { observerReady: false, tracked: 0, updated: 0 };
  const node = await bitcoinObserver.inspectMainnet();
  const client = database();
  const [schema] = await client`
    SELECT to_regclass('public.mainnet_withdrawal_chain_transactions') IS NOT NULL AS tx_table,
      to_regclass('public.mainnet_withdrawal_chain_observations') IS NOT NULL AS observations_table
  `;
  if (!schema?.tx_table || !schema?.observations_table) {
    throw new Error("Mainnet withdrawal chain-tracking migrations are not installed");
  }
  const tracked = await client`
    SELECT id::text, txid, state, block_hash
    FROM mainnet_withdrawal_chain_transactions
    WHERE network_id = ${WITHDRAWAL_NETWORK}
    ORDER BY last_observed_at ASC NULLS FIRST
    LIMIT 100
  `;
  let updated = 0;
  for (const row of tracked) {
    const previousBlockHash = row.block_hash ? String(row.block_hash).trim() : null;
    const observation = await bitcoinObserver.inspectTransaction(
      row.txid, previousBlockHash, row.state
    );
    const confirmations = Math.max(0, observation.confirmations);
    const blockHash = confirmations > 0 ? observation.blockHash : null;
    const blockHeight = confirmations > 0 ? observation.blockHeight : null;
    await client.begin(async tx => {
      await tx`
        UPDATE mainnet_withdrawal_chain_transactions
        SET state = ${observation.state},
            confirmations = ${confirmations},
            in_mempool = ${observation.inMempool},
            block_hash = ${blockHash},
            block_height = ${blockHeight},
            last_observed_at = now(),
            updated_at = now()
        WHERE id = ${row.id}::uuid
      `;
      await tx`
        INSERT INTO mainnet_withdrawal_chain_observations
          (chain_transaction_id, block_hash, block_height, confirmations, in_mempool, chain_tip_height)
        VALUES
          (${row.id}::uuid, ${blockHash}, ${blockHeight}, ${confirmations},
           ${observation.inMempool}, ${node.blockHeight})
      `;
    });
    updated += 1;
  }
  return { observerReady: true, chainTipHeight: node.blockHeight, tracked: tracked.length, updated };
}

async function inspectQueue() {
  // Never report a successful empty result when the first inspection is still in flight.
  // Concurrent callers receive a fail-closed response until a complete snapshot exists.
  if (checking) {
    if (lastCheck) return lastCheck;
    throw new Error("queue inspection already in progress");
  }
  checking = true;
  try {
    const client = database();
    const [schema] = await client`
      SELECT
        to_regclass('public.multichain_withdrawal_requests') IS NOT NULL AS queue_exists,
        to_regclass('public.exchange_networks') IS NOT NULL AS networks_exist
    `;
    if (!schema?.queue_exists || !schema?.networks_exist) {
      throw new Error("withdrawal queue schema is not installed");
    }
    const [network] = await client`
      SELECT id, family, chain_id, native_asset_id, confirmations_required,
        withdrawal_enabled, bridge_enabled
      FROM exchange_networks
      WHERE id = ${WITHDRAWAL_NETWORK}
      LIMIT 1
    `;
    if (!isSafeMainnetNetworkConfiguration(network)) {
      throw new Error("Bitcoin Mainnet network registry is missing or unsafe");
    }
    const [countResult] = await client`
      SELECT COUNT(*)::text AS approved_queue_count
      FROM multichain_withdrawal_requests
      WHERE network_id = ${WITHDRAWAL_NETWORK}
        AND asset_id = ${WITHDRAWAL_ASSET}
        AND status = 'approved'
    `;
    const rows = await client`
      SELECT id::text, asset_id, network_id, status,
        amount_base_units::text AS amount_base_units,
        fee_base_units::text AS fee_base_units,
        created_at
      FROM multichain_withdrawal_requests
      WHERE network_id = ${WITHDRAWAL_NETWORK}
        AND asset_id = ${WITHDRAWAL_ASSET}
        AND status = 'approved'
      ORDER BY created_at ASC
      LIMIT 100
    `;
    lastCheck = {
      network: WITHDRAWAL_NETWORK,
      asset: WITHDRAWAL_ASSET,
      // This process only inspects the database queue; it is not a chain observer
      // and is never ready to execute payouts in this release.
      ready: true,
      queueInspectionReady: true,
      observerReady: false,
      withdrawalExecutionReady: false,
      networkConfigured: Boolean(network),
      networkConfigurationValid: isSafeMainnetNetworkConfiguration(network),
      requiredConfirmations: Number(network.confirmations_required),
      withdrawalsEnabledInDatabase: network?.withdrawal_enabled === true,
      approvedQueueCount: Number(countResult?.approved_queue_count || 0),
      returnedQueueRows: rows.length,
      queue: rows.map(row => ({
        id: row.id,
        status: row.status,
        amountBaseUnits: row.amount_base_units,
        feeBaseUnits: row.fee_base_units,
        createdAt: row.created_at
      })),
      workerMode: policy.workerEnabled ? "queue-observer" : "safe-idle",
      signingEnabled: false,
      broadcastEnabled: false,
      payoutsEnabled: false,
      checkedAt: new Date().toISOString()
    };
    lastError = null;
    return lastCheck;
  } catch (error) {
    lastError = error?.message || String(error);
    throw error;
  } finally {
    checking = false;
  }
}

function authorized(req) {
  if (!STATUS_TOKEN) return false;
  return (req.headers.get("authorization") || "") === "Bearer " + STATUS_TOKEN;
}

Bun.serve({
  hostname: "0.0.0.0",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.method !== "GET") return Response.json({ error: "GET required" }, { status: 405 });
    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "btc-withdrawal-worker",
        role: "queue-observer",
        network: WITHDRAWAL_NETWORK,
        withdrawalExecutionReady: false,
        bitcoinCoreObserverConfigured: bitcoinNodeStatus.configured,
        bitcoinCoreObserverReady: bitcoinNodeStatus.observerReady,
        signingEnabled: false,
        broadcastEnabled: false
      }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/bitcoin-node-status") {
      if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
      const state = await inspectBitcoinNode();
      return Response.json(state, {
        status: state.observerReady ? 200 : 503,
        headers: { "cache-control": "no-store" }
      });
    }
    if (url.pathname === "/ready" || url.pathname === "/queue") {
      if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
      try {
        const state = await inspectQueue();
        return Response.json(state, { headers: { "cache-control": "no-store" } });
      } catch {
        return Response.json({
          ready: false,
          network: WITHDRAWAL_NETWORK,
          signingEnabled: false,
          broadcastEnabled: false,
          error: lastError || "queue inspection unavailable"
        }, { status: 503, headers: { "cache-control": "no-store" } });
      }
    }
    return Response.json({ error: "not found" }, { status: 404 });
  }
});

console.log(JSON.stringify({
  service: "btc-withdrawal-worker",
  network: WITHDRAWAL_NETWORK,
  asset: WITHDRAWAL_ASSET,
  workerEnabled: policy.workerEnabled,
  mode: policy.workerEnabled ? "queue-observer" : "safe-idle",
  signingEnabled: false,
  broadcastEnabled: false
}));

if (policy.workerEnabled) {
  const poll = async () => {
    try {
      const state = await inspectQueue();
      console.log(JSON.stringify({
        event: "mainnet_withdrawal_queue_checked",
        network: WITHDRAWAL_NETWORK,
        approvedQueueCount: state.approvedQueueCount,
        signingEnabled: false,
        broadcastEnabled: false
      }));
    } catch (error) {
      console.error("Mainnet withdrawal queue inspection failed:", error?.message || String(error));
    }
  };
  await poll();
  setInterval(poll, POLL_MS);
}

if (bitcoinObserver) {
  const inspectNode = async () => {
    const state = await inspectBitcoinNode();
    let tracking = null;
    if (state.observerReady) {
      try {
        tracking = await pollTrackedTransactions();
      } catch (error) {
        tracking = { error: error?.message || String(error) };
      }
    }
    console.log(JSON.stringify({
      event: "bitcoin_core_mainnet_observer_check",
      observerReady: state.observerReady,
      blockHeight: state.blockHeight ?? null,
      transactionTracking: tracking,
      signingEnabled: false,
      broadcastEnabled: false,
      error: state.lastError
    }));
  };
  await inspectNode();
  setInterval(inspectNode, POLL_MS);
}
