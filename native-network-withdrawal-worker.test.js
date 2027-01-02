import { describe, expect, it } from "bun:test";
import { validateNativeSignerResult, assertNativeSignerReadiness, assertReservationsAtCanonicalTip, computeNativeWithdrawalRetry } from "./native-network-withdrawal-worker.js";

const txid="a".repeat(64);
const reserve="btc"+"1".repeat(64);
const destination="btc"+"2".repeat(64);
const withdrawal={network_id:"btc-native",asset_id:"btc-native",amount_base_units:"6000",
  fee_base_units:"1000",destination_address:destination};
const reservations=[{txid,output_index:"0",amount_satoshis:"10000",reserve_address:reserve}];
const signed={
  network_id:"btc-native",chain_id:"btc-mainnet-v10",signed:true,broadcast:false,fee_satoshis:1000,txid:"b".repeat(64),
  transaction:{id:"b".repeat(64),inputs:[{previous:{txid,index:0},public_key:"1".repeat(64),signature:"2".repeat(128)}],
    outputs:[{value:6000,address:destination,asset_id:"btc:native"},
      {value:3000,address:reserve,asset_id:"btc:native"}]}
};

describe("V31 native reserve signer result",()=>{
  it("accepts an exact signed native transaction and verifies value conservation",()=>{
    const result=validateNativeSignerResult(signed,{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve});
    expect(result.txid).toBe(signed.txid);
    expect(result.inputSatoshis).toBe("10000");
    expect(result.outputSatoshis).toBe("9000");
    expect(result.feeSatoshis).toBe("1000");
  });
  it("rejects a wrong chain identity",()=>{
    expect(()=>validateNativeSignerResult({...signed,chain_id:"testnet"},{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve})).toThrow();
  });
  it("rejects an input outside the reserved native UTXO set",()=>{
    const changed={...signed,transaction:{...signed.transaction,inputs:[{...signed.transaction.inputs[0],
      previous:{txid:"c".repeat(64),index:1}}]}};
    expect(()=>validateNativeSignerResult(changed,{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve})).toThrow();
  });
  it("rejects liquidity-tagged native outputs",()=>{
    const changed={...signed,transaction:{...signed.transaction,outputs:[
      signed.transaction.outputs[0],{...signed.transaction.outputs[1],pool_id:"amm-pool"}]}};
    expect(()=>validateNativeSignerResult(changed,{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve})).toThrow();
  });
  it("rejects malformed Ed25519 signatures",()=>{
    const changed={...signed,transaction:{...signed.transaction,inputs:[
      {...signed.transaction.inputs[0],signature:"2".repeat(64)}]}};
    expect(()=>validateNativeSignerResult(changed,{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve})).toThrow();
  });
  it("rejects an unapproved change destination",()=>{
    const changed={...signed,transaction:{...signed.transaction,outputs:[
      signed.transaction.outputs[0],{value:3000,address:"btc"+"3".repeat(64),asset_id:"btc:native"}]}};
    expect(()=>validateNativeSignerResult(changed,{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve})).toThrow();
  });
  it("rejects a fee or output sum that does not conserve the reserve inputs",()=>{
    const changed={...signed,transaction:{...signed.transaction,outputs:[
      signed.transaction.outputs[0],{value:2500,address:reserve,asset_id:"btc:native"}]}};
    expect(()=>validateNativeSignerResult(changed,{withdrawal,reservations,
      chainId:"btc-mainnet-v10",reserveAddress:reserve})).toThrow();
  });
});

describe("V31 native reserve signer readiness",()=> {
  it("accepts only a fully verified official reserve key",()=> {
    expect(assertNativeSignerReadiness({configured:true,reserve_address_configured:true,
      key_matches_reserve:true,ready:true})).toBe(true);
  });
  it("rejects a missing signing seed",()=> {
    expect(()=>assertNativeSignerReadiness({configured:false,reserve_address_configured:true,
      key_matches_reserve:false,ready:false})).toThrow();
  });
  it("rejects a seed that does not control the official reserve",()=> {
    expect(()=>assertNativeSignerReadiness({configured:true,reserve_address_configured:true,
      key_matches_reserve:false,ready:false})).toThrow();
  });
});

describe("V31 native reserve canonical UTXO snapshot",()=> {
  const tip={height:114,tip_hash:"d".repeat(64)};
  const current=[{txid,output_index:"0",amount_satoshis:"10000",reserve_address:reserve,
    snapshot_block_height:114,snapshot_block_hash:tip.tip_hash,output_height:10,coinbase:false}];
  it("accepts reservations only at the exact canonical node tip",()=> {
    expect(assertReservationsAtCanonicalTip(current,tip)).toBe(true);
  });
  it("rejects a stale reserve snapshot",()=> {
    expect(()=>assertReservationsAtCanonicalTip([{...current[0],snapshot_block_height:113}],tip)).toThrow();
  });
  it("rejects a snapshot from a different fork at the same height",()=> {
    expect(()=>assertReservationsAtCanonicalTip([{...current[0],snapshot_block_hash:"e".repeat(64)}],tip)).toThrow();
  });
  it("rejects an immature coinbase output",()=> {
    expect(()=>assertReservationsAtCanonicalTip([{...current[0],coinbase:true,output_height:20}],tip)).toThrow();
  });
  it("rejects invalid output heights",()=> {
    expect(()=>assertReservationsAtCanonicalTip([{...current[0],output_height:115}],tip)).toThrow();
  });
});


describe("V31 native withdrawal retry policy",()=> {
  it("uses bounded exponential backoff for transient failures",()=> {
    expect(computeNativeWithdrawalRetry(0)).toEqual({status:"retry",delaySeconds:30});
    expect(computeNativeWithdrawalRetry(1)).toEqual({status:"retry",delaySeconds:60});
    expect(computeNativeWithdrawalRetry(2)).toEqual({status:"retry",delaySeconds:120});
    expect(computeNativeWithdrawalRetry(7)).toEqual({status:"retry",delaySeconds:3600});
    expect(computeNativeWithdrawalRetry(8)).toEqual({status:"blocked",delaySeconds:0});
    expect(computeNativeWithdrawalRetry(99)).toEqual({status:"blocked",delaySeconds:0});
  });
  it("rejects invalid attempt counters rather than silently retrying",()=> {
    expect(()=>computeNativeWithdrawalRetry(-1)).toThrow();
    expect(()=>computeNativeWithdrawalRetry(1.5)).toThrow();
    expect(()=>computeNativeWithdrawalRetry("not-a-number")).toThrow();
    expect(()=>computeNativeWithdrawalRetry(0,0)).toThrow();
  });
});
