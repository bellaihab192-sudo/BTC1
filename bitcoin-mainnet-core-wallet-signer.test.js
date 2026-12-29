import { describe, expect, test } from "bun:test";
import { address as btcAddress, Transaction, networks } from "bitcoinjs-lib";
import {
  createBitcoinMainnetCoreWalletSigner,
  createBitcoinMainnetSignerHttpHandler,
} from "./bitcoin-mainnet-core-wallet-signer.js";

const destination = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const change = "1BitcoinEaterAddressDontSendf59kuE";
const inputTxid = "11".repeat(32);

function finalizedTx() {
  const tx = new Transaction();
  tx.addInput(Buffer.from(inputTxid, "hex").reverse(), 0);
  tx.addOutput(btcAddress.toOutputScript(destination, networks.bitcoin), 100_000);
  tx.addOutput(btcAddress.toOutputScript(change, networks.bitcoin), 899_000);
  return tx.toHex();
}

describe("isolated Bitcoin Core Mainnet PSBT signer", () => {
  test("uses only the reserved inputs and returns a finalized, non-broadcast transaction", async () => {
    const calls = [];
    const rawTxHex = finalizedTx();
    const rpc = { async call(method, params, wallet) {
      calls.push({ method, params, wallet });
      if (method === "getblockchaininfo") return { chain: "main" };
      if (method === "getwalletinfo") return { walletname: "btc-reserve", unlocked_until: 1 };
      if (method === "walletcreatefundedpsbt") return { psbt: "funded-psbt", fee: 0.00001 };
      if (method === "walletprocesspsbt") return { psbt: "processed-psbt" };
      if (method === "finalizepsbt") return { complete: true, hex: rawTxHex };
      throw new Error("unexpected RPC method: " + method);
    }};
    const signer = createBitcoinMainnetCoreWalletSigner({ rpc, changeAddress: change });
    const result = await signer.signPsbt({
      network: "bitcoin-mainnet",
      destination,
      amount_sats: 100_000,
      max_fee_sats: 2_000,
      fee_rate_sat_vbyte: 1,
      reserved_inputs: [{ txid: inputTxid, vout: 0 }],
    });
    expect(result.network).toBe("bitcoin-mainnet");
    expect(result.signed).toBe(true);
    expect(result.broadcast).toBe(false);
    expect(result.txid).toBe(Transaction.fromHex(rawTxHex).getId());
    expect(result.fee_sats).toBe("1000");
    expect(result.reserved_inputs).toEqual([{ txid: inputTxid, vout: 0 }]);
    expect(calls.map((x) => x.method)).toEqual([
      "getblockchaininfo", "getwalletinfo", "walletcreatefundedpsbt", "walletprocesspsbt", "finalizepsbt",
    ]);
    expect(calls.some((x) => x.method === "sendrawtransaction")).toBe(false);
    expect(calls[2].params[3]).toMatchObject({ add_inputs: false, changeAddress: change, fee_rate: 0.00001 });
  });

  test("fails closed when the Core wallet is on Testnet or sign wallet is locked", async () => {
    let chain = "test";
    const rpc = { async call(method) {
      if (method === "getblockchaininfo") return { chain };
      if (method === "getwalletinfo") return { unlocked_until: 0 };
      throw new Error("signing must not proceed");
    }};
    const signer = createBitcoinMainnetCoreWalletSigner({ rpc, changeAddress: change });
    const request = {
      network: "bitcoin-mainnet", destination, amount_sats: 100_000, max_fee_sats: 2_000,
      fee_rate_sat_vbyte: 1, reserved_inputs: [{ txid: inputTxid, vout: 0 }],
    };
    await expect(signer.signPsbt(request)).rejects.toThrow("not connected to Bitcoin Mainnet");
    chain = "main";
    await expect(signer.signPsbt(request)).rejects.toThrow("wallet is locked");
  });

  test("rejects duplicate or malformed reserved outpoints before signing", async () => {
    const rpc = { async call(method) {
      if (method === "getblockchaininfo") return { chain: "main" };
      if (method === "getwalletinfo") return { walletname: "btc-reserve" };
      throw new Error("RPC must not be called after invalid input validation");
    }};
    const signer = createBitcoinMainnetCoreWalletSigner({ rpc, changeAddress: change });
    await expect(signer.signPsbt({
      network: "bitcoin-mainnet", destination, amount_sats: 100_000, max_fee_sats: 2_000,
      fee_rate_sat_vbyte: 1, reserved_inputs: [{ txid: inputTxid, vout: 0 }, { txid: inputTxid, vout: 0 }],
    })).rejects.toThrow("duplicate reserved Bitcoin outpoint");
  });

  test("signer HTTP handler requires token and never exposes an open endpoint", async () => {
    const signer = { async signPsbt(payload) { return { network: payload.network, signed: true, broadcast: false }; } };
    const handler = createBitcoinMainnetSignerHttpHandler({ signer, apiToken: "x".repeat(40) });
    const denied = await handler(new Request("https://signer.railway.internal/sign", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }));
    expect(denied.status).toBe(401);
    const accepted = await handler(new Request("https://signer.railway.internal/sign", {
      method: "POST",
      headers: { "content-type": "application/json", "x-bitcoin-signer-token": "x".repeat(40) },
      body: JSON.stringify({ network: "bitcoin-mainnet" }),
    }));
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ signed: true, broadcast: false });
    const hidden = await handler(new Request("https://signer.railway.internal/", { method: "GET" }));
    expect(hidden.status).toBe(404);
  });
});
