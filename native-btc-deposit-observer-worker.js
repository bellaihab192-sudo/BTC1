import { startNativeBtcDepositObserverSync } from "./native-btc-deposit-observer.js";

if (Bun.env.NATIVE_BTC_DEPOSIT_OBSERVER_ENABLED !== "true") {
  throw new Error("NATIVE_BTC_DEPOSIT_OBSERVER_ENABLED=true is required to start this worker");
}
if (!Bun.env.DATABASE_URL || !Bun.env.BTC_V31_NODE_URL ||
    !Bun.env.BTC_V31_CHAIN_ID || !Bun.env.BTC_V31_GENESIS_HASH) {
  throw new Error("DATABASE_URL and explicit BTC_V31_NODE_URL / BTC_V31_CHAIN_ID / BTC_V31_GENESIS_HASH are required");
}

console.log("Starting read-only native BTC Mainnet deposit observer; BNB settlement remains disabled.");
startNativeBtcDepositObserverSync();
