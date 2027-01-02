import postgres from "postgres";

const enabled = Bun.env.NATIVE_NETWORK_WITHDRAWAL_WORKER_ENABLED === "true";
const broadcastEnabled = Bun.env.NATIVE_NETWORK_WITHDRAWAL_BROADCAST_ENABLED === "true";
const databaseUrl = Bun.env.DATABASE_URL || "";
const nodeUrl = (Bun.env.BTC_V31_NODE_URL || "").trim().replace(/\/$/, "");
const nodeToken = Bun.env.BTC_V31_NODE_TOKEN || "";
const signerToken = Bun.env.V31_NATIVE_RESERVE_SIGNER_TOKEN || "";
const chainId = (Bun.env.BTC_V31_CHAIN_ID || "").trim();
const genesisHash = (Bun.env.BTC_V31_GENESIS_HASH || "").trim().toLowerCase();
const reserveAddress = (Bun.env.V31_NATIVE_RESERVE_ADDRESS || "").trim();
const workerId = (Bun.env.NATIVE_NETWORK_WITHDRAWAL_WORKER_ID ||
  `v31-native-withdrawal-${Bun.env.RAILWAY_REPLICA_ID || "replica"}`).slice(0,128);
const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 120;
const LOOP_DELAY_MS = 3000;
let sql;
let running = false;
let stopped = false;
let identityCheckedAt = 0;

