import { describe, expect, it } from "bun:test";
import { createBitcoinMainnetWithdrawalObserver } from "./bitcoin-mainnet-withdrawal-observer.js";

const txid = "ab".repeat(32);
function harness(observation, rows = [{ withdrawal_id: "withdrawal-1", observed_txid: txid, status: "broadcast" }]) {
  const calls = [];
  const tx = async (parts, ...values) => {
    const query = parts.join(" ");
    calls.push({ query, values });
    if (query.includes("SELECT e.withdrawal_id")) return rows;
    return [{ state: observation.canonical ? (observation.confirmations >= 6 ? "confirmed" : observation.confirmations > 0 ? "confirming" : "broadcast") : "reorged" }];
  };
  const sql = Object.assign(() => {}, { begin: async (fn) => fn(tx) });
  const rpc = { verifyMainnet: async () => ({ chain: "main" }), verifyObserverReady: async () => ({ txindexSynced: true }), getTransactionObservation: async () => observation };
  return { observe: createBitcoinMainnetWithdrawalObserver({ sql, rpc }), calls };
}

describe("Bitcoin Mainnet withdrawal confirmation observer", () => {
  it("records mempool state as broadcast, not as a reorg", async () => {
    const h = harness({ txid, confirmations: 0, blockHash: null, blockHeight: null, canonical: true, inMempool: true });
    const result = await h.observe();
    expect(result.outcomes[0].state).toBe("broadcast");
    expect(h.calls[1].values[4]).toBe(true);
  });

  it("records canonical confirmations", async () => {
    const h = harness({ txid, confirmations: 8, blockHash: "cd".repeat(32), blockHeight: 900000, canonical: true });
    expect((await h.observe()).outcomes[0].state).toBe("confirmed");
    expect(h.calls.some(call => call.query.includes("settle_bitcoin_mainnet_withdrawal"))).toBe(true);
  });

  it("records a missing/noncanonical transaction as reorged", async () => {
    const h = harness({ txid, confirmations: 0, blockHash: null, blockHeight: null, canonical: false, inMempool: false });
    expect((await h.observe()).outcomes[0].state).toBe("reorged");
    expect(h.calls.some(call => call.query.includes("reverse_bitcoin_mainnet_withdrawal_settlement"))).toBe(true);
  });

  it("rejects a mismatched transaction observation", async () => {
    const h = harness({ txid: "ef".repeat(32), confirmations: 2, blockHash: "cd".repeat(32), blockHeight: 3, canonical: true });
    await expect(h.observe()).rejects.toThrow("invalid canonical withdrawal observation");
  });

  it("requires canonical block evidence for positive confirmations", async () => {
    const h = harness({ txid, confirmations: 3, blockHash: null, blockHeight: null, canonical: true });
    await expect(h.observe()).rejects.toThrow("missing canonical block evidence");
  });
});
