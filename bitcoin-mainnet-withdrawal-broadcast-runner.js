import postgres from "postgres";
import { createBitcoinMainnetRpc } from "./bitcoin-mainnet-rpc.js";
import { createBitcoinMainnetWithdrawalBroadcastWorker } from "./bitcoin-mainnet-withdrawal-broadcast-worker.js";

// Permanently disabled: customer withdrawals use V31 native reserve UTXOs only.
const enabled = false;
const databaseUrl = Bun.env.DATABASE_URL || "";
const workerId = (Bun.env.BITCOIN_MAINNET_WITHDRAWAL_BROADCAST_WORKER_ID ||
  `btc-withdrawal-broadcast-${Bun.env.RAILWAY_REPLICA_ID || "replica"}`).slice(0,128);
const MAX_ATTEMPTS = 8;
const LEASE_SECONDS = 120;
const LOOP_DELAY_MS = 5000;
let sql;
let stopped = false;
let running = false;

// Reuse the official site's already-configured external RPC URL when a
// dedicated withdrawal-worker URL has not yet been provisioned. Credentials
// remain explicit; BITCOIN_RPC_TOKEN is intentionally not guessed as Basic Auth.
export function resolveBitcoinMainnetBroadcastRpcConfig(env = {}) {
  return {
    url: env.BITCOIN_MAINNET_RPC_URL || env.BITCOIN_RPC_URL || "",
    username: env.BITCOIN_MAINNET_RPC_USERNAME || "",
    password: env.BITCOIN_MAINNET_RPC_PASSWORD || "",
  };
}

export function createBitcoinMainnetBroadcastQueueProcessor({ sql, broadcast, workerId }) {
  if (typeof sql !== "function" || typeof sql.begin !== "function" ||
      typeof broadcast !== "function" || typeof workerId !== "string" || workerId.length < 3) {
    throw new Error("persistent SQL, broadcast operation, and worker identity are required");
  }
  return async function processOne() {
    const [job] = await sql`SELECT * FROM claim_bitcoin_mainnet_withdrawal_broadcast_job(${workerId},${LEASE_SECONDS})`;
    if (!job) return false;
    try {
      const result = await broadcast(job.withdrawal_id);
      if (!result?.broadcast || typeof result.txid !== "string" || !/^[0-9a-f]{64}$/.test(result.txid)) {
        throw new Error("broadcast worker did not acknowledge the persisted Bitcoin Mainnet TXID");
      }
      const updated = await sql`
        UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs
           SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,
               last_error_code=NULL,last_error_at=NULL,updated_at=now()
         WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
         RETURNING id
      `;
      if (!updated[0]) throw new Error("broadcast job lease was lost after node acknowledgement");
      return true;
    } catch {
      const blocked = Number(job.attempts) >= MAX_ATTEMPTS;
      const delaySeconds = Math.min(3600,30*(2**Math.min(Number(job.attempts),7)));
      await sql`
        UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs
           SET status=${blocked ? "blocked" : "retry"},
               available_at=now()+make_interval(secs=>${blocked ? 0 : delaySeconds}),
               lease_owner=NULL,lease_expires_at=NULL,
               last_error_code='bitcoin_mainnet_broadcast_or_recovery_failed',
               last_error_at=now(),updated_at=now()
         WHERE id=${job.job_id}::uuid AND status='leased' AND lease_owner=${workerId}
      `;
      return true;
    }
  };
}

export function startBitcoinMainnetWithdrawalBroadcastWorker() {
  if (!enabled) {
    console.log("Bitcoin Mainnet withdrawal broadcaster is disabled.");
    return;
  }
  if (!databaseUrl) throw new Error("DATABASE_URL is required for the Bitcoin Mainnet broadcaster");
  const rpcConfig = resolveBitcoinMainnetBroadcastRpcConfig(Bun.env);
  const rpc = createBitcoinMainnetRpc(rpcConfig);
  sql = postgres(databaseUrl,{max:3,idle_timeout:10,connect_timeout:10});
  const broadcast = createBitcoinMainnetWithdrawalBroadcastWorker({sql,rpc});
  const processOne = createBitcoinMainnetBroadcastQueueProcessor({sql,broadcast,workerId});
  if (running) return;
  running = true;
  console.log("Bitcoin Mainnet persisted-transaction broadcaster started; only signed queue entries are eligible.");
  const loop = async () => {
    if (stopped) return;
    try {
      const didWork = await processOne();
      setTimeout(loop,didWork ? 250 : LOOP_DELAY_MS);
    } catch {
      setTimeout(loop,LOOP_DELAY_MS);
    }
  };
  setTimeout(loop,1000);
}

export async function stopBitcoinMainnetWithdrawalBroadcastWorker() {
  stopped = true;
  if (sql) await sql.end({timeout:5});
}

if (import.meta.main) startBitcoinMainnetWithdrawalBroadcastWorker();