function requiredConfiguration() {
  if (!databaseUrl || !nodeUrl || !nodeToken || !signerToken || !chainId || !genesisHash || !reserveAddress) {
    throw new Error("DATABASE_URL, BTC_V31_NODE_URL, BTC_V31_NODE_TOKEN, V31_NATIVE_RESERVE_SIGNER_TOKEN, BTC_V31_CHAIN_ID, BTC_V31_GENESIS_HASH and V31_NATIVE_RESERVE_ADDRESS are required");
  }
  if (!/^https?:\/\//i.test(nodeUrl)) throw new Error("BTC_V31_NODE_URL must be an HTTP(S) V31 service URL");
  if (chainId !== "btc-mainnet-v10") throw new Error("BTC_V31_CHAIN_ID must equal the canonical V31 consensus chain ID");
  if (genesisHash !== "bfb41a155050972de714a51ed3a8a2ebbad169b374692da894b2238aefc3fe31") {
    throw new Error("BTC_V31_GENESIS_HASH does not match the pinned canonical V31 Genesis");
  }
  if (!/^btc[0-9a-f]{64}$/.test(reserveAddress)) throw new Error("V31_NATIVE_RESERVE_ADDRESS is invalid");
  if (signerToken.length < 32) throw new Error("V31_NATIVE_RESERVE_SIGNER_TOKEN must contain at least 32 characters");
}

function asBigInt(value,label) {
  const s=String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new Error("invalid "+label);
  return BigInt(s);
}
function normalizeInputs(inputs) {
  return inputs.map(x => `${String(x.txid).toLowerCase()}:${Number(x.index)}`).sort();
}

/** Deterministic retry policy shared by the worker and its unit tests. */
export function computeNativeWithdrawalRetry(attempts,maxAttempts=8) {
  const count=Number(attempts);
  const maximum=Number(maxAttempts);
  if(!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(maximum)||maximum<1) {
    throw new Error("invalid native withdrawal retry counters");
  }
  const blocked=count>=maximum;
  const delaySeconds=blocked?0:Math.min(3600,30*(2**Math.min(count,7)));
  return Object.freeze({status:blocked?"blocked":"retry",delaySeconds});
}

/** Refuse reservations selected from a stale, mixed, or non-canonical reserve snapshot. */
export function assertReservationsAtCanonicalTip(reservations,nodeStatus) {
  const height=Number(nodeStatus?.height);
  const tipHash=String(nodeStatus?.tip_hash||"").toLowerCase();
  if(!Number.isSafeInteger(height)||height<0||!/^[0-9a-f]{64}$/.test(tipHash)) {
    throw new Error("V31 canonical tip metadata is invalid");
  }
  if(!Array.isArray(reservations)||reservations.length===0) {
    throw new Error("V31 withdrawal has no reserved native UTXOs");
  }
  // Reservation snapshots are historical audit evidence, not a requirement that
  // the chain tip remain frozen between approval and signing. The caller must
  // independently prove each outpoint exists and is spendable in a fresh view
  // pinned to this current canonical tip before asking the signer to act.
  for(const item of reservations) {
    const outputHeight=Number(item.output_height);
    if(!Number.isSafeInteger(outputHeight)||outputHeight<0||outputHeight>height) {
      throw new Error("reserved native UTXO output height is invalid");
    }
    if(item.coinbase===true && height-outputHeight<100) {
      throw new Error("reserved native coinbase UTXO has not reached 100-block maturity");
    }
  }
  return true;
}

/** Independently checks the signed V31 transaction before it is persisted. */
export function validateNativeSignerResult(payload,{withdrawal,reservations,chainId:expectedChainId,reserveAddress:expectedReserve}) {
  if (!payload || payload.network_id!=="btc-native" || payload.chain_id!==expectedChainId ||
      payload.signed!==true || payload.broadcast!==false) {
    throw new Error("V31 signer returned an unexpected network or broadcast state");
  }
  if (!/^[0-9a-f]{64}$/.test(payload.txid || "") || payload.transaction?.id!==payload.txid) {
    throw new Error("V31 signer returned an invalid transaction id");
  }
  const tx=payload.transaction;
  if (!Array.isArray(tx.inputs) || !Array.isArray(tx.outputs) ||
      tx.inputs.length!==reservations.length || tx.inputs.length===0 || tx.outputs.length===0 || tx.outputs.length>2) {
    throw new Error("V31 signed transaction input/output shape is invalid");
  }
  const expected=normalizeInputs(reservations.map(x=>({txid:x.txid,index:x.output_index})));
  const actual=normalizeInputs(tx.inputs.map(x=>({txid:x.previous?.txid,index:x.previous?.index})));
  if (actual.length!==expected.length || actual.some((x,i)=>x!==expected[i])) {
    throw new Error("V31 signer changed the database-reserved native outpoint set");
  }
  const amount=asBigInt(withdrawal.amount_base_units,"withdrawal amount");
  const fee=asBigInt(withdrawal.fee_base_units,"withdrawal fee");
  const inputTotal=reservations.reduce((sum,x)=>sum+asBigInt(x.amount_satoshis,"reserved UTXO amount"),0n);
  let outputTotal=0n, destinationCount=0, destinationTotal=0n, changeCount=0;
  for (const out of tx.outputs) {
    const value=asBigInt(out.value,"transaction output");
    if (value<=0n || out.asset_id!=="btc:native" ||
        out.pool_id || out.liquidity_pool_id || out.amm_reserve_pool_id || out.lp_token_pool_id) {
      throw new Error("V31 withdrawal contains an invalid or tagged output");
    }
    outputTotal+=value;
    if (out.address===withdrawal.destination_address) {
      destinationCount++; destinationTotal+=value;
    } else if (out.address===expectedReserve) {
      changeCount++;
    } else {
      throw new Error("V31 withdrawal contains an unapproved change destination");
    }
  }
  if (destinationCount!==1 || destinationTotal!==amount || changeCount>1) {
    throw new Error("V31 destination output does not exactly match the approved withdrawal");
  }
  if (asBigInt(payload.fee_satoshis,"V31 signer fee")!==fee || outputTotal+fee!==inputTotal) {
    throw new Error("V31 native input/output/fee conservation check failed");
  }
  for (const input of tx.inputs) {
    if (!/^[0-9a-f]{64}$/i.test(input.public_key || "") ||
        !/^[0-9a-f]{128}$/i.test(input.signature || "")) {
      throw new Error("V31 signer returned an unsigned or malformed input");
    }
  }
  return Object.freeze({txid:payload.txid,transaction:tx,inputSatoshis:inputTotal.toString(),
    outputSatoshis:outputTotal.toString(),feeSatoshis:fee.toString()});
}

async function nodeRequest(path,{method="GET",body,signer=false}={}) {
  const headers={accept:"application/json","cache-control":"no-store"};
  if (nodeToken) headers["x-token"]=nodeToken;
  if (signer) headers["x-v31-reserve-signer-token"]=signerToken;
  if (body!==undefined) headers["content-type"]="application/json";
  const response=await fetch(nodeUrl+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),
    signal:AbortSignal.timeout(20000)});
  const raw=await response.text();
  if (raw.length>2_000_000) throw new Error("V31 node response exceeded size limit");
  let data={};
  try { data=raw?JSON.parse(raw):{}; } catch { throw new Error("V31 node returned invalid JSON"); }
  if (!response.ok) {
    const error=new Error("v31_http_"+response.status);
    error.status=response.status; error.data=data; throw error;
  }
  return data;
}

