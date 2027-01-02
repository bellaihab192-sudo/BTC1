import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const wallet = readFileSync(new URL("./wallet.html", import.meta.url), "utf8");
const server = readFileSync(new URL("./server.js", import.meta.url), "utf8");
const packageJson = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

describe("native BTC wallet transfer only", () => {
  test("keeps the native V31 send flow", () => {
    expect(wallet).toContain('id="nativeSendCard"');
    expect(wallet).toContain('id="toAddress"');
    expect(wallet).toContain('id="sendAmount"');
    expect(wallet).toContain('id="send"');
    expect(wallet).toContain("داخل شبكة Bitcoin Mainnet (V31)");
    expect(wallet).toContain("هذا تحويل داخلي على شبكة V31 فقط");
    expect(wallet).not.toContain("إلى Binance أو أي محفظة");
    expect(wallet).not.toContain('id="createMainnetWithdrawal"');
  });

  test("removes all external Bitcoin Core withdrawal UI and API calls", () => {
    expect(wallet).not.toContain("mainnetWithdrawal");
    expect(wallet).not.toContain("bitcoinWithdrawalCard");
    expect(wallet).not.toContain("bitcoinSendCard");
    expect(wallet).not.toContain("/api/v1/exchange/withdrawals");
    expect(server).toContain("createUserNativeNetworkWithdrawal");
    expect(server).toContain("External Bitcoin Core withdrawal administration is disabled");
    expect(server).toContain(",410);");
    expect(server).not.toContain("createUserBitcoinMainnetWithdrawal");
    expect(server).toContain('url.pathname === "/api/v1/exchange/withdrawals"');
  });

  test("does not start external Bitcoin Core signer or broadcaster services", () => {
    expect(server).not.toContain("startBitcoinMainnetWithdrawalSignerWorker");
    expect(packageJson.scripts["start:bitcoin-mainnet-withdrawal-signer"]).toBeUndefined();
    expect(packageJson.scripts["start:bitcoin-mainnet-withdrawal-broadcaster"]).toBeUndefined();
    expect(packageJson.scripts["start:bitcoin-mainnet-withdrawal-observer"]).toBeUndefined();
  });
});
