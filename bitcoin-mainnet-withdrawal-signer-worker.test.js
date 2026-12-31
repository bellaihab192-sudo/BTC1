import { describe, expect, test } from "bun:test";
import { validateSignerResult, resolveSignerWorkerNodeConfig } from "./bitcoin-mainnet-withdrawal-signer-worker.js";

const txid = "a".repeat(64);
const raw = "02000000000100";

describe("Bitcoin Mainnet withdrawal signer worker validation", () => {
  test("accepts only a signed, non-broadcast transaction with the exact reserved input set", () => {
    const result = validateSignerResult({
      network:"bitcoin-mainnet",signed:true,broadcast:false,txid,raw_tx_hex:raw,fee_sats:1200,
      reserved_inputs:[{txid:"b".repeat(64),vout:2}]
    },[{txid:"b".repeat(64),vout:2}],1500);
    expect(result).toEqual({txid,rawTxHex:raw,feeSats:"1200"});
  });

  test("rejects any response that claims a broadcast occurred", () => {
    expect(() => validateSignerResult({
      network:"bitcoin-mainnet",signed:true,broadcast:true,txid,raw_tx_hex:raw,fee_sats:100,
      reserved_inputs:[{txid:"b".repeat(64),vout:2}]
    },[{txid:"b".repeat(64),vout:2}],1500)).toThrow();
  });

  test("rejects an input substituted by the signer", () => {
    expect(() => validateSignerResult({
      network:"bitcoin-mainnet",signed:true,broadcast:false,txid,raw_tx_hex:raw,fee_sats:100,
      reserved_inputs:[{txid:"c".repeat(64),vout:2}]
    },[{txid:"b".repeat(64),vout:2}],1500)).toThrow();
  });

  test("rejects fee above approved ceiling and malformed transaction identifiers", () => {
    const base={network:"bitcoin-mainnet",signed:true,broadcast:false,txid,raw_tx_hex:raw,
      reserved_inputs:[{txid:"b".repeat(64),vout:2}]};
    expect(() => validateSignerResult({...base,fee_sats:1501},[{txid:"b".repeat(64),vout:2}],1500)).toThrow();
    expect(() => validateSignerResult({...base,txid:"not-a-txid"},[{txid:"b".repeat(64),vout:2}],1500)).toThrow();
  });
});


describe("Bitcoin Mainnet withdrawal signer V31 endpoint pinning", () => {
  test("uses only the explicit V31 URL and V31 node token", () => {
    expect(resolveSignerWorkerNodeConfig({
      BTC_V31_NODE_URL:"https://btc-mainnet-v31-api.up.railway.app/",
      BTC_V31_NODE_TOKEN:"v31-secret",
      BTC_NODE_URL:"https://legacy-node.invalid",
      BTC_NODE_RPC_TOKEN:"legacy-secret"
    })).toEqual({
      nodeUrl:"https://btc-mainnet-v31-api.up.railway.app",
      nodeRpcToken:"v31-secret"
    });
  });

  test("does not fall back to legacy node URL or token", () => {
    expect(resolveSignerWorkerNodeConfig({
      BTC_NODE_URL:"https://legacy-node.invalid",
      BTC_NODE_RPC_TOKEN:"legacy-secret"
    })).toEqual({nodeUrl:"",nodeRpcToken:""});
  });
});
