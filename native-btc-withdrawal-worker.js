import postgres from "postgres";
import { failNativeWithdrawalBeforeBroadcast } from "./exchange-service.js";

const NETWORK_ID = "btc-mainnet-v10";
const RESERVE_ADDRESS = "btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d";
const MAX_SUPPLY = 2100000000000000n;
const MATURITY = 100n;

function integer(value, name) {
  const s = String(value ?? "");
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new Error("invalid " + name);
  return BigInt(s);
}

export function selectNativeReserveInputs(utxos, { height, amountBaseUnits, feeBaseUnits }) {
  if (!Array.isArray(utxos)) throw new Error("node UTXO response is invalid");
  const amount = integer(amountBaseUnits,"withdrawal amount");
  const fee = integer(feeBaseUnits,"withdrawal fee");
  if (amount <= 0n || fee < 0n || amount + fee > MAX_SUPPLY) throw new Error("withdrawal amount or fee is outside native supply bounds");
  const nextHeight = integer(height,"node height") + 1n;
  const candidates = [];
  for (const u of utxos) {
    const out = u?.output || {};
    if (typeof u?.outpoint?.txid !== "string" || !/^[0-9a-f]{64}$/.test(u.outpoint.txid) ||
        !Number.isSafeInteger(u.outpoint.index) || u.outpoint.index < 0) continue;
    if (out.asset_id && out.asset_id !== "btc:native") continue;
    if (out.liquidity_pool_id || out.amm_reserve_pool_id || out.lp_token_pool_id) continue;
    const value = integer(out.value,"UTXO value");
    if (value <= 0n) continue;
    if (u.coinbase === true) {
      const h = integer(u.height,"coinbase height");
      if (nextHeight < h || nextHeight - h < MATURITY) continue;
    }
    candidates.push({utxo:u,value});
  }
  candidates.sort((a,b) => a.value === b.value
    ? (a.utxo.outpoint.txid.localeCompare(b.utxo.outpoint.txid) || a.utxo.outpoint.index-b.utxo.outpoint.index)
    : (a.value > b.value ? -1 : 1));
  const needed = amount + fee;
  const selected = [];
  let total = 0n;
  for (const c of candidates) {
    selected.push(c);
    total += c.value;
    if (total >= needed) break;
  }
  if (total < needed) throw new Error("reserve has insufficient mature spendable native BTC UTXOs");
  return {
    selectedOutpoints:selected.map(x=>x.utxo.outpoint),
    inputTotalBaseUnits:total.toString()
  };
}

export function validateNativeSignedTransaction(signed, { destinationAddress, amountBaseUnits, feeBaseUnits, selectedOutpoints, inputTotalBaseUnits }) {
  if (!signed || signed.network_id !== NETWORK_ID || signed.reserve_address !== RESERVE_ADDRESS ||
      signed.broadcasted !== false || typeof signed.txid !== "string" ||
      !/^[0-9a-f]{64}$/.test(signed.txid) || signed.transaction?.id !== signed.txid)
    throw new Error("node returned a mismatched signed native transaction");
  const tx = signed.transaction;
  if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs) || tx.inputs.length !== selectedOutpoints.length)
    throw new Error("signed transaction input set is invalid");
  const key = x => x.txid + ":" + x.index;
  const expected = selectedOutpoints.map(key).sort();
  const actual = tx.inputs.map(x=>key(x.previous)).sort();
  if (expected.length !== actual.length || expected.some((x,i)=>x!==actual[i]))
    throw new Error("signed transaction does not spend the selected reserve outpoints");
  const amount = integer(amountBaseUnits,"withdrawal amount");
  const fee = integer(feeBaseUnits,"withdrawal fee");
  let destinationOutputs = 0, outputTotal = 0n;
  for (const out of tx.outputs) {
    if (!out || !Number.isSafeInteger(out.value) || out.value <= 0 ||
        (out.asset_id && out.asset_id !== "btc:native") ||
        out.liquidity_pool_id || out.amm_reserve_pool_id || out.lp_token_pool_id)
      throw new Error("signed transaction contains an invalid or non-native output");
    outputTotal += BigInt(out.value);
    if (out.address === destinationAddress) {
      if (BigInt(out.value) !== amount) throw new Error("destination output amount mismatch");
      destinationOutputs++;
    } else if (out.address !== RESERVE_ADDRESS) {
      throw new Error("signed transaction contains an unexpected destination");
    }
  }
  if (destinationOutputs !== 1 ||
      integer(inputTotalBaseUnits,"selected input total") - outputTotal !== fee)
    throw new Error("signed transaction value conservation or fee check failed");
  return tx;
}

