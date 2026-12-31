import postgres from "postgres";
import { createBitcoinMainnetRpc } from "./bitcoin-mainnet-rpc.js";
import { createBitcoinMainnetWithdrawalObserver } from "./bitcoin-mainnet-withdrawal-observer.js";

// Permanently disabled: customer withdrawals use V31 native reserve UTXOs only.
const enabled = false;
const databaseUrl = Bun.env.DATABASE_URL || "";
const LOOP_DELAY_MS = 15000;
let sql;
let stopped = false;
let running = false;

export function startBitcoinMainnetWithdrawalObserverWorker() {
  if (!enabled) {
    console.log("Bitcoin Mainnet withdrawal confirmation observer is disabled.");
    return;
  }
  if (!databaseUrl) throw new Error("DATABASE_URL is required for the Bitcoin Mainnet observer");
  const url = Bun.env.BITCOIN_MAINNET_RPC_URL || "";
  const username = Bun.env.BITCOIN_MAINNET_RPC_USERNAME || "";
  const password = Bun.env.BITCOIN_MAINNET_RPC_PASSWORD || "";
  const rpc = createBitcoinMainnetRpc({url,username,password});
  sql = postgres(databaseUrl,{max:3,idle_timeout:10,connect_timeout:10});
  const observe = createBitcoinMainnetWithdrawalObserver({sql,rpc});
  if (running) return;
  running = true;
  console.log("Bitcoin Mainnet confirmation/reorg observer started; txindex synchronization is required.");
  const loop = async () => {
    if (stopped) return;
    try {
      const result = await observe();
      if (result.observed) console.log("Bitcoin Mainnet withdrawal observations processed:",result.observed);
    } catch {
      console.error("Bitcoin Mainnet withdrawal observer is waiting for verified Mainnet RPC/txindex readiness.");
    }
    setTimeout(loop,LOOP_DELAY_MS);
  };
  setTimeout(loop,1000);
}

export async function stopBitcoinMainnetWithdrawalObserverWorker() {
  stopped = true;
  if (sql) await sql.end({timeout:5});
}

if (import.meta.main) startBitcoinMainnetWithdrawalObserverWorker();
