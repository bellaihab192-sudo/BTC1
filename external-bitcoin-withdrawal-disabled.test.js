import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const server = read("./server.js");
const wallet = read("./wallet.html");
const packageJson = JSON.parse(read("./package.json"));
const migration = read("./migrations/039_disable_external_bitcoin_core_withdrawals.sql");
describe("external Bitcoin Core withdrawal removal", () => {
  test("server permanently rejects external customer and admin withdrawal routes", () => {
    expect(server).toContain('url.pathname === "/api/v1/exchange/withdrawals"');
    expect(server).toContain("createUserNativeNetworkWithdrawal");
    expect(server).toContain("External Bitcoin Core withdrawal administration is disabled");
    expect(server).toContain(",410);");
    expect(server).not.toContain("createUserBitcoinMainnetWithdrawal");
    expect(server).not.toContain("startBitcoinMainnetWithdrawalSignerWorker");
    expect(server).not.toContain("/bridge/btc/broadcast");
  });
  test("wallet retains native BTC sending and removes external withdrawal UI", () => {
    expect(wallet).toContain('id="nativeSendCard"');
    expect(wallet).not.toContain("mainnetWithdrawal");
    expect(wallet).not.toContain("bitcoinWithdrawalCard");
    expect(wallet).not.toContain("bitcoinSendCard");
    expect(wallet).not.toContain("/api/v1/bitcoin/mainnet/withdrawals");
    expect(wallet).not.toContain("Bitcoin Mainnet الخارجية");
  });
  test("startup scripts no longer launch external withdrawal workers", () => {
    expect(packageJson.scripts["start:bitcoin-mainnet-withdrawal-signer"]).toBeUndefined();
    expect(packageJson.scripts["start:bitcoin-mainnet-withdrawal-broadcaster"]).toBeUndefined();
    expect(packageJson.scripts["start:bitcoin-mainnet-withdrawal-observer"]).toBeUndefined();
  });
  test("database disables external withdrawals and rejects new external requests", () => {
    expect(migration).toContain("withdrawal_enabled = FALSE");
    expect(migration).toContain("NEW.network_id = 'bitcoin-mainnet'");
    expect(migration).toContain("CREATE TRIGGER reject_external_bitcoin_core_withdrawals");
  });
});
