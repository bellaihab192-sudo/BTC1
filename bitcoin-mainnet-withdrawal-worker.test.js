import { describe, expect, test } from "bun:test";
import { chooseInputs, isBitcoinMainnetBroadcastEnabled, processBitcoinMainnetWithdrawalOnce } from "./bitcoin-mainnet-withdrawal-worker.js";

// The allowlist proof includes the exact output script, not only its outpoint and value.
describe("Bitcoin Mainnet withdrawal UTXO selection", () => {
  test("selects only wallet-spendable outpoints also verified in the reserve database", () => {
    const walletRows = [
      { txid: "aa".repeat(32), vout: 0, amountSatoshis: 70000000, scriptPubKey: "0014aabb" },
      { txid: "bb".repeat(32), vout: 1, amountSatoshis: 90000000, scriptPubKey: "0014bbcc" },
      { txid: "cc".repeat(32), vout: 2, amountSatoshis: 50000000, scriptPubKey: "0014ccdd" }
    ];
    const verifiedRows = [
      { txid: "aa".repeat(32), output_index: 0, amount_satoshis: "70000000", script_pub_key: "0014aabb" },
      { txid: "cc".repeat(32), output_index: 2, amount_satoshis: "50000000", script_pub_key: "0014ccdd" }
    ];
    expect(chooseInputs(walletRows, verifiedRows, "60000000", 10)).toEqual({
      inputs: [{ txid: "aa".repeat(32), vout: 0 }],
      totalSatoshis: "70000000"
    });
  });

  test("rejects a wallet UTXO whose script does not match the verified reserve address", () => {
    const walletRows = [
      { txid: "dd".repeat(32), vout: 0, amountSatoshis: 90000000, scriptPubKey: "0014dead" }
    ];
    const verifiedRows = [
      { txid: "dd".repeat(32), output_index: 0, amount_satoshis: "90000000", script_pub_key: "0014beef" }
    ];
    expect(() => chooseInputs(walletRows, verifiedRows, "1000000", 5))
      .toThrow("insufficient verified spendable UTXOs");
  });

  test("does not use unverified wallet UTXOs to cover a withdrawal", () => {
    const walletRows = [
      { txid: "aa".repeat(32), vout: 0, amountSatoshis: 90000000, scriptPubKey: "0014aabb" }
    ];
    expect(() => chooseInputs(walletRows, [], "1000000", 5))
      .toThrow("insufficient verified spendable UTXOs");
  });

  test("requires enough value for both payout and a conservative fee allowance", () => {
    const walletRows = [
      { txid: "aa".repeat(32), vout: 0, amountSatoshis: 1000000, scriptPubKey: "0014aabb" }
    ];
    const verifiedRows = [
      { txid: "aa".repeat(32), output_index: 0, amount_satoshis: "1000000", script_pub_key: "0014aabb" }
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

  test("never calls broadcast for a signed and persisted withdrawal while broadcasting is disabled", async () => {
    const previous = {
      worker: Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED,
      broadcast: Bun.env.BTC_MAINNET_BROADCAST_ENABLED,
      key: Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY
    };
    Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED = "true";
    Bun.env.BTC_MAINNET_BROADCAST_ENABLED = "false";
    Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY = "11".repeat(32);

    const persistedSignedWithdrawal = {
      id: "withdrawal-signed-disabled-gate",
      status: "signed",
      unified_request_id: "canonical-request-id",
      destination_address: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      destination_script_pub_key: "76a914000000000000000000000000000000000000000088ac",
      amount_satoshis: "25000",
      network_fee_satoshis: "500",
      required_confirmations: 6,
      unsigned_psbt: "already-signed-fixture",
      draft_inputs: [{ txid: "ab".repeat(32), vout: 0 }],
      draft_fee_satoshis: "500",
      signed_raw_tx_ciphertext: "persisted-ciphertext",
      signed_raw_tx_nonce: "persisted-nonce",
      signed_raw_tx_tag: "persisted-tag",
      payout_txid: "cd".repeat(32),
      ledger_reservation_journal_id: "reservation-journal-id",
      user_id: "user-id",
      leaseToken: "worker-lease-token"
    };
    const fakeSql = async (strings) => {
      const query = strings.join(" ");
      if (query.includes("SELECT id::text, status")) {
        return [{ id: persistedSignedWithdrawal.id, status: "signed" }];
      }
      if (query.includes("RETURNING id::text, status")) return [persistedSignedWithdrawal];
      return [];
    };
    fakeSql.begin = async callback => callback(fakeSql);

    let broadcastCalls = 0;
    const rpc = {
      broadcastFinalizedTransaction: async () => {
        broadcastCalls += 1;
        return { txid: persistedSignedWithdrawal.payout_txid };
      }
    };

    try {
      const result = await processBitcoinMainnetWithdrawalOnce({ sql: fakeSql, rpc });
      expect(result).toEqual({
        processed: false,
        reason: "broadcast-disabled",
        withdrawalId: persistedSignedWithdrawal.id
      });
      expect(broadcastCalls).toBe(0);
    } finally {
      if (previous.worker === undefined) delete Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED;
      else Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED = previous.worker;
      if (previous.broadcast === undefined) delete Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
      else Bun.env.BTC_MAINNET_BROADCAST_ENABLED = previous.broadcast;
      if (previous.key === undefined) delete Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY;
      else Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY = previous.key;
    }
  });
});
