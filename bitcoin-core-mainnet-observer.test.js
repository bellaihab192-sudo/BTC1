import { describe, expect, test } from "bun:test";
import {
  BITCOIN_MAINNET_GENESIS,
  BitcoinCoreRpcError,
  createBitcoinCoreMainnetObserver,
  classifyMainnetTransactionObservation
} from "./bitcoin-core-mainnet-observer.js";

function mockFetch(results) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      calls.push(request);
      const value = results[request.method];
      return new Response(JSON.stringify({ result: value, error: null, id: request.id }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
  };
}

describe("Bitcoin Core Mainnet read-only observer", () => {
  test("checks chain, genesis, height and mempool before reporting ready", async () => {
    const mock = mockFetch({
      getblockchaininfo: { chain: "main" },
      getblockhash: BITCOIN_MAINNET_GENESIS,
      getblockcount: 900000,
      getmempoolinfo: { size: 12 },
      getindexinfo: { txindex: { synced: true } }
    });
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332/",
      username: "rpcuser",
      password: "rpcpass",
      fetchImpl: mock.fetchImpl
    });
    const state = await observer.inspectMainnet();
    expect(state.network).toBe("bitcoin-mainnet");
    expect(state.blockHeight).toBe(900000);
    expect(state.mempoolTransactions).toBe(12);
    expect(state.signingEnabled).toBe(false);
    expect(state.broadcastEnabled).toBe(false);
    expect(mock.calls.map(call => call.method)).toEqual([
      "getblockchaininfo", "getblockhash", "getblockcount", "getmempoolinfo", "getindexinfo"
    ]);
  });

  test("rejects Testnet even when RPC is reachable", async () => {
    const mock = mockFetch({ getblockchaininfo: { chain: "test" } });
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332",
      username: "u",
      password: "p",
      fetchImpl: mock.fetchImpl
    });
    await expect(observer.inspectMainnet()).rejects.toMatchObject({ code: "WRONG_NETWORK" });
  });

  test("rejects a mismatched genesis hash", async () => {
    const mock = mockFetch({
      getblockchaininfo: { chain: "main" },
      getblockhash: "00".repeat(32)
    });
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332",
      username: "u",
      password: "p",
      fetchImpl: mock.fetchImpl
    });
    await expect(observer.inspectMainnet()).rejects.toMatchObject({ code: "GENESIS_MISMATCH" });
  });

  test("blocks every RPC method outside the read-only allowlist", async () => {
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332",
      username: "u",
      password: "p",
      fetchImpl: async () => { throw new Error("must not call network"); }
    });
    await expect(observer.rpc("sendrawtransaction", ["deadbeef"]))
      .rejects.toMatchObject({ code: "METHOD_BLOCKED" });
    await expect(observer.rpc("stop")).rejects.toMatchObject({ code: "METHOD_BLOCKED" });
  });

  test("requires credentials and rejects URLs with embedded credentials", () => {
    expect(() => createBitcoinCoreMainnetObserver({ url: "http://127.0.0.1:8332" }))
      .toThrow(BitcoinCoreRpcError);
    expect(() => createBitcoinCoreMainnetObserver({
      url: "http://user:pass@127.0.0.1:8332", username: "u", password: "p"
    })).toThrow(/without embedded credentials/);
  });
});


describe("Bitcoin Mainnet transaction observation classification", () => {
  test("distinguishes mempool, confirming and six-confirmation finality", () => {
    expect(classifyMainnetTransactionObservation({
      confirmations: 0, inMempool: true
    })).toBe("broadcast");
    expect(classifyMainnetTransactionObservation({
      confirmations: 2, inMempool: false,
      blockHash: "ab".repeat(32), blockHeight: 900001
    })).toBe("confirming");
    expect(classifyMainnetTransactionObservation({
      confirmations: 6, inMempool: false,
      blockHash: "cd".repeat(32), blockHeight: 899997
    })).toBe("confirmed");
  });

  test("marks negative confirmations as conflicted", () => {
    expect(classifyMainnetTransactionObservation({
      confirmations: -1, inMempool: false
    })).toBe("conflicted");
  });

  test("does not call an absent transaction broadcast; detects a reorg after prior mining", () => {
    expect(classifyMainnetTransactionObservation({
      confirmations: 0, inMempool: false
    })).toBe("unknown");
    expect(classifyMainnetTransactionObservation({
      confirmations: 0, inMempool: false
    }, "confirming")).toBe("reorged");
  });

  test("rejects malformed mined observations", () => {
    expect(() => classifyMainnetTransactionObservation({
      confirmations: 1, inMempool: false
    })).toThrow(/missing block identity/);
    expect(() => classifyMainnetTransactionObservation({
      confirmations: 0, inMempool: true, blockHash: "ab".repeat(32)
    })).toThrow(/cannot have block identity/);
  });
});


