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

  test("lists only confirmed spendable UTXOs from the loaded official wallet", async () => {
    const calls = [];
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        calls.push(request);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          listunspent: [{
            txid: "ab".repeat(32), vout: 3, amount: 0.25, confirmations: 12,
            scriptPubKey: "0014" + "11".repeat(20), address: "bc1qexample",
            spendable: true
          }]
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    expect(await rpc.listSpendableUtxos({ minConfirmations: 6 })).toEqual([{
      txid: "ab".repeat(32), vout: 3, amountSatoshis: 25000000,
      confirmations: 12, scriptPubKey: "0014" + "11".repeat(20), address: "bc1qexample"
    }]);
    expect(calls.at(-1)).toMatchObject({
      method: "listunspent", params: [6, 9999999, [], true]
    });
  });

  test("rejects a non-spendable wallet UTXO", async () => {
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          listunspent: [{
            txid: "ab".repeat(32), vout: 3, amount: 0.25, confirmations: 12,
            scriptPubKey: "0014" + "11".repeat(20), spendable: false
          }]
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    await expect(rpc.listSpendableUtxos()).rejects.toThrow("unsafe or incomplete UTXO");
  });

  test("creates an unsigned fixed-input PSBT with the exact Core fee before reservation", async () => {
    const { rpc, calls } = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
      getwalletinfo: { walletname: "reserve" },
      walletcreatefundedpsbt: { psbt: "cHNidP8BAFICAAAAAAAA", fee: 0.00001234, changepos: 1 }
    });
    const draft = await rpc.createWithdrawalPsbtDraft({
      inputs: [{ txid: "ab".repeat(32), vout: 1 }],
      destinationAddress: "bc1q" + "a".repeat(38),
      amountSatoshis: 100000,
      feeRateSatPerVbyte: 13
    });
    expect(draft).toMatchObject({ network: "bitcoin-mainnet", feeSatoshis: 1234, inputCount: 1 });
    expect(calls.at(-1).request.params[3]).toMatchObject({
      add_inputs: false, lockUnspents: false, replaceable: false, fee_rate: 0.00013
    });
  });

  test("locks only the exact database-reserved outpoints after reservation", async () => {
    const { rpc, calls } = rpcWith({
      getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
      getwalletinfo: { walletname: "reserve" },
      lockunspent: true
    });
    expect(await rpc.lockReservedUtxos([{ txid: "ab".repeat(32), vout: 4 }])).toEqual({ locked: true, count: 1 });
    expect(calls.at(-1).request).toMatchObject({
      method: "lockunspent",
      params: [false, [{ txid: "ab".repeat(32), vout: 4 }]]
    });
  });

  test("recognizes the exact already-broadcast transaction after a worker restart", async () => {
    const txid = "cd".repeat(32);
    const calls = [];
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        calls.push(request.method);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          decoderawtransaction: { txid },
          getmempoolentry: { vsize: 120 }
        };
        if (request.method === "sendrawtransaction") {
          return Response.json({ result: null, error: { code: -27, message: "already in mempool" }, id: request.id });
        }
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    const prior = Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
    Bun.env.BTC_MAINNET_BROADCAST_ENABLED = "true";
    try {
      expect(await rpc.broadcastFinalizedTransaction("02000000000100000000000000000000")).toEqual({
        txid, network: "bitcoin-mainnet", alreadyKnown: true
      });
      expect(calls).toContain("getmempoolentry");
    } finally {
      if (prior === undefined) delete Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
      else Bun.env.BTC_MAINNET_BROADCAST_ENABLED = prior;
    }
  });

  test("does not treat a wallet-known but unconfirmed transaction as broadcast after mempool lookup fails", async () => {
    const txid = "ef".repeat(32);
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        if (request.method === "getblockchaininfo") return Response.json({ result: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 }, error: null, id: request.id });
        if (request.method === "getwalletinfo") return Response.json({ result: { walletname: "reserve" }, error: null, id: request.id });
        if (request.method === "decoderawtransaction") return Response.json({ result: { txid }, error: null, id: request.id });
        if (request.method === "sendrawtransaction") return Response.json({ result: null, error: { code: -26, message: "mempool rejection" }, id: request.id });
        if (request.method === "getmempoolentry") return Response.json({ result: null, error: { code: -5, message: "not in mempool" }, id: request.id });
        if (request.method === "gettransaction") return Response.json({ result: { confirmations: 0 }, error: null, id: request.id });
        throw new Error("unexpected RPC method " + request.method);
      }
    });
    const prior = Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
    Bun.env.BTC_MAINNET_BROADCAST_ENABLED = "true";
    try {
      await expect(rpc.broadcastFinalizedTransaction("02000000000100000000000000000000")).rejects.toThrow("Bitcoin Core RPC rejected the request");
    } finally {
      if (prior === undefined) delete Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
      else Bun.env.BTC_MAINNET_BROADCAST_ENABLED = prior;
    }
  });

  test("rejects an invalid fee confirmation target before RPC access", async () => {
    const { rpc, calls } = rpcWith({});
    await expect(rpc.estimateFeeRateSatPerVbyte(0)).rejects.toThrow("invalid Bitcoin fee confirmation target");
    expect(calls).toHaveLength(0);
  });

  test("signs and finalizes a fixed-input withdrawal and verifies its exact output", async () => {
    const txid = "ab".repeat(32);
    const script = "0014" + "11".repeat(20);
    const calls = [];
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        calls.push(request);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          walletcreatefundedpsbt: { psbt: "cHNidP8BAFICAAAA", fee: 0.00001, changepos: 1 },
          walletprocesspsbt: { psbt: "cHNidP8BAFICAAAAc2ln", complete: true },
          finalizepsbt: { hex: "02000000000100000000000000000000", complete: true },
          decoderawtransaction: {
            txid,
            vin: [{ txid: "cd".repeat(32), vout: 2 }],
            vout: [{ value: 0.001, scriptPubKey: { hex: script } }]
          }
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    const result = await rpc.createSignFinalizeWithdrawalPsbt({
      inputs: [{ txid: "cd".repeat(32), vout: 2 }],
      destinationAddress: "bc1q" + "a".repeat(38),
      destinationScriptPubKey: script,
      amountSatoshis: 100000,
      feeRateSatPerVbyte: 12
    });
    expect(result).toMatchObject({ network: "bitcoin-mainnet", txid, feeSatoshis: 1000, inputCount: 1 });
    expect(calls.map(call => call.method)).toEqual([
      "getblockchaininfo", "getwalletinfo", "walletcreatefundedpsbt",
      "walletprocesspsbt", "finalizepsbt", "decoderawtransaction"
    ]);
    expect(calls[2].params[3]).toMatchObject({
      add_inputs: false, includeWatching: false, lockUnspents: true,
      replaceable: false, fee_rate: 0.00012
    });
  });

  test("signs the stored PSBT only when exact destination and fee still match the reservation", async () => {
    const inputTxid = "cd".repeat(32);
    const txid = "ab".repeat(32);
    const destinationScript = "0014" + "11".repeat(20);
    const changeScript = "0014" + "22".repeat(20);
    const calls = [];
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        calls.push(request.method);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          walletprocesspsbt: { psbt: "cHNidP8BAFICAAAAAAAAc2ln", complete: true },
          finalizepsbt: { hex: "02000000000100000000000000000000", complete: true },
          decoderawtransaction: {
            txid,
            vin: [{ txid: inputTxid, vout: 2 }],
            vout: [
              { value: 0.001, scriptPubKey: { hex: destinationScript } },
              { value: 0.24898766, scriptPubKey: { hex: changeScript } }
            ]
          },
          gettxout: { value: 0.25 }
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    const result = await rpc.signFinalizePreparedWithdrawalPsbt({
      psbt: "cHNidP8BAFICAAAAAAAA",
      inputs: [{ txid: inputTxid, vout: 2 }],
      destinationScriptPubKey: destinationScript,
      amountSatoshis: 100000,
      expectedFeeSatoshis: 1234
    });
    expect(result).toMatchObject({ txid, feeSatoshis: 1234, inputCount: 1 });
    expect(calls).toContain("gettxout");
  });

  test("rejects a second output to the withdrawal destination even if only one equals the requested amount", async () => {
    const inputTxid = "cd".repeat(32);
    const script = "0014" + "11".repeat(20);
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          walletprocesspsbt: { psbt: "cHNidP8BAFICAAAAAAAAc2ln", complete: true },
          finalizepsbt: { hex: "02000000000100000000000000000000", complete: true },
          decoderawtransaction: {
            txid: "ab".repeat(32),
            vin: [{ txid: inputTxid, vout: 2 }],
            vout: [
              { value: 0.001, scriptPubKey: { hex: script } },
              { value: 0.0001, scriptPubKey: { hex: script } }
            ]
          },
          gettxout: { value: 0.0012 }
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    await expect(rpc.signFinalizePreparedWithdrawalPsbt({
      psbt: "cHNidP8BAFICAAAAAAAA",
      inputs: [{ txid: inputTxid, vout: 2 }],
      destinationScriptPubKey: script,
      amountSatoshis: 100000,
      expectedFeeSatoshis: 10000
    })).rejects.toThrow("exact requested Mainnet destination and amount");
  });

  test("rejects a finalized transaction whose inputs differ from reserved UTXOs", async () => {
    const script = "0014" + "11".repeat(20);
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          walletcreatefundedpsbt: { psbt: "cHNidP8BAFICAAAA", fee: 0.00001, changepos: 1 },
          walletprocesspsbt: { psbt: "cHNidP8BAFICAAAAc2ln", complete: true },
          finalizepsbt: { hex: "02000000000100000000000000000000", complete: true },
          decoderawtransaction: {
            txid: "ab".repeat(32),
            vin: [{ txid: "ee".repeat(32), vout: 9 }],
            vout: [{ value: 0.001, scriptPubKey: { hex: script } }]
          }
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    await expect(rpc.createSignFinalizeWithdrawalPsbt({
      inputs: [{ txid: "cd".repeat(32), vout: 2 }],
      destinationAddress: "bc1q" + "a".repeat(38),
      destinationScriptPubKey: script,
      amountSatoshis: 100000,
      feeRateSatPerVbyte: 12
    })).rejects.toThrow("finalized withdrawal inputs do not match the reserved Mainnet UTXOs");
  });

  test("rejects multiple outputs that each match the withdrawal destination and amount", async () => {
    const script = "0014" + "11".repeat(20);
    const rpc = new BitcoinMainnetWalletRpc({
      endpoint: "http://127.0.0.1:8332", username: "u", password: "p", wallet: "reserve",
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        const results = {
          getblockchaininfo: { chain: "main", initialblockdownload: false, blocks: 900000, headers: 900000 },
          getwalletinfo: { walletname: "reserve" },
          walletcreatefundedpsbt: { psbt: "cHNidP8BAFICAAAA", fee: 0.00001, changepos: 1 },
          walletprocesspsbt: { psbt: "cHNidP8BAFICAAAAc2ln", complete: true },
          finalizepsbt: { hex: "02000000000100000000000000000000", complete: true },
          decoderawtransaction: {
            txid: "ab".repeat(32),
            vin: [{ txid: "cd".repeat(32), vout: 2 }],
            vout: [
              { value: 0.001, scriptPubKey: { hex: script } },
              { value: 0.001, scriptPubKey: { hex: script } }
            ]
          }
        };
        return Response.json({ result: results[request.method], error: null, id: request.id });
      }
    });
    await expect(rpc.createSignFinalizeWithdrawalPsbt({
      inputs: [{ txid: "cd".repeat(32), vout: 2 }],
      destinationAddress: "bc1q" + "a".repeat(38),
      destinationScriptPubKey: script,
      amountSatoshis: 100000,
      feeRateSatPerVbyte: 12
    })).rejects.toThrow("does not match the requested Mainnet destination, amount, or fee");
  });

  test("rejects duplicate reserved inputs before RPC access", async () => {
    const { rpc, calls } = rpcWith({});
    const input = { txid: "ef".repeat(32), vout: 0 };
    await expect(rpc.createSignFinalizeWithdrawalPsbt({
      inputs: [input, input], destinationAddress: "bc1q" + "a".repeat(38),
      destinationScriptPubKey: "0014" + "11".repeat(20),
      amountSatoshis: 100000, feeRateSatPerVbyte: 10
    })).rejects.toThrow("invalid reserved Bitcoin Mainnet inputs");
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