export function assertNativeSignerReadiness(status) {
  if (status?.configured !== true || status?.reserve_address_configured !== true ||
      status?.key_matches_reserve !== true || status?.ready !== true) {
    throw new Error("V31 native reserve signing key is not verified for the official reserve address");
  }
  return true;
}

async function ensureV31Identity() {
  if(Date.now()-identityCheckedAt<60_000) return;
  const signerReadiness=await nodeRequest("/api/v1/native-reserve/signer/status",{signer:true});
  assertNativeSignerReadiness(signerReadiness);
  const identity=await nodeRequest("/api/v1/network/identity");
  if(identity?.chain_id!==chainId || identity?.asset_id!=="btc:native" ||
     identity?.symbol!=="BTC" || String(identity?.genesis_hash||"").toLowerCase()!==genesisHash ||
     identity?.network_status!=="mainnet_active") {
    throw new Error("configured V31 node identity is not the active official Bitcoin Mainnet");
  }
  const status=await nodeRequest("/api/v1/node/status");
  if(status?.network_id!==chainId || String(status?.genesis_hash||"").toLowerCase()!==genesisHash ||
     !Number.isSafeInteger(Number(status?.height)) || !/^[0-9a-f]{64}$/.test(String(status?.tip_hash||""))) {
    throw new Error("V31 node status does not match the configured chain identity");
  }
  identityCheckedAt=Date.now();
}

async function retryJob(table,job,errorCode) {
  const retry=computeNativeWithdrawalRetry(job.attempts,MAX_ATTEMPTS);
  await sql.unsafe(
    `UPDATE ${table} SET status=$1,available_at=now()+make_interval(secs=>$2),
      lease_owner=NULL,lease_expires_at=NULL,last_error_code=$3,last_error_at=now(),updated_at=now()
      WHERE id=$4::uuid AND status='leased' AND lease_owner=$5`,
    [retry.status,retry.delaySeconds,String(errorCode).slice(0,120),job.job_id,workerId]
  );
}

