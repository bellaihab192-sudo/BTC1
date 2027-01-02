import postgres from "postgres";
import { validateSignedBitcoinMainnetWithdrawal } from "./bitcoin-mainnet-withdrawal-signing-stage.js";

// Permanently disabled: customer withdrawals use V31 native reserve UTXOs only.
const enabled = false;
const databaseUrl = Bun.env.DATABASE_URL || "";
export function resolveSignerWorkerNodeConfig(env = Bun.env) {
  return {
    nodeUrl: String(env.BTC_V31_NODE_URL || "").trim().replace(/\/$/, ""),
    nodeRpcToken: String(env.BTC_V31_NODE_TOKEN || "")
  };
}
const { nodeUrl, nodeRpcToken } = resolveSignerWorkerNodeConfig();
const signerToken = Bun.env.BITCOIN_MAINNET_SIGNER_API_TOKEN || "";
const workerId = (Bun.env.BITCOIN_MAINNET_WITHDRAWAL_WORKER_ID || `btc-withdrawal-signer-${Bun.env.RAILWAY_REPLICA_ID || "replica"}`).slice(0,128);
const feeRateText = Bun.env.BITCOIN_MAINNET_WITHDRAWAL_FEE_RATE_SAT_VBYTE || "";
const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 120;
const LOOP_DELAY_MS = 5000;
let sql;
let running = false;
let stopped = false;

