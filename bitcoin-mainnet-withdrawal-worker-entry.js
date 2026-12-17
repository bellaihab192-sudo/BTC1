import { startBitcoinMainnetWithdrawalWorker } from "./bitcoin-mainnet-withdrawal-worker.js";

if (Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED !== "true") {
  console.error("Bitcoin Mainnet withdrawal worker is disabled; set BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED=true only after production wallet, encryption key, and recovery controls are verified.");
  process.exit(0);
}

startBitcoinMainnetWithdrawalWorker().catch(error => {
  console.error("Bitcoin Mainnet withdrawal worker failed to start:", error?.message || String(error));
  process.exit(1);
});
