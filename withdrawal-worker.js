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
    if (url.pathname === "/quote") {
      if (req.method !== "POST") return Response.json({ error: "POST required" }, { status: 405 });
      if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
      try {
        const length = Number(req.headers.get("content-length") || 0);
        if (length > 4096) return Response.json({ error: "request too large" }, { status: 413 });
        const rawBody = await req.text();
        if (rawBody.length > 4096) return Response.json({ error: "request too large" }, { status: 413 });
        const body = JSON.parse(rawBody);
        if (!body || Object.keys(body).some(k => !["network","requestId","destination","amountSats"].includes(k)) ||
            body.network !== "bitcoin-mainnet" || !/^[0-9a-f-]{36}$/i.test(body.requestId || "")) {
          return Response.json({ error: "Only Bitcoin Mainnet destination and amount are accepted" }, { status: 400 });
        }
        const destinationScript = validateBitcoinMainnetAddress(body.destination);
        const client = database();
        const [request] = await client`
          SELECT w.id::text, w.destination_address, w.amount_base_units::text,
                 w.fee_base_units::text, w.status, e.status AS execution_status
            FROM multichain_withdrawal_requests w
            JOIN bitcoin_mainnet_withdrawal_executions e ON e.withdrawal_id=w.id
            AND e.status='approved'
            JOIN bitcoin_mainnet_withdrawal_utxo_reservations r ON r.withdrawal_id=w.id AND r.status='reserved'
           WHERE w.id=${body.requestId}::uuid AND w.network_id='bitcoin-mainnet'
             AND w.asset_id='btc-native'
        `;
        if (!request || request.status !== "approved" || request.execution_status !== "approved" || request.destination_address !== body.destination || request.amount_base_units !== body.amountSats) {
          throw new Error("approved withdrawal and canonical atomic reservations do not match quote");
        }
        const amountSats = body.amountSats;
        if (typeof amountSats !== "string" || !/^[1-9][0-9]{0,15}$/.test(amountSats)) {
          return Response.json({ error: "amountSats must be a positive integer satoshi string" }, { status: 400 });
        }
        const rpc = createBitcoinMainnetRpc({ env: Bun.env });
        const fee = await rpc.estimateFee(6);
        const reservedInputs = await client`
          SELECT txid, output_index, amount_satoshis::text
            FROM bitcoin_mainnet_withdrawal_utxo_reservations
           WHERE withdrawal_id=${body.requestId}::uuid AND status='reserved'
           ORDER BY txid, output_index
        `;
        if (!reservedInputs.length) throw new Error("atomic approval has no reserved Bitcoin Mainnet inputs");
        const reservedOutpoints = new Map(reservedInputs.map(x => [x.txid + ":" + Number(x.output_index), x.amount_satoshis]));
        const liveUtxos = await rpc.listTreasuryUtxos(1);
        const utxos = liveUtxos.filter(x => reservedOutpoints.get(x.txid + ":" + x.vout) === x.satoshis);
        if (utxos.length !== reservedInputs.length) throw new Error("database-reserved inputs do not match live unspent Bitcoin Core outputs");
        const allowlist = JSON.parse(Bun.env.BITCOIN_MAINNET_TREASURY_ADDRESSES || "[]");
        if (!allowlist.length) throw new Error("Bitcoin Mainnet treasury change address is not configured");
        const changeScript = btcAddress.toOutputScript(allowlist[0], btcNetworks.bitcoin).toString("hex");
        const selection = selectBitcoinMainnetUtxos({
          utxos, amountSats, feeRateSatVbyte: Number(fee.satPerVbyte), destinationScript, changeScript
        });
        if (selection.inputs.length !== reservedInputs.length) throw new Error("quote must spend every UTXO locked by atomic approval; partial use would corrupt reserve accounting");
        if (request.fee_base_units !== selection.feeSats) throw new Error("approved withdrawal fee does not match current Bitcoin Core quote; request must be re-approved with the displayed fee");
        const quoteId = randomUUID();
        const quoteExpiresAt = new Date(Date.now() + 60_000);
        const selectedOutpoints = selection.inputs.map(x => ({ txid:x.txid, vout:x.vout, satoshis:x.satoshis }));
        await client`
          INSERT INTO bitcoin_mainnet_withdrawal_quotes
            (id, withdrawal_request_id, destination_address, amount_satoshis,
             fee_satoshis, total_input_satoshis, fee_rate_sat_vbyte,
             estimated_vbytes, selected_outpoints, expires_at)
          VALUES (${quoteId}::uuid, ${body.requestId}::uuid, ${body.destination},
            ${selection.amountSats}::numeric, ${selection.feeSats}::numeric,
            ${selection.totalInputSats}::numeric, ${selection.feeRateSatVbyte}::numeric,
            ${selection.estimatedVbytes}::integer, ${JSON.stringify(selectedOutpoints)}::jsonb,
            ${quoteExpiresAt.toISOString()}::timestamptz)
        `;
        return Response.json({
          quoteId, requestId: body.requestId, network: "bitcoin-mainnet", destination: body.destination,
          amountSats: selection.amountSats, feeSats: selection.feeSats,
          feeRateSatVbyte: selection.feeRateSatVbyte, estimatedVbytes: selection.estimatedVbytes,
          changeSats: selection.changeSats, totalInputSats: selection.totalInputSats,
          selectedOutpoints: selection.inputs.map(x => ({ txid:x.txid, vout:x.vout, satoshis:x.satoshis, confirmations:x.confirmations })),
          quoteExpiresAt: quoteExpiresAt.toISOString(),
          requiresFreshOutpointCheck: true, reservationCreated: false,
          canonicalReservationsAlreadyHeld: true,
          signingEnabled: false, broadcastEnabled: false,
          notice: "The approval transaction already holds the user balance and treasury UTXOs atomically. This quote creates no additional reservation. No transaction has been signed or broadcast."
        }, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        return Response.json({ error: error?.message || "Bitcoin Mainnet quote unavailable", signingEnabled:false, broadcastEnabled:false }, { status: 422, headers: { "cache-control":"no-store" } });
      }
    }
    if (url.pathname === "/reserve") {
      if (req.method !== "POST") return Response.json({ error: "POST required" }, { status: 405 });
      if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
      try {
        const rawBody = await req.text();
        if (rawBody.length > 8192) return Response.json({ error: "request too large" }, { status: 413 });
        const body = JSON.parse(rawBody);
        const allowed = ["requestId","quoteId","destination","amountSats","feeSats","totalInputSats","feeRateSatVbyte","estimatedVbytes","quoteExpiresAt","selectedOutpoints"];
        if (!body || Object.keys(body).some(k => !allowed.includes(k)) || !/^[0-9a-f-]{36}$/i.test(body.requestId || "") || !/^[0-9a-f-]{36}$/i.test(body.quoteId || "") || !Array.isArray(body.selectedOutpoints) || body.selectedOutpoints.length < 1 || body.selectedOutpoints.length > 100) return Response.json({ error: "invalid reservation request" }, { status: 400 });
        const expiresAt = new Date(body.quoteExpiresAt);
        if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now() || expiresAt.getTime() > Date.now() + 120_000) return Response.json({ error: "quote expired or expiry is invalid" }, { status: 409 });
        if (typeof body.amountSats !== "string" || !/^[1-9][0-9]{0,15}$/.test(body.amountSats) || typeof body.feeSats !== "string" || !/^[0-9]{1,15}$/.test(body.feeSats) || typeof body.totalInputSats !== "string" || !/^[1-9][0-9]{0,15}$/.test(body.totalInputSats) || !Number.isInteger(body.estimatedVbytes) || body.estimatedVbytes < 1 || !Number.isFinite(Number(body.feeRateSatVbyte)) || Number(body.feeRateSatVbyte) <= 0) return Response.json({ error: "invalid quote amounts or fee data" }, { status: 400 });
        validateBitcoinMainnetAddress(body.destination);
        const rpc = createBitcoinMainnetRpc({ env: Bun.env });
        const live = await rpc.listTreasuryUtxos(1);
        const liveByOutpoint = new Map(live.filter(x => x.eligible).map(x => [x.txid + ":" + x.vout, x]));
        const checked = [];
        for (const selected of body.selectedOutpoints) {
          if (!/^[0-9a-f]{64}$/.test(selected.txid || "") || !Number.isInteger(selected.vout) || selected.vout < 0 || typeof selected.satoshis !== "string") throw new Error("quote contains an invalid selected outpoint");
          const current = liveByOutpoint.get(selected.txid + ":" + selected.vout);
          if (!current || current.satoshis !== selected.satoshis || !(await rpc.verifyOutpointUnspent(selected.txid, selected.vout))) throw new Error("a selected Bitcoin Mainnet UTXO is no longer eligible or unspent");
          checked.push({ txid:current.txid, vout:current.vout, satoshis:current.satoshis });
        }
        const client = database();
        const [reserved] = await client`
          SELECT reserve_bitcoin_mainnet_withdrawal_utxos(
            ${body.requestId}::uuid, ${body.quoteId}::uuid, ${body.destination},
            ${body.amountSats}::numeric, ${body.feeSats}::numeric,
            ${body.totalInputSats}::numeric, ${String(body.feeRateSatVbyte)}::numeric,
            ${body.estimatedVbytes}::integer, ${expiresAt.toISOString()}::timestamptz,
            ${JSON.stringify(checked)}::jsonb
          )::text AS quote_id
        `;
        return Response.json({ reserved:true, quoteId:reserved.quote_id, requestId:body.requestId, network:"bitcoin-mainnet", outpointCount:checked.length, expiresAt:expiresAt.toISOString(), signingEnabled:false, broadcastEnabled:false, notice:"User balance and treasury outpoints are reserved. No transaction has been signed or broadcast." }, { headers: { "cache-control":"no-store" } });
      } catch (error) {
        return Response.json({ error:error?.message || "UTXO reservation failed", reserved:false, signingEnabled:false, broadcastEnabled:false }, { status:409, headers: { "cache-control":"no-store" } });
      }
    }
    if (req.method !== "GET") return Response.json({ error: "GET required" }, { status: 405 });
    if (url.pathname === "/mainnet-readiness") {
      if (!authorized(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
      try {
        const rpc = createBitcoinMainnetRpc({ env: Bun.env });
        const [node, fee, utxos] = await Promise.all([
          rpc.verifyMainnet(),
          rpc.estimateFee(6),
          rpc.listTreasuryUtxos(1)
        ]);
        const eligible = utxos.filter(x => x.eligible);
        const eligibleSatoshis = eligible.reduce((sum, item) => sum + BigInt(item.satoshis), 0n);
        return Response.json({
          ready: true, network: "bitcoin-mainnet", chain: node.chain,
          height: node.blocks, bestBlockHash: node.bestBlockHash,
          feeRateSatVbyte: fee.satPerVbyte, feeTargetBlocks: fee.estimatedBlocks,
          treasuryUtxoCount: utxos.length, eligibleUtxoCount: eligible.length,
          eligibleSatoshis: eligibleSatoshis.toString(),
          coinbaseMaturity: 100, signingEnabled: false, broadcastEnabled: false
        }, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        return Response.json({ ready:false, network:"bitcoin-mainnet", signingEnabled:false, broadcastEnabled:false, error:error?.message || "Bitcoin Core readiness check failed" }, { status:503, headers:{ "cache-control":"no-store" } });
      }
    }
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