function requiredConfiguration() {
  if (!databaseUrl || !nodeUrl || !nodeRpcToken || !signerToken) {
    throw new Error("DATABASE_URL, BTC_V31_NODE_URL, BTC_V31_NODE_TOKEN, and BITCOIN_MAINNET_SIGNER_API_TOKEN are required");
  }
  if (!/^[1-9][0-9]{0,5}$/.test(feeRateText)) {
    throw new Error("BITCOIN_MAINNET_WITHDRAWAL_FEE_RATE_SAT_VBYTE must be a positive integer");
  }
  if (!/^https?:\/\//i.test(nodeUrl)) throw new Error("BTC_V31_NODE_URL must be an HTTP(S) V31 Railway private service URL");
}

export function validateSignerResult(payload, expectedInputs, maxFeeSats) {
  if (!payload || payload.network !== "bitcoin-mainnet" || payload.signed !== true || payload.broadcast !== false) {
    throw new Error("signer returned an unexpected network or broadcast state");
  }
  if (typeof payload.txid !== "string" || !/^[0-9a-f]{64}$/.test(payload.txid)) {
    throw new Error("signer returned an invalid locally derived TXID");
  }
  if (typeof payload.raw_tx_hex !== "string" || payload.raw_tx_hex.length === 0 ||
      payload.raw_tx_hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(payload.raw_tx_hex)) {
    throw new Error("signer returned invalid finalized transaction bytes");
  }
  const fee = Number(payload.fee_sats);
  if (!Number.isSafeInteger(fee) || fee < 0 || fee > maxFeeSats) {
    throw new Error("signer fee exceeds the approved withdrawal fee ceiling");
  }
  const normalize = xs => xs.map(x => `${String(x.txid).toLowerCase()}:${Number(x.vout)}`).sort();
  const expected = normalize(expectedInputs);
  const actual = Array.isArray(payload.reserved_inputs) ? normalize(payload.reserved_inputs) : [];
  if (actual.length !== expected.length || actual.some((x,i) => x !== expected[i])) {
    throw new Error("signer input set differs from the database-reserved outpoints");
  }
  return {txid:payload.txid,rawTxHex:payload.raw_tx_hex,feeSats:String(fee)};
}

async function retryOrBlock(job, errorCode) {
  const blocked = Number(job.attempts) >= MAX_ATTEMPTS;
  const delaySeconds = Math.min(3600, 30 * (2 ** Math.min(Number(job.attempts), 7)));
  await sql`
    UPDATE bitcoin_mainnet_withdrawal_jobs
       SET status=${blocked ? "blocked" : "retry"},
           available_at=now()+make_interval(secs=>${blocked ? 0 : delaySeconds}),
           lease_owner=NULL,lease_expires_at=NULL,
           last_error_code=${String(errorCode).slice(0,120)},last_error_at=now(),updated_at=now()
     WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
  `;
}

async function processOne() {
  const [job] = await sql`
    SELECT job_id::text,withdrawal_id::text,attempts
      FROM claim_bitcoin_mainnet_withdrawal_job(${workerId},${LEASE_SECONDS})
  `;
  if (!job) return false;

  try {
    const [withdrawal] = await sql`
      SELECT w.network_id,w.asset_id,w.status,w.destination_address,
             w.amount_base_units::text AS amount_satoshis,
             w.amount_base_units::text,
             w.fee_base_units::text AS fee_satoshis,
             w.fee_base_units::text,
             e.status AS execution_status,
             e.signed_raw_tx_hex,
             e.expected_txid
        FROM multichain_withdrawal_requests w
        JOIN bitcoin_mainnet_withdrawal_executions e ON e.withdrawal_id=w.id
       WHERE w.id=${job.withdrawal_id}::uuid
         AND w.network_id='bitcoin-mainnet'
         AND w.asset_id='btc-native'
         AND w.status IN ('approved','broadcasting')
    `;
    if (!withdrawal) throw new Error("approved Bitcoin Mainnet withdrawal execution was not found");
    if (withdrawal.execution_status === "signed_persisted" &&
        withdrawal.signed_raw_tx_hex && /^[0-9a-f]{64}$/.test(withdrawal.expected_txid || "")) {
      await sql`
        UPDATE bitcoin_mainnet_withdrawal_jobs
           SET status='signed',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
         WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
      `;
      return true;
    }
    if (withdrawal.execution_status !== "approved") {
      throw new Error("withdrawal execution is not in the approved signing state");
    }

    const amountSats = BigInt(withdrawal.amount_satoshis);
    const maxFeeSats = BigInt(withdrawal.fee_satoshis);
    if (amountSats <= 0n || maxFeeSats <= 0n || amountSats > 2100000000000000n || maxFeeSats > 2100000000000000n) {
      throw new Error("withdrawal amount or fee ceiling is outside the supported satoshi range");
    }
    const reserved = await sql`
      SELECT x.txid,x.output_index::text,x.amount_satoshis::text,
             u.script_pub_key,u.confirmations,u.proof_verified,
             u.status,u.spent_by_txid,a.address AS reserve_address,
             a.status AS address_status
        FROM bitcoin_mainnet_withdrawal_utxo_reservations x
        JOIN bitcoin_mainnet_reserve_utxos u
          ON u.txid=x.txid AND u.output_index=x.output_index
        JOIN bitcoin_mainnet_reserve_addresses a ON a.id=u.reserve_address_id
       WHERE x.withdrawal_id=${job.withdrawal_id}::uuid AND x.status='reserved'
       ORDER BY x.txid,x.output_index
    `;
    if (reserved.length === 0 || reserved.length > 100) {
      throw new Error("approved withdrawal has no usable reserved UTXO set");
    }
    const reservedInputs = reserved.map(x => {
      const vout = Number(x.output_index);
      if (!Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) throw new Error("reserved UTXO output index is invalid");
      return {txid:x.txid,vout};
    });

    const response = await fetch(`${nodeUrl}/api/v1/bitcoin/mainnet/withdrawals/sign`, {
      method:"POST",
      headers:{
        "content-type":"application/json",
        "cache-control":"no-store",
        "x-token":nodeRpcToken,
        "x-bitcoin-signer-token":signerToken
      },
      body:JSON.stringify({
        network:"bitcoin-mainnet",
        destination:withdrawal.destination_address,
        amount_sats:Number(amountSats),
        max_fee_sats:Number(maxFeeSats),
        fee_rate_sat_vbyte:Number(feeRateText),
        reserved_inputs:reservedInputs
      }),
      signal:AbortSignal.timeout(75000)
    });
    const responseText = await response.text();
    if (!response.ok) throw new Error(`signer_http_${response.status}`);
    if (responseText.length > 2_000_000) throw new Error("signer response exceeded size limit");
    let payload;
    try { payload=JSON.parse(responseText); } catch { throw new Error("signer returned invalid JSON"); }
    const signed = validateSignerResult(payload,reservedInputs,Number(maxFeeSats));
    const treasuryRows = await sql`
      SELECT address FROM bitcoin_mainnet_reserve_addresses
       WHERE status='active'
       ORDER BY address
    `;
    const validated = validateSignedBitcoinMainnetWithdrawal({
      rawTxHex:signed.rawTxHex,
      withdrawal,
      reservedUtxos:reserved,
      treasuryAddresses:treasuryRows.map(row=>row.address)
    });
    if (validated.txid !== signed.txid || validated.networkFeeSatoshis !== signed.feeSats) {
      throw new Error("signed transaction TXID or independently calculated fee differs from signer metadata");
    }

    // Persist raw bytes and locally decoded TXID only after independently checking
    // every input, destination amount, change allowlist, and actual network fee.
    // The transaction is still NOT broadcast. Queue and execution state commit together.
    await sql.begin(async tx => {
      await tx`SELECT public.persist_bitcoin_mainnet_signed_withdrawal(
        ${job.withdrawal_id}::uuid,${validated.rawTxHex},${validated.txid}
      )`;
      await tx`SELECT public.record_bitcoin_mainnet_withdrawal_fee(
        ${job.withdrawal_id}::uuid,${validated.networkFeeSatoshis}::numeric
      )`;
      const updated = await tx`
        UPDATE bitcoin_mainnet_withdrawal_jobs
           SET status='signed',lease_owner=NULL,lease_expires_at=NULL,
               last_error_code=NULL,last_error_at=NULL,updated_at=now()
         WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
         RETURNING id
      `;
      if (!updated[0]) throw new Error("withdrawal queue lease was lost before signed-state commit");
    });
    console.log("Bitcoin Mainnet withdrawal signed and durably persisted; broadcast remains disabled:",job.withdrawal_id,validated.txid);
    return true;
  } catch (error) {
    const code = error?.message?.startsWith("signer_http_") ? error.message : "withdrawal_signing_or_persistence_failed";
    console.error("Bitcoin Mainnet withdrawal signer worker failed:",job.withdrawal_id,code);
    await retryOrBlock(job,code);
    return true;
  }
}

export function startBitcoinMainnetWithdrawalSignerWorker() {
  if (!enabled) {
    console.log("Bitcoin Mainnet withdrawal signer worker is disabled.");
    return;
  }
  requiredConfiguration();
  if (running) return;
  sql = postgres(databaseUrl,{max:3,idle_timeout:10,connect_timeout:10});
  running = true;
  console.log("Starting Bitcoin Mainnet sign-and-persist worker; transaction broadcast is not part of this worker.");
  const loop = async () => {
    if (stopped) return;
    try {
      const didWork = await processOne();
      setTimeout(loop,didWork ? 250 : LOOP_DELAY_MS);
    } catch (error) {
      console.error("Bitcoin Mainnet withdrawal queue poll failed:",error?.message || "database_error");
      setTimeout(loop,LOOP_DELAY_MS);
    }
  };
  setTimeout(loop,1000);
}

export async function stopBitcoinMainnetWithdrawalSignerWorker() {
  stopped = true;
  if (sql) await sql.end({timeout:5});
}

if (import.meta.main) startBitcoinMainnetWithdrawalSignerWorker();
