import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { createBitcoinMainnetRpc } from "./bitcoin-mainnet-rpc.js";
import { selectBitcoinMainnetUtxos, validateBitcoinMainnetAddress } from "./bitcoin-mainnet-quote.js";
import { address as btcAddress, networks as btcNetworks } from "bitcoinjs-lib";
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

function database() {
  if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(Bun.env.DATABASE_URL, { max: 2, idle_timeout: 10, connect_timeout: 10 });
  return sql;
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
    if (url.pathname === "/quote") {\n      if (req.method !== "POST") return Response.json({ error: "POST required" }, { status: 405 });\n      if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });\n      try {\n        const length = Number(req.headers.get("content-length") || 0);\n        if (length > 4096) return Response.json({ error: "request too large" }, { status: 413 });\n        const rawBody = await req.text();\n        if (rawBody.length > 4096) return Response.json({ error: "request too large" }, { status: 413 });\n        const body = JSON.parse(rawBody);\n        if (!body || Object.keys(body).some(k => !["network","destination","amountSats"].includes(k)) ||\n            body.network !== "bitcoin-mainnet") {\n          return Response.json({ error: "Only Bitcoin Mainnet destination and amount are accepted" }, { status: 400 });\n        }\n        const destinationScript = validateBitcoinMainnetAddress(body.destination);\n        const amountSats = body.amountSats;\n        if (typeof amountSats !== "string" || !/^[1-9][0-9]{0,15}$/.test(amountSats)) {\n          return Response.json({ error: "amountSats must be a positive integer satoshi string" }, { status: 400 });\n        }\n        const rpc = createBitcoinMainnetRpc({ env: Bun.env });\n        const fee = await rpc.estimateFee(6);\n        const utxos = await rpc.listTreasuryUtxos(1);\n        const allowlist = JSON.parse(Bun.env.BITCOIN_MAINNET_TREASURY_ADDRESSES || "[]");\n        if (!allowlist.length) throw new Error("Bitcoin Mainnet treasury change address is not configured");\n        const changeScript = btcAddress.toOutputScript(allowlist[0], btcNetworks.bitcoin).toString("hex");\n        const selection = selectBitcoinMainnetUtxos({\n          utxos, amountSats, feeRateSatVbyte: Number(fee.satPerVbyte), destinationScript, changeScript\n        });\n        return Response.json({\n          quoteId: randomUUID(), network: "bitcoin-mainnet", destination: body.destination,\n          amountSats: selection.amountSats, feeSats: selection.feeSats,\n          feeRateSatVbyte: selection.feeRateSatVbyte, estimatedVbytes: selection.estimatedVbytes,\n          changeSats: selection.changeSats, totalInputSats: selection.totalInputSats,\n          selectedOutpoints: selection.inputs.map(x => ({ txid:x.txid, vout:x.vout, satoshis:x.satoshis, confirmations:x.confirmations })),\n          quoteExpiresAt: new Date(Date.now() + 60_000).toISOString(),\n          requiresFreshOutpointCheck: true, reservationCreated: false,\n          signingEnabled: false, broadcastEnabled: false,\n          notice: "Indicative quote only. No UTXO or user balance has been reserved; no transaction has been signed or broadcast."\n        }, { headers: { "cache-control": "no-store" } });\n      } catch (error) {\n        return Response.json({ error: error?.message || "Bitcoin Mainnet quote unavailable", signingEnabled:false, broadcastEnabled:false }, { status: 422, headers: { "cache-control":"no-store" } });\n      }\n    }\n    if (req.method !== "GET") return Response.json({ error: "GET required" }, { status: 405 });
    if (url.pathname === "/health") {
      return Response.json({
        ok: true,
        service: "btc-withdrawal-worker",
        role: "queue-observer",
        network: WITHDRAWAL_NETWORK,
        withdrawalExecutionReady: false,
        signingEnabled: false,
        broadcastEnabled: false
      }, { headers: { "cache-control": "no-store" } });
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
