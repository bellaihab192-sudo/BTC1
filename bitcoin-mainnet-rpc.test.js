import { describe, expect, test } from "bun:test";
import { createBitcoinMainnetRpc, BITCOIN_MAINNET_GENESIS_HASH } from "./bitcoin-mainnet-rpc.js";

const env = {
  BITCOIN_MAINNET_RPC_URL: "http://btc-node.railway.internal:8332",
  BITCOIN_MAINNET_RPC_USER: "rpc-user",
  BITCOIN_MAINNET_RPC_PASSWORD: "rpc-secret",
  BITCOIN_MAINNET_RPC_WALLET: "treasury",
  BITCOIN_MAINNET_TREASURY_ADDRESSES: JSON.stringify(["bc1qtreasuryaddress0000000000000000000000000"])
};

function rpcMock(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return new Response(JSON.stringify({
      id: body.id,
      result: await handler(body.method, body.params),
      error: null
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl };
}

describe("private Bitcoin Core Mainnet RPC adapter", () => {
  test("refuses missing credentials, public RPC hosts and arbitrary URL paths", () => {
    expect(() => createBitcoinMainnetRpc({ env: {} })).toThrow(/credentials/);
    expect(() => createBitcoinMainnetRpc({ env: { ...env, BITCOIN_MAINNET_RPC_URL: "https://rpc.example.com" } })).toThrow(/private/);
    expect(() => createBitcoinMainnetRpc({ env: { ...env, BITCOIN_MAINNET_RPC_URL: "http://btc-node.railway.internal:8332/unsafe" } })).toThrow(/private/);
  });

  test("uses authenticated wallet-scoped RPC and verifies Bitcoin Mainnet genesis", async () => {
    const mock = rpcMock(async method => {
      if (method === "getblockchaininfo") return { chain: "main", blocks: 900000, bestblockhash: "a".repeat(64) };
      if (method === "getblockhash") return BITCOIN_MAINNET_GENESIS_HASH;
      throw new Error("unexpected RPC method " + method);
    });
    const rpc = createBitcoinMainnetRpc({ env, fetchImpl: mock.fetchImpl });
    const status = await rpc.verifyMainnet();
    expect(status.chain).toBe("main");
    expect(status.blocks).toBe(900000);
    expect(mock.calls[0].url).toBe("http://btc-node.railway.internal:8332/wallet/treasury");
    expect(mock.calls[0].init.headers.authorization).toBe("Basic " + Buffer.from("rpc-user:rpc-secret").toString("base64"));
    expect(mock.calls.map(x => x.body.method)).toEqual(["getblockchaininfo", "getblockhash"]);
  });

  test("rejects a non-Mainnet node before asking for fees", async () => {
    const mock = rpcMock(async method => method === "getblockchaininfo"
      ? { chain: "test", blocks: 1, bestblockhash: "b".repeat(64) }
      : BITCOIN_MAINNET_GENESIS_HASH);
    const rpc = createBitcoinMainnetRpc({ env, fetchImpl: mock.fetchImpl });
    await expect(rpc.estimateFee(6)).rejects.toThrow(/not on Bitcoin Mainnet/);
    expect(mock.calls.map(x => x.body.method)).toEqual(["getblockchaininfo"]);
  });

  test("converts Core BTC/kvB fee estimate to decimal sat/vB", async () => {
    const mock = rpcMock(async method => {
      if (method === "getblockchaininfo") return { chain: "main", blocks: 900000, bestblockhash: "a".repeat(64) };
      if (method === "getblockhash") return BITCOIN_MAINNET_GENESIS_HASH;
      if (method === "estimatesmartfee") return { feerate: 0.000125, blocks: 6 };
      throw new Error("unexpected RPC method " + method);
    });
    const fee = await createBitcoinMainnetRpc({ env, fetchImpl: mock.fetchImpl }).estimateFee(6);
    expect(fee).toEqual({ satPerVbyte: "12.5", estimatedBlocks: 6, source: "bitcoin-core-estimatesmartfee" });
  });

  test("returns only allowlisted UTXOs and exact integer satoshis, enforcing coinbase maturity", async () => {
    const address = JSON.parse(env.BITCOIN_MAINNET_TREASURY_ADDRESSES)[0];
    const mock = rpcMock(async method => {
      if (method === "getblockchaininfo") return { chain: "main", blocks: 900000, bestblockhash: "a".repeat(64) };
      if (method === "getblockhash") return BITCOIN_MAINNET_GENESIS_HASH;
      if (method === "listunspent") return [
        { txid: "c".repeat(64), vout: 0, amount: 0.01234567, address, scriptPubKey: "0014" + "11".repeat(20), confirmations: 12, spendable: true, solvable: true, safe: true, generated: false },
        { txid: "d".repeat(64), vout: 1, amount: 0.5, address, scriptPubKey: "0014" + "22".repeat(20), confirmations: 99, spendable: true, solvable: true, safe: true, generated: true }
      ];
      throw new Error("unexpected RPC method " + method);
    });
    const rows = await createBitcoinMainnetRpc({ env, fetchImpl: mock.fetchImpl }).listTreasuryUtxos(1);
    expect(rows[0].satoshis).toBe("1234567");
    expect(rows[0].eligible).toBe(true);
    expect(rows[1].eligible).toBe(false);
    const listCall = mock.calls.find(x => x.body.method === "listunspent");
    expect(listCall.body.params[2]).toEqual([address]);
    expect(listCall.body.params[3]).toBe(false);
  });

  test("rejects a UTXO returned for an address outside the treasury allowlist", async () => {
    const mock = rpcMock(async method => {
      if (method === "getblockchaininfo") return { chain: "main", blocks: 900000, bestblockhash: "a".repeat(64) };
      if (method === "getblockhash") return BITCOIN_MAINNET_GENESIS_HASH;
      if (method === "listunspent") return [{ txid: "e".repeat(64), vout: 0, amount: 0.1, address: "bc1qnotallowlisted", scriptPubKey: "51", confirmations: 10, spendable: true, solvable: true, safe: true }];
      throw new Error("unexpected RPC method " + method);
    });
    await expect(createBitcoinMainnetRpc({ env, fetchImpl: mock.fetchImpl }).listTreasuryUtxos()).rejects.toThrow(/out-of-allowlist/);
  });

  test("checks a specific outpoint with gettxout after Mainnet verification", async () => {
    const mock = rpcMock(async method => {
      if (method === "getblockchaininfo") return { chain: "main", blocks: 900000, bestblockhash: "a".repeat(64) };
      if (method === "getblockhash") return BITCOIN_MAINNET_GENESIS_HASH;
      if (method === "gettxout") return { value: 0.01 };
      throw new Error("unexpected RPC method " + method);
    });
    const exists = await createBitcoinMainnetRpc({ env, fetchImpl: mock.fetchImpl }).verifyOutpointUnspent("f".repeat(64), 2);
    expect(exists).toBe(true);
    expect(mock.calls.at(-1).body.params).toEqual(["f".repeat(64), 2, true]);
  });

  test("rejects RPC response ID mismatch", async () => {
    const rpc = createBitcoinMainnetRpc({ env, fetchImpl: async () => new Response(JSON.stringify({ id: 999, result: {}, error: null })) });
    await expect(rpc.verifyMainnet()).rejects.toThrow(/response ID mismatch/);
  });
});
