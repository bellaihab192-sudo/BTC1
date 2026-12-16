import { describe, expect, test } from "bun:test";
import { selectNativeReserveInputs, validateNativeSignedTransaction } from "./native-btc-withdrawal-worker.js";

const reserve = "btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d";
const destination = "btc" + "a".repeat(64);
const op = (n) => ({txid:String(n).padStart(64,"0"),index:0});
const utxo = (n,value,extra={}) => ({
  outpoint:op(n),output:{value,address:reserve,...extra},coinbase:false,height:1
});

describe("native BTC reserve UTXO selection", () => {
  test("selects only enough mature native UTXOs in deterministic order", () => {
    const result=selectNativeReserveInputs([
      utxo(2,500),utxo(1,700),utxo(3,900)
    ],{height:200,amountBaseUnits:"1000",feeBaseUnits:"100"});
    expect(result.selectedOutpoints).toEqual([op(3),op(1)]);
    expect(result.inputTotalBaseUnits).toBe("1600");
  });
  test("excludes immature coinbase, pool reserves, and non-native assets", () => {
    const result=selectNativeReserveInputs([
      {...utxo(1,1000),coinbase:true,height:150},
      utxo(2,1000,{liquidity_pool_id:"pool"}),
      utxo(3,1000,{asset_id:"token:abc"})
    ],{height:200,amountBaseUnits:"1",feeBaseUnits:"1"});
    expect(result.selectedOutpoints).toHaveLength(0);
  });
  test("rejects insufficient spendable reserve UTXOs", () => {
    expect(()=>selectNativeReserveInputs([utxo(1,10)],{
      height:200,amountBaseUnits:"100",feeBaseUnits:"1"
    })).toThrow("insufficient mature");
  });
});

describe("native BTC signed transaction checks", () => {
  test("accepts exact destination, change, inputs and fee", () => {
    const tx={id:"b".repeat(64),inputs:[{previous:op(1)}],outputs:[
      {address:destination,value:100},{address:reserve,value:50}
    ]};
    expect(validateNativeSignedTransaction({
      network_id:"btc-mainnet-v10",reserve_address:reserve,txid:tx.id,
      transaction:tx,broadcasted:false
    },{
      destinationAddress:destination,amountBaseUnits:"100",feeBaseUnits:"10",
      selectedOutpoints:[op(1)],inputTotalBaseUnits:"160"
    })).toEqual(tx);
  });
  test("rejects unexpected output addresses", () => {
    const tx={id:"c".repeat(64),inputs:[{previous:op(1)}],outputs:[
      {address:destination,value:100},{address:"btc"+"d".repeat(64),value:50}
    ]};
    expect(()=>validateNativeSignedTransaction({
      network_id:"btc-mainnet-v10",reserve_address:reserve,txid:tx.id,
      transaction:tx,broadcasted:false
    },{
      destinationAddress:destination,amountBaseUnits:"100",feeBaseUnits:"10",
      selectedOutpoints:[op(1)],inputTotalBaseUnits:"160"
    })).toThrow("unexpected destination");
  });
});