async function signOne() {
  const [job]=await sql`SELECT job_id::text,withdrawal_id::text,attempts
    FROM claim_native_network_withdrawal_job(${workerId},${LEASE_SECONDS})`;
  if(!job) return false;
  try {
    const [withdrawal]=await sql`
      SELECT w.id::text,w.network_id,w.asset_id,w.status,w.destination_address,
             w.amount_base_units::text,w.fee_base_units::text,e.status AS execution_status
        FROM multichain_withdrawal_requests w
        JOIN native_network_withdrawal_executions e ON e.withdrawal_id=w.id
       WHERE w.id=${job.withdrawal_id}::uuid
         AND w.network_id='btc-native' AND w.asset_id='btc-native'
         AND w.status IN ('approved','broadcasting')
    `;
    if(!withdrawal) throw new Error("approved V31 native withdrawal execution not found");
    const [existing]=await sql`SELECT status,expected_txid FROM native_network_withdrawal_executions
      WHERE withdrawal_id=${job.withdrawal_id}::uuid`;
    if(existing?.status==="signed_persisted") {
      await sql`UPDATE native_network_withdrawal_jobs SET status='signed',lease_owner=NULL,
        lease_expires_at=NULL,updated_at=now() WHERE id=${job.job_id}::uuid
        AND status='leased' AND lease_owner=${workerId}`;
      return true;
    }
    if(existing?.status!=="approved") throw new Error("native withdrawal is not awaiting signing");
    const reservations=await sql`
      SELECT txid,output_index::text,amount_satoshis::text,coinbase,output_height,
             snapshot_block_height,snapshot_block_hash,reserve_address
        FROM native_network_withdrawal_utxo_reservations
       WHERE withdrawal_id=${job.withdrawal_id}::uuid AND status='reserved'
       ORDER BY txid,output_index
    `;
    if(reservations.length===0 || reservations.length>100) throw new Error("native withdrawal has no bounded reserved UTXO set");
    if(reservations.some(x=>x.reserve_address!==reserveAddress)) throw new Error("reserved UTXOs do not belong to the configured official reserve");
    const tips=new Set(reservations.map(x=>String(x.snapshot_block_hash).toLowerCase()));
    if(tips.size!==1) throw new Error("reserved UTXOs were selected from different V31 snapshots");
    const canonicalTip=await nodeRequest("/api/v1/node/status");
    assertReservationsAtCanonicalTip(reservations,canonicalTip);
    const [invalidReservation]=await sql`
      SELECT count(*)::int AS invalid_count
        FROM native_network_withdrawal_utxo_reservations r
        LEFT JOIN native_network_reserve_utxos u
          ON u.network_id='btc-native' AND u.reserve_address=r.reserve_address
         AND u.txid=r.txid AND u.output_index=r.output_index
       WHERE r.withdrawal_id=${job.withdrawal_id}::uuid AND r.status='reserved'
         AND (u.id IS NULL OR u.is_spendable IS NOT TRUE OR u.asset_id<>'btc:native'
           OR u.value_satoshis<>r.amount_satoshis
           OR u.snapshot_block_height<>${Number(canonicalTip.height)}
           OR lower(u.snapshot_block_hash)<>lower(${String(canonicalTip.tip_hash).toLowerCase()})
           OR u.snapshot_at<now()-interval '2 minutes'
           OR u.pool_id IS NOT NULL OR u.amm_reserve_pool_id IS NOT NULL
           OR u.lp_token_pool_id IS NOT NULL)
    `;
    if(Number(invalidReservation?.invalid_count)!==0) {
      throw new Error("one or more reserved UTXOs are no longer spendable in the canonical native reserve snapshot");
    }
    const result=await nodeRequest("/api/v1/native-reserve/withdrawals/sign",{method:"POST",signer:true,body:{
      network_id:"btc-native",chain_id:chainId,reserve_address:reserveAddress,
      destination_address:withdrawal.destination_address,
      amount_satoshis:Number(asBigInt(withdrawal.amount_base_units,"withdrawal amount")),
      fee_satoshis:Number(asBigInt(withdrawal.fee_base_units,"withdrawal fee")),
      inputs:reservations.map(x=>({txid:x.txid,index:Number(x.output_index)}))
    }});
    const signed=validateNativeSignerResult(result,{withdrawal,reservations,chainId,reserveAddress});
    await sql.begin(async tx=>{
      const [saved]=await tx`SELECT status FROM native_network_withdrawal_executions
        WHERE withdrawal_id=${job.withdrawal_id}::uuid FOR UPDATE`;
      if(saved?.status!=="approved") throw new Error("native withdrawal state changed while signing");
      await tx`UPDATE native_network_withdrawal_executions
        SET signed_transaction=${tx.json(signed.transaction)},expected_txid=${signed.txid},
            status='signed_persisted',updated_at=now()
        WHERE withdrawal_id=${job.withdrawal_id}::uuid AND status='approved'`;
      await tx`UPDATE native_network_withdrawal_utxo_reservations
        SET status='signed',updated_at=now()
        WHERE withdrawal_id=${job.withdrawal_id}::uuid AND status='reserved'`;
      const updated=await tx`UPDATE native_network_withdrawal_jobs
        SET status='signed',lease_owner=NULL,lease_expires_at=NULL,last_error_code=NULL,
            last_error_at=NULL,updated_at=now()
        WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
        RETURNING id`;
      if(!updated[0]) throw new Error("native withdrawal signing lease was lost");
    });
    console.log("V31 native withdrawal signed and persisted:",job.withdrawal_id,signed.txid);
    return true;
  } catch(error) {
    console.error("V31 native withdrawal signing failed:",job.withdrawal_id,error?.message||"signing_failed");
    await retryJob("native_network_withdrawal_jobs",job,"native_v31_signing_failed");
    return true;
  }
}

