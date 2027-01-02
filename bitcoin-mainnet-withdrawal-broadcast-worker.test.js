import { describe, expect, it } from "bun:test";
import { Transaction } from "bitcoinjs-lib";
import { createBitcoinMainnetWithdrawalBroadcastWorker } from "./bitcoin-mainnet-withdrawal-broadcast-worker.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const tx = new Transaction();
tx.addInput(Buffer.from("11".repeat(32), "hex").reverse(), 0);
tx.addOutput(Buffer.from("0014" + "22".repeat(20), "hex"), 1000);
const rawTxHex = tx.toHex();
const txid = tx.getId();

function harness({ status = "signed_persisted", withdrawalStatus = "broadcasting", observedTxid = null,
  send = async () => txid,
  recover = async () => { const error = new Error("not found"); error.rpcCode = -5; throw error; },
  preflight = async () => ({ allowed: true, txid, rejectReason: null }) } = {}) {
  const calls = [];
  const row = { signed_raw_tx_hex: rawTxHex, expected_txid: txid, observed_txid: observedTxid,
    status, withdrawal_status: withdrawalStatus, network_id: "bitcoin-mainnet", asset_id: "btc-native" };
  const txSql = async (parts, ...values) => {
    const query = parts.join(" ");
    calls.push({ query, values });
    if (query.includes("SELECT e.signed_raw_tx_hex")) return [row];
    return [];
  };
  const sql = Object.assign(() => {}, { begin: async (fn) => fn(txSql) });
  const rpc = { verifyMainnet: async () => ({ chain: "main" }), testMempoolAccept: preflight,
    sendRawTransaction: send, getRawTransaction: recover };
  return { worker: createBitcoinMainnetWithdrawalBroadcastWorker({ sql, rpc }), calls };
}

describe("Bitcoin Mainnet persisted withdrawal broadcast worker", () => {
  it("broadcasts only the persisted transaction and acknowledges the matching TXID", async () => {
    const h = harness();
    expect(await h.worker(id)).toEqual({ txid, broadcast: true, alreadyAcknowledged: false });
    expect(h.calls.some((x) => x.query.includes("mark_bitcoin_mainnet_withdrawal_broadcast"))).toBe(true);
  });

  it("refuses direct injection when the external Mainnet mempool preflight rejects", async () => {
    let sent = false;
    const h = harness({
      preflight: async () => ({ allowed: false, txid, rejectReason: "missing-inputs" }),
      send: async () => { sent = true; return txid; }
    });
    await expect(h.worker(id)).rejects.toThrow("missing-inputs");
    expect(sent).toBe(false);
    expect(h.calls.some((x) => x.query.includes("mark_bitcoin_mainnet_withdrawal_broadcast"))).toBe(false);
  });

  it("refuses direct injection when mempool preflight returns a different TXID", async () => {
    let sent = false;
    const h = harness({
      preflight: async () => ({ allowed: true, txid: "ff".repeat(32) }),
      send: async () => { sent = true; return txid; }
    });
    await expect(h.worker(id)).rejects.toThrow("preflight rejected or mismatched");
    expect(sent).toBe(false);
  });

  it("recovers a lost broadcast response only when Core proves the exact raw transaction", async () => {
    const h = harness({
      send: async () => { throw new Error("connection reset"); },
      recover: async () => ({ txid, rawTxHex })
    });
    expect((await h.worker(id)).txid).toBe(txid);
  });

  it("recognizes an already-known exact transaction before mempool preflight and never rebroadcasts it", async () => {
    let preflightCalled = false;
    let sendCalled = false;
    const h = harness({
      recover: async () => ({ txid, rawTxHex }),
      preflight: async () => { preflightCalled = true; return { allowed: false, txid, rejectReason: "txn-already-in-mempool" }; },
      send: async () => { sendCalled = true; return txid; }
    });
    expect((await h.worker(id)).txid).toBe(txid);
    expect(preflightCalled).toBe(false);
    expect(sendCalled).toBe(false);
  });

  it("fails closed when transaction lookup has an ambiguous RPC error", async () => {
    const h = harness({
      recover: async () => { const error = new Error("rpc timeout"); error.rpcCode = -28; throw error; }
    });
    await expect(h.worker(id)).rejects.toThrow("rpc timeout");
    expect(h.calls.some((x) => x.query.includes("mark_bitcoin_mainnet_withdrawal_broadcast"))).toBe(false);
  });

  it("does not acknowledge an unknown transaction after a broadcast error", async () => {
    const h = harness({ send: async () => { throw new Error("connection reset"); }, recover: async () => { const error = new Error("not found"); error.rpcCode = -5; throw error; } });
    await expect(h.worker(id)).rejects.toThrow("connection reset");
    expect(h.calls.some((x) => x.query.includes("mark_bitcoin_mainnet_withdrawal_broadcast"))).toBe(false);
  });

  it("rejects a TXID mismatch returned by Core", async () => {
    const h = harness({ send: async () => "ff".repeat(32) });
    await expect(h.worker(id)).rejects.toThrow("different from the persisted");
  });

  it("does not rebroadcast an already acknowledged transaction", async () => {
    let sent = false;
    const h = harness({ status: "broadcast", withdrawalStatus: "broadcast", observedTxid: txid,
      send: async () => { sent = true; return txid; } });
    expect((await h.worker(id)).alreadyAcknowledged).toBe(true);
    expect(sent).toBe(false);
  });
});
