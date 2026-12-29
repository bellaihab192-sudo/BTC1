import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const wallet = readFileSync(new URL("./wallet.html", import.meta.url), "utf8");

describe("official wallet Bitcoin Mainnet withdrawal UI", () => {
  test("submits authenticated withdrawal requests with an idempotency key", () => {
    expect(wallet).toContain('id="mainnetWithdrawalAddress"');
    expect(wallet).toContain('id="mainnetWithdrawalAmount"');
    expect(wallet).toContain("/api/v1/exchange/withdrawals");
    expect(wallet).toContain("'idempotency-key':idempotencyKey");
    expect(wallet).toContain("network:'bitcoin-mainnet',asset:'BTC'");
  });

  test("lists withdrawal request history without exposing private key material", () => {
    expect(wallet).toContain("/api/v1/exchange/withdrawals?limit=20");
    expect(wallet).toContain("credentials:'same-origin'");
    expect(wallet).toContain("لا تُدخل مفتاحك الخاص أو عبارة الاسترداد هنا.");
  });

  test("does not expose direct raw transaction broadcast controls", () => {
    expect(wallet).not.toContain('id="bitcoinRawTx"');
    expect(wallet).not.toContain('id="bitcoinBroadcast"');
    expect(wallet).not.toContain("$('bitcoinBroadcast').onclick");
  });

  test("clearly identifies that the current request API is not yet wired to the new signer queue", () => {
    expect(wallet).toContain("لم يُربط بعد بطابور عامل التوقيع الجديد");
    expect(wallet).toContain("لم يتم البث ولم يُنشأ TXID");
  });
});
