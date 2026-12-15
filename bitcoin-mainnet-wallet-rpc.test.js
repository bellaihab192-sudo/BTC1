import { describe, expect, test } from "bun:test";
import { BitcoinMainnetWalletRpc } from "./bitcoin-mainnet-wallet-rpc.js";

function rpcWith(results, env = {}) {
  const calls = [];
  const rpc = new BitcoinMainnetWalletRpc({
    endpoint: "http://127.0.0.1:8332",
    username: "test-user",
    password: "test-password",
    wallet: "reserve",
    fetchImpl: async (url, init) => {
      const request = JSON.parse(init.body);
      calls.push({ url: String(url), request });
      const result = typeof results === "function" ? results(request) : results[request.method];
      return Response.json({ result, error: null, id: request.id });
    }
  });
  return { rpc, calls, env };
}

describe("Bitcoin Mainnet wallet RPC adapter", () => {
  test("checks chain, sync state, and the configured wallet", async () => {
    const { rpc, calls } = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
      getwalletinfo: { walletname: "reserve" }
    });
    expect(await rpc.readiness()).toEqual({
      ready: true, chain: "main", blocks: 900000, headers: 900000, wallet: "reserve"
    });
    expect(calls.map(x => x.request.method)).toEqual(["getblockchaininfo", "getwalletinfo"]);
    expect(calls[1].url).toContain("/wallet/reserve");
  });

  test("rejects testnet even when the wallet responds", async () => {
    const { rpc } = rpcWith({
      getblockchaininfo: { chain: "test", initialblockdownload: false, blocks: 10, headers: 10 },
      getwalletinfo: { walletname: "reserve" }
    });
    await expect(rpc.readiness()).rejects.toThrow("not connected to Bitcoin Mainnet");
  });

  test("rejects an initial block download node", async () => {
    const { rpc } = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: true, blocks: 10, headers: 20 },
      getwalletinfo: { walletname: "reserve" }
    });
    await expect(rpc.readiness()).rejects.toThrow("not fully synchronized");
  });

  test("rejects a wallet name mismatch", async () => {
    const { rpc } = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 10, headers: 10 },
      getwalletinfo: { walletname: "different-wallet" }
    });
    await expect(rpc.readiness()).rejects.toThrow("wallet is not loaded");
  });

  test("converts a conservative Mainnet fee estimate to rounded-up sat/vB", async () => {
    const { rpc, calls } = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
      getwalletinfo: { walletname: "reserve" },
      estimatesmartfee: { feerate: 0.00012345, errors: [] }
    });
    expect(await rpc.estimateFeeRateSatPerVbyte(6)).toEqual({
      network: "bitcoin-mainnet",
      targetBlocks: 6,
      satPerVbyte: 13,
      source: "bitcoincore-estimatesmartfee",
      errors: []
    });
    expect(calls.at(-1).request).toMatchObject({
      method: "estimatesmartfee",
      params: [6, "CONSERVATIVE"]
    });
  });

  test("fails closed when the fee estimate is missing or excessive", async () => {
    const missing = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
      getwalletinfo: { walletname: "reserve" },
      estimatesmartfee: { errors: ["insufficient data"] }
    }).rpc;
    await expect(missing.estimateFeeRateSatPerVbyte()).rejects.toThrow("fee estimate is unavailable");

    const excessive = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
      getwalletinfo: { walletname: "reserve" },
      estimatesmartfee: { feerate: 0.06 }
    }).rpc;
    await expect(excessive.estimateFeeRateSatPerVbyte()).rejects.toThrow("outside policy bounds");
  });

  test("rejects an invalid fee confirmation target before RPC access", async () => {
    const { rpc, calls } = rpcWith({});
    await expect(rpc.estimateFeeRateSatPerVbyte(0)).rejects.toThrow("invalid Bitcoin fee confirmation target");
    expect(calls).toHaveLength(0);
  });

  test("does not expose RPC error details", async () => {
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async () => Response.json({ result: null, error: { code: -18, message: "sensitive backend detail" }, id: 1 })
    });
    await expect(rpc.call("getwalletinfo", [], { wallet: true })).rejects.toThrow("Bitcoin Core RPC rejected");
  });
});