function delaySeconds(attempts) { return Math.min(300,Math.max(10,attempts*10)); }

export function startNativeBtcWithdrawalWorker() {
  if (Bun.env.BTC_NATIVE_WITHDRAWAL_WORKER_ENABLED !== "true") {
    console.log("Native BTC withdrawal worker disabled; explicit operator enablement is required");
    return null;
  }
  const databaseUrl = Bun.env.DATABASE_URL || "";
  const nodeUrl = (Bun.env.BTC_NATIVE_NODE_RPC_URL || Bun.env.BTC_NODE_URL || "http://btc-mainnet-node.railway.internal:8081").replace(/\/$/,"");
  const nodeToken = Bun.env.BTC_NATIVE_NODE_RPC_TOKEN || Bun.env.BTC_NODE_TOKEN || "";
  const reservePassword = Bun.env.BTC_RESERVE_WALLET_PASSWORD || "";
  if (!databaseUrl || !nodeToken || !reservePassword) {
    console.error("Native BTC withdrawal worker not started: database, node RPC token, and reserve wallet password are required");
    return null;
  }

  const sql = postgres(databaseUrl,{max:3,idle_timeout:20,connect_timeout:10});
  let busy = false;
  const headers = {"content-type":"application/json","x-token":nodeToken};

  async function nodeRequest(path, options = {}) {
    const response = await fetch(nodeUrl + path,{
      ...options,
      headers:{...headers,...(options.headers||{})},
      signal:AbortSignal.timeout(15000)
    });
    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch {}
    if (!response.ok) {
      const error = new Error("native node HTTP " + response.status + ": " + String(data.error || raw || "request failed").slice(0,180));
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async function assertReady() {
    const rows = await sql`
      SELECT n.id
      FROM exchange_networks n
      JOIN exchange_assets a ON a.id=n.native_asset_id
      JOIN native_network_reserve_addresses r
        ON r.network_id=n.id AND r.address_role='bridge_reserve'
      JOIN LATERAL (
        SELECT status,node_network_status,finished_at
        FROM native_network_reserve_sync_runs
        WHERE network_id=n.id ORDER BY started_at DESC LIMIT 1
      ) s ON TRUE
      WHERE n.id='btc-native' AND n.family='bitcoin'
        AND n.chain_id='btc-mainnet-v10' AND n.native_asset_id='btc-native'
        AND a.decimals=8 AND n.withdrawal_enabled=TRUE
        AND r.address='btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
        AND r.verification_status='verified'
        AND r.last_verified_at > now()-interval '2 minutes'
        AND s.status='succeeded' AND s.node_network_status='mainnet_active'
        AND s.finished_at > now()-interval '2 minutes'
      LIMIT 1`;
    if (!rows.length) throw new Error("native mainnet or reserve verification is not fresh and enabled");
  }

  async function claim() {
    return sql.begin(async tx => {
      const rows = await tx`
        SELECT id::text,user_id::text,destination_address,
          amount_base_units::text,fee_base_units::text,status,
          txid,signed_transaction,worker_attempts
        FROM multichain_withdrawal_requests
        WHERE network_id='btc-native' AND asset_id='btc-native'
          AND status IN ('approved','broadcasting')
          AND next_attempt_at<=now()
          AND (worker_lease_until IS NULL OR worker_lease_until<now())
        ORDER BY created_at,id
        FOR UPDATE SKIP LOCKED LIMIT 1`;
      if (!rows.length) return null;
      const row = rows[0];
      const [lease] = await tx`UPDATE multichain_withdrawal_requests
        SET status='broadcasting',worker_attempts=worker_attempts+1,
            worker_lease_until=now()+interval '2 minutes',
            worker_lease_token=gen_random_uuid(),updated_at=now()
        WHERE id=${row.id}
        RETURNING worker_lease_token::text AS token`;
      row.worker_attempts += 1;
      row.worker_lease_token = lease.token;
      return row;
    });
  }

  async function saveSigned(row, signed, tx) {
    const saved = await sql`
      UPDATE multichain_withdrawal_requests
      SET signed_transaction=${sql.json(tx)},txid=${signed.txid},
          worker_last_error=NULL,worker_lease_until=now()+interval '2 minutes',
          updated_at=now()
      WHERE id=${row.id} AND status='broadcasting'
        AND worker_lease_token=${row.worker_lease_token}
        AND signed_transaction IS NULL
      RETURNING id`;
    if (!saved.length) throw new Error("withdrawal worker lease lost before signed transaction persistence");
    row.signed_transaction = tx;
    row.txid = signed.txid;
  }

  async function finalizeKnown(row, state) {
    if (state.status === "confirmed") {
      await sql`UPDATE multichain_withdrawal_requests
        SET status='confirmed',txid=${row.txid},confirmed_at=now(),
            worker_lease_until=NULL,worker_lease_token=NULL,
            worker_last_error=NULL,updated_at=now()
        WHERE id=${row.id} AND status IN ('broadcasting','broadcast')
          AND worker_lease_token=${row.worker_lease_token}`;
      return true;
    }
    if (state.status === "pending") {
      await sql`UPDATE multichain_withdrawal_requests
        SET status='broadcast',txid=${row.txid},
            broadcast_at=COALESCE(broadcast_at,now()),
            worker_lease_until=NULL,worker_lease_token=NULL,
            worker_last_error=NULL,next_attempt_at=now()+interval '30 seconds',
            updated_at=now()
        WHERE id=${row.id} AND status IN ('broadcasting','broadcast')
          AND worker_lease_token=${row.worker_lease_token}`;
      return true;
    }
    return false;
  }

  async function broadcastRow(row) {
    await assertReady();
    if (!row.signed_transaction) {
      const status = await nodeRequest("/api/v1/reserve-wallet/status");
      if (status.network_id !== NETWORK_ID || status.address !== RESERVE_ADDRESS ||
          status.backup_imported !== true || status.signing_enabled !== true)
        throw new Error("native reserve signer is not imported or does not match this network");
      const wallet = await nodeRequest("/api/v1/wallet/balance?address="+encodeURIComponent(RESERVE_ADDRESS));
      if (wallet.network_id !== NETWORK_ID || wallet.address !== RESERVE_ADDRESS ||
          !Array.isArray(wallet.utxos))
        throw new Error("native reserve UTXO response does not match the expected network");
      const selection = selectNativeReserveInputs(wallet.utxos,{
        height:wallet.height,amountBaseUnits:row.amount_base_units,feeBaseUnits:row.fee_base_units
      });
      const signed = await nodeRequest("/api/v1/reserve-wallet/sign",{
        method:"POST",
        headers:{"x-reserve-wallet-password":reservePassword},
        body:JSON.stringify({
          to:row.destination_address,
          amount_base_units:Number(row.amount_base_units),
          fee_base_units:Number(row.fee_base_units),
          selected_outpoints:selection.selectedOutpoints
        })
      });
      const tx = validateNativeSignedTransaction(signed,{
        destinationAddress:row.destination_address,
        amountBaseUnits:row.amount_base_units,
        feeBaseUnits:row.fee_base_units,
        selectedOutpoints:selection.selectedOutpoints,
        inputTotalBaseUnits:selection.inputTotalBaseUnits
      });
      await saveSigned(row,signed,tx);
    }

    try {
      const state = await nodeRequest("/api/v1/tx?txid="+encodeURIComponent(row.txid),{method:"GET"});
      if (await finalizeKnown(row,state)) return;
    } catch (error) {
      if (error.status !== 404) throw error;
    }

    try {
      const accepted = await nodeRequest("/tx",{
        method:"POST",
        body:JSON.stringify(row.signed_transaction)
      });
      if (accepted.txid !== row.txid) throw new Error("node broadcast returned a different transaction id");
      const updated = await sql`UPDATE multichain_withdrawal_requests
        SET status='broadcast',broadcast_at=COALESCE(broadcast_at,now()),
            last_broadcast_attempt_at=now(),worker_lease_until=NULL,worker_lease_token=NULL,
            worker_last_error=NULL,next_attempt_at=now()+interval '30 seconds',
            updated_at=now()
        WHERE id=${row.id} AND status='broadcasting'
          AND worker_lease_token=${row.worker_lease_token}
        RETURNING id`;
      if (!updated.length) throw new Error("withdrawal worker lease lost after node broadcast");
    } catch (error) {
      if (error.status === 400) {
        await failNativeWithdrawalBeforeBroadcast({requestId:row.id,errorCode:"node_rejected_signed_transaction",leaseToken:row.worker_lease_token});
        return;
      }
      throw error;
    }
  }

  async function trackBroadcasts() {
    const rows = await sql`
      SELECT id::text,txid FROM multichain_withdrawal_requests
      WHERE network_id='btc-native' AND status='broadcast' AND txid IS NOT NULL
      ORDER BY broadcast_at LIMIT 50`;
    for (const row of rows) {
      try {
        const state = await nodeRequest("/api/v1/tx?txid="+encodeURIComponent(row.txid),{method:"GET"});
        if (state.status === "confirmed") {
          await sql`UPDATE multichain_withdrawal_requests
            SET status='confirmed',confirmed_at=now(),updated_at=now()
            WHERE id=${row.id} AND status='broadcast' AND txid=${row.txid}`;
        }
      } catch (error) {
        if (error.status === 404) {
          // A node restart may drop a mempool entry. Re-submit the exact
          // persisted signed transaction; never construct a replacement tx.
          await sql`UPDATE multichain_withdrawal_requests
            SET status='broadcasting',worker_lease_until=NULL,worker_lease_token=NULL,
                next_attempt_at=now()+interval '30 seconds',
                worker_last_error='txid not present in node mempool or chain; retrying identical signed transaction',
                updated_at=now()
            WHERE id=${row.id} AND status='broadcast' AND txid=${row.txid}`;
        } else {
          console.error("Native BTC confirmation check failed:",error.message);
        }
      }
    }
  }

  async function recordRetry(row,error) {
    const message = String(error?.message || error || "worker error").slice(0,500);
    const seconds = delaySeconds(row.worker_attempts || 1);
    await sql`UPDATE multichain_withdrawal_requests
      SET worker_lease_until=NULL,worker_lease_token=NULL,worker_last_error=${message},
          next_attempt_at=now()+(${seconds} * interval '1 second'),
          updated_at=now()
      WHERE id=${row.id} AND status='broadcasting'
        AND worker_lease_token=${row.worker_lease_token}`;
    console.error("Native BTC withdrawal deferred:",row.id,message);
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      await trackBroadcasts();
      const row = await claim();
      if (row) {
        try { await broadcastRow(row); }
        catch (error) { await recordRetry(row,error); }
      }
    } catch (error) {
      console.error("Native BTC withdrawal worker tick failed:",error?.message || error);
    } finally {
      busy = false;
    }
  }

  void tick();
  const timer = setInterval(tick,10000);
  timer.unref?.();
  console.log("Native BTC withdrawal worker enabled; only approved requests are eligible");
  return { stop: async () => { clearInterval(timer); await sql.end({timeout:5}); }, tick };
}