async function broadcastOne() {
  const [job]=await sql`SELECT job_id::text,withdrawal_id::text,attempts
    FROM claim_native_network_withdrawal_broadcast_job(${workerId},${LEASE_SECONDS})`;
  if(!job) return false;
  try {
    const [row]=await sql`SELECT e.signed_transaction,e.expected_txid,e.status,w.status AS withdrawal_status
      FROM native_network_withdrawal_executions e
      JOIN multichain_withdrawal_requests w ON w.id=e.withdrawal_id
      WHERE e.withdrawal_id=${job.withdrawal_id}::uuid`;
    if(!row?.signed_transaction || !/^[0-9a-f]{64}$/.test(row.expected_txid||"")) {
      throw new Error("durably persisted V31 transaction is missing");
    }
    if(["broadcast","confirming","confirmed"].includes(row.status)) {
      await sql`UPDATE native_network_withdrawal_broadcast_jobs SET status='succeeded',
        lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
        WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}`;
      return true;
    }
    if(!["signed_persisted","reorged"].includes(row.status)) throw new Error("V31 execution is not broadcastable");
    let accepted=false;
    try {
      const known=await nodeRequest("/api/v1/tx?txid="+encodeURIComponent(row.expected_txid));
      if(known?.status==="pending" || known?.status==="confirmed") accepted=known.transaction?.id===row.expected_txid;
    } catch(error) {
      if(error.status!==404) throw error;
    }
    if(!accepted) {
      const result=await nodeRequest("/tx",{method:"POST",body:row.signed_transaction});
      if(result.txid!==row.expected_txid) throw new Error("V31 node acknowledged a different transaction id");
    }
    await sql.begin(async tx=>{
      await tx`SELECT mark_native_network_withdrawal_broadcast(
        ${job.withdrawal_id}::uuid,${row.expected_txid})`;
      const updated=await tx`UPDATE native_network_withdrawal_broadcast_jobs
        SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,last_error_code=NULL,
            last_error_at=NULL,updated_at=now()
        WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
        RETURNING id`;
      if(!updated[0]) throw new Error("native broadcast lease was lost");
    });
    console.log("V31 native withdrawal accepted by node:",job.withdrawal_id,row.expected_txid);
    return true;
  } catch(error) {
    console.error("V31 native withdrawal broadcast failed:",job.withdrawal_id,error?.message||"broadcast_failed");
    await retryJob("native_network_withdrawal_broadcast_jobs",job,"native_v31_broadcast_failed");
    return true;
  }
}

