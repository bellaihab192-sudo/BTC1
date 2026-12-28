import { describe, expect, test } from "bun:test";
import { createBitcoinMainnetRpc } from "./bitcoin-mainnet-rpc.js";

function fakeFetch(result, calls = []) {
  return async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ result, error: null }) };
  };
}

describe("Bitcoin Mainnet JSON-RPC adapter", () => {
  test("requires explicit RPC credentials", () => {
    expect(() => createBitcoinMainnetRpc({ url: "http://127.0.0.1:8332", username: "", password: "x" })).toThrow();
  });

  test("verifies main chain and sends authenticated JSON-RPC", async () => {
    const calls = [];
    const rpc = createBitcoinMainnetRpc({
      url: "http://127.0.0.1:8332", username: "rpc-user", password: "secret",
      fetchImpl: fakeFetch({ chain: "main", blocks: 100, bestblockhash: "ab".repeat(32) }, calls),
    });
    expect((await rpc.verifyMainnet()).chain).toBe("main");
    expect(calls[0].method).toBe("getblockchaininfo");
  });

  test("rejects a non-main chain", async () => {
    const rpc = createBitcoinMainnetRpc({
      url: "http://127.0.0.1:18332", username: "u", password: "p",
      fetchImpl: fakeFetch({ chain: "test" }),
    });
    await expect(rpc.verifyMainnet()).rejects.toThrow("not on Bitcoin Mainnet");
  });

  test("normalizes gettxout value exactly to satoshis", async () => {
    const rpc = createBitcoinMainnetRpc({
      url: "http://127.0.0.1:8332", username: "u", password: "p",
      fetchImpl: fakeFetch({ value: 0.12345678, confirmations: 12, scriptPubKey: { hex: "0014abcd" } }),
    });
    expect(await rpc.getTxOut("ab".repeat(32), 0)).toEqual({
      spent: false, valueSatoshis: "12345678", scriptPubKeyHex: "0014abcd", confirmations: 12,
    });
  });

  test("returns null for a spent or unavailable output", async () => {
    const rpc = createBitcoinMainnetRpc({
      url: "http://127.0.0.1:8332", username: "u", password: "p", fetchImpl: fakeFetch(null),
    });
    expect(await rpc.getTxOut("ab".repeat(32), 1)).toBeNull();
  });

  test("returns testmempoolaccept decision without broadcasting", async () => {
    const rpc = createBitcoinMainnetRpc({
      url: "http://127.0.0.1:8332", username: "u", password: "p",
      fetchImpl: fakeFetch([{ allowed: true, txid: "cd".repeat(32) }]),
    });
    expect(await rpc.testMempoolAccept("02000000")).toEqual({
      allowed: true, txid: "cd".repeat(32), rejectReason: null,
    });
  });

  test("rejects RPC errors", async () => {
    const rpc = createBitcoinMainnetRpc({
      url: "http://127.0.0.1:8332", username: "u", password: "p",
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ result: null, error: { code: -1 } }) }),
    });
    await expect(rpc.verifyMainnet()).rejects.toThrow("RPC method failed");
  });
});
