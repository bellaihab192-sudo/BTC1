import { describe, expect, test } from "bun:test";
import { validateSignerResult } from "./bitcoin-mainnet-withdrawal-signer-worker.js";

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