describe("Bitcoin Core TXID inspection", () => {
  test("reads mempool and mined transaction data without write RPCs", async () => {
    const calls = [];
    const txid = "11".repeat(32);
    const blockHash = "22".repeat(32);
    const values = {
      getrawmempool: [txid],
      getrawtransaction: { txid, confirmations: 0 },
    };
    const fetchImpl = async (_url, options) => {
      const request = JSON.parse(options.body);
      calls.push(request);
      return new Response(JSON.stringify({
        result: values[request.method], error: null, id: request.id
      }), { status: 200 });
    };
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332", username: "u", password: "p", fetchImpl
    });
    const pending = await observer.inspectTransaction(txid);
    expect(pending.state).toBe("broadcast");
    expect(pending.inMempool).toBe(true);
    expect(calls.every(call => ["getrawmempool", "getrawtransaction"].includes(call.method))).toBe(true);

    values.getrawmempool = [];
    values.getrawtransaction = { txid, confirmations: 7, blockhash: blockHash };
    values.getblockheader = { height: 899994 };
    const mined = await observer.inspectTransaction(txid, blockHash);
    expect(mined.state).toBe("confirmed");
    expect(mined.blockHeight).toBe(899994);
    expect(calls.at(-1).method).toBe("getblockheader");
  });


  test("classifies a previously mined transaction as reorged only when its old block is stale", async () => {
    const txid = "33".repeat(32);
    const oldBlock = "44".repeat(32);
    const calls = [];
    const fetchImpl = async (_url, options) => {
      const request = JSON.parse(options.body);
      calls.push(request.method);
      if (request.method === "getrawmempool") {
        return new Response(JSON.stringify({ result: [], error: null, id: request.id }));
      }
      if (request.method === "getrawtransaction") {
        return new Response(JSON.stringify({
          result: null, error: { code: -5, message: "No such mempool or blockchain transaction" },
          id: request.id
        }));
      }
      if (request.method === "getblockheader") {
        return new Response(JSON.stringify({
          result: { confirmations: -3 }, error: null, id: request.id
        }));
      }
      throw new Error("unexpected RPC method " + request.method);
    };
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332", username: "u", password: "p", fetchImpl
    });
    const result = await observer.inspectTransaction(txid, oldBlock, "confirmed");
    expect(result.state).toBe("reorged");
    expect(calls).toEqual(["getrawmempool", "getrawtransaction", "getblockheader"]);
  });

  test("rejects malformed TXIDs before making an RPC request", async () => {
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332", username: "u", password: "p",
      fetchImpl: async () => { throw new Error("network must not be called"); }
    });
    await expect(observer.inspectTransaction("not-a-txid"))
      .rejects.toMatchObject({ code: "INVALID_TXID" });
  });
});

describe("Bitcoin Core txindex readiness", () => {
  test("does not report observer ready until txindex is synchronized", async () => {
    const mock = mockFetch({
      getblockchaininfo: { chain: "main" },
      getblockhash: BITCOIN_MAINNET_GENESIS,
      getblockcount: 900000,
      getmempoolinfo: { size: 0 },
      getindexinfo: { txindex: { synced: false } }
    });
    const observer = createBitcoinCoreMainnetObserver({
      url: "http://127.0.0.1:8332", username: "u", password: "p",
      fetchImpl: mock.fetchImpl
    });
    await expect(observer.inspectMainnet())
      .rejects.toMatchObject({ code: "TXINDEX_NOT_READY" });
  });
});
