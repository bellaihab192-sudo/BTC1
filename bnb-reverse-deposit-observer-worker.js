import { startBnbReverseDepositObserver } from "./bnb-reverse-deposit-observer.js";

if (Bun.env.BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED !== "true") {
  throw new Error("BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED=true is required to start this worker");
}
if (!Bun.env.DATABASE_URL || !Bun.env.BNB_MAINNET_RPC_URL) {
  throw new Error("DATABASE_URL and BNB_MAINNET_RPC_URL are required");
}
if (!/^https:\/\//i.test(Bun.env.BNB_MAINNET_RPC_URL)) {
  throw new Error("BNB_MAINNET_RPC_URL must use HTTPS");
}
if (Bun.env.BNB_MAINNET_RPC_FALLBACK_URL && !/^https:\/\//i.test(Bun.env.BNB_MAINNET_RPC_FALLBACK_URL)) {
  throw new Error("BNB_MAINNET_RPC_FALLBACK_URL must use HTTPS");
}

console.log("Starting read-only BNB Mainnet reverse-deposit observer. Native BTC settlement remains disabled.");
startBnbReverseDepositObserver();
