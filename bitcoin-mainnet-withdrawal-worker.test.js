import { describe, expect, test } from "bun:test";
import { chooseInputs, isBitcoinMainnetBroadcastEnabled } from "./bitcoin-mainnet-withdrawal-worker.js";

describe("Bitcoin Mainnet withdrawal UTXO selection", () => {
  test("selects only wallet-spendable outpoints also verified in the reserve database", () => {
    const walletRows = [
      { txid: "aa".repeat(32), vout: 0, amountSatoshis: 70000000 },
      { txid: "bb".repeat(32), vout: 1, amountSatoshis: 90000000 },
      { txid: "cc".repeat(32), vout: 2, amountSatoshis: 50000000 }
    ];
    const verifiedRows = [
      { txid: "aa".repeat(32), output_index: 0, amount_satoshis: "70000000" },
      { txid: "cc".repeat(32), output_index: 2, amount_satoshis: "50000000" }
    ];
    expect(chooseInputs(walletRows, verifiedRows, "60000000", 10)).toEqual({
      inputs: [{ txid: "aa".repeat(32), vout: 0 }],
      totalSatoshis: "70000000"
    });
  });

  test("does not use unverified wallet UTXOs to cover a withdrawal", () => {
    const walletRows = [
      { txid: "aa".repeat(32), vout: 0, amountSatoshis: 90000000 }
    ];
    expect(() => chooseInputs(walletRows, [], "1000000", 5))
      .toThrow("insufficient verified spendable UTXOs");
  });

  test("requires enough value for both payout and a conservative fee allowance", () => {
    const walletRows = [
      { txid: "aa".repeat(32), vout: 0, amountSatoshis: 1000000 }
    ];
    const verifiedRows = [
      { txid: "aa".repeat(32), output_index: 0, amount_satoshis: "1000000" }
    ];
    expect(() => chooseInputs(walletRows, verifiedRows, "999000", 100))
      .toThrow("insufficient verified spendable UTXOs");
  });
});


describe("Bitcoin Mainnet withdrawal broadcast gate", () => {
  test("broadcast remains disabled unless explicitly enabled", () => {
    expect(isBitcoinMainnetBroadcastEnabled({})).toBe(false);
    expect(isBitcoinMainnetBroadcastEnabled({ BTC_MAINNET_BROADCAST_ENABLED: "false" })).toBe(false);
    expect(isBitcoinMainnetBroadcastEnabled({ BTC_MAINNET_BROADCAST_ENABLED: "true" })).toBe(true);
  });
});