async function observeOneBatch() {
  const rows=await sql`
    SELECT e.withdrawal_id::text,e.observed_txid,e.status,e.block_hash,e.block_height
      FROM native_network_withdrawal_executions e
     WHERE e.status IN ('broadcast','confirming','confirmed','reorged')
       AND e.observed_txid IS NOT NULL
     ORDER BY e.last_observed_at NULLS FIRST,e.updated_at
     LIMIT 50
  `;
  if(rows.length===0) return 0;
  const nodeStatus=await nodeRequest("/api/v1/node/status");
  const head=Number(nodeStatus.height);
  if(!Number.isSafeInteger(head)||head<0||!/^[0-9a-f]{64}$/.test(String(nodeStatus.tip_hash||""))) {
    throw new Error("V31 node status lacks a canonical head height/hash");
  }
  const [policy]=await sql`SELECT confirmations_required FROM exchange_networks WHERE id='btc-native'`;
  const required=Number(policy?.confirmations_required);
  if(!Number.isSafeInteger(required)||required<1) throw new Error("V31 native confirmation policy is missing");
  for(const row of rows) {
    let observation;
    try { observation=await nodeRequest("/api/v1/tx?txid="+encodeURIComponent(row.observed_txid)); }
    catch(error) {
      if(error.status!==404) throw error;
      await sql.begin(async tx=>{
        await tx`UPDATE native_network_withdrawal_executions
          SET status='reorged',confirmations=0,block_hash=NULL,block_height=NULL,
              last_observed_at=now(),updated_at=now()
          WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
        await tx`UPDATE multichain_withdrawal_requests SET status='reorged',
          confirmed_at=NULL,updated_at=now() WHERE id=${row.withdrawal_id}::uuid`;
        await tx`SELECT reverse_native_network_withdrawal_settlement(${row.withdrawal_id}::uuid)`;
        await tx`UPDATE native_network_withdrawal_broadcast_jobs SET status='retry',
          available_at=now()+interval '15 seconds',lease_owner=NULL,lease_expires_at=NULL,
          updated_at=now() WHERE withdrawal_id=${row.withdrawal_id}::uuid AND status='succeeded'`;
      });
      continue;
    }
    if(observation?.status==="pending") {
      if(row.status==="confirmed") {
        await sql.begin(async tx=>{
          await tx`UPDATE native_network_withdrawal_executions
            SET status='reorged',confirmations=0,block_hash=NULL,block_height=NULL,
                last_observed_at=now(),updated_at=now()
            WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
          await tx`SELECT reverse_native_network_withdrawal_settlement(${row.withdrawal_id}::uuid)`;
          await tx`UPDATE native_network_withdrawal_executions SET status='broadcast',
            confirmations=0,last_observed_at=now(),updated_at=now()
            WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
          await tx`UPDATE multichain_withdrawal_requests SET status='broadcast',
            confirmed_at=NULL,updated_at=now() WHERE id=${row.withdrawal_id}::uuid`;
          await tx`UPDATE native_network_withdrawal_utxo_reservations SET status='broadcast',
            updated_at=now() WHERE withdrawal_id=${row.withdrawal_id}::uuid AND status='reorged'`;
        });
      } else {
        // A reorged transaction may re-enter the mempool before it is mined
        // again. Restore all three state records together so the API does not
        // leave the request or its reserve inputs stranded in "reorged".
        await sql.begin(async tx=>{
          await tx`UPDATE native_network_withdrawal_executions
            SET status='broadcast',confirmations=0,block_hash=NULL,block_height=NULL,
                last_observed_at=now(),updated_at=now()
            WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
          await tx`UPDATE multichain_withdrawal_requests
            SET status='broadcast',confirmed_at=NULL,updated_at=now()
            WHERE id=${row.withdrawal_id}::uuid AND status='reorged'`;
          await tx`UPDATE native_network_withdrawal_utxo_reservations
            SET status='broadcast',updated_at=now()
            WHERE withdrawal_id=${row.withdrawal_id}::uuid AND status='reorged'`;
        });
      }
      continue;
    }
    if(observation?.status!=="confirmed" || observation.transaction?.id!==row.observed_txid) {
      throw new Error("V31 transaction observation did not prove canonical inclusion");
    }
    const height=Number(observation.height);
    const blockHash=String(observation.block_hash||"").toLowerCase();
    if(!Number.isSafeInteger(height)||height<0||height>head||!/^[0-9a-f]{64}$/.test(blockHash)) {
      throw new Error("V31 canonical transaction inclusion metadata is invalid");
    }
    const confirmations=head-height+1;
    if(row.status==="confirmed" && (row.block_hash!==blockHash || Number(row.block_height)!==height)) {
      await sql.begin(async tx=>{
        await tx`UPDATE native_network_withdrawal_executions
          SET status='reorged',confirmations=0,block_hash=NULL,block_height=NULL,
              last_observed_at=now(),updated_at=now()
          WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
        await tx`SELECT reverse_native_network_withdrawal_settlement(${row.withdrawal_id}::uuid)`;
        await tx`UPDATE native_network_withdrawal_executions SET status='broadcast',
          confirmations=0,last_observed_at=now(),updated_at=now()
          WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
        await tx`UPDATE multichain_withdrawal_requests SET status='broadcast',
          confirmed_at=NULL,updated_at=now() WHERE id=${row.withdrawal_id}::uuid`;
        await tx`UPDATE native_network_withdrawal_utxo_reservations SET status='broadcast',
          updated_at=now() WHERE withdrawal_id=${row.withdrawal_id}::uuid AND status='reorged'`;
      });
    }
    if(row.status==="confirmed" && row.block_hash===blockHash && Number(row.block_height)===height) {
      await sql`UPDATE native_network_withdrawal_executions
        SET confirmations=${confirmations},last_observed_at=now(),updated_at=now()
        WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
      continue;
    }
    await sql`UPDATE native_network_withdrawal_executions
      SET status='confirming',confirmations=${confirmations},block_hash=${blockHash},
          block_height=${height},last_observed_at=now(),updated_at=now()
      WHERE withdrawal_id=${row.withdrawal_id}::uuid`;
    await sql`UPDATE multichain_withdrawal_requests SET status='confirming',
      updated_at=now() WHERE id=${row.withdrawal_id}::uuid`;
    if(confirmations>=required) {
      await sql`SELECT settle_native_network_withdrawal(
        ${row.withdrawal_id}::uuid,${confirmations},${blockHash},${height})`;
    }
  }
  return rows.length;
}

export function startNativeNetworkWithdrawalWorker() {
  if(!enabled) {
    console.log("V31 native network withdrawal worker is disabled.");
    return;
  }
  requiredConfiguration();
  if(running) return;
  sql=postgres(databaseUrl,{max:5,idle_timeout:10,connect_timeout:10});
  running=true;
  console.log("Starting V31 native reserve withdrawal worker. Broadcast gate:",broadcastEnabled);
  const loop=async()=>{
    if(stopped) return;
    try {
      await ensureV31Identity();
      const signed=await signOne();
      const broadcast=broadcastEnabled?await broadcastOne():false;
      await observeOneBatch();
      setTimeout(loop,(signed||broadcast)?250:LOOP_DELAY_MS);
    } catch(error) {
      console.error("V31 native withdrawal worker poll failed:",error?.message||"worker_error");
      setTimeout(loop,LOOP_DELAY_MS);
    }
  };
  setTimeout(loop,1000);
}

export async function stopNativeNetworkWithdrawalWorker() {
  stopped=true;
  if(sql) await sql.end({timeout:5});
}

if(import.meta.main) startNativeNetworkWithdrawalWorker();
