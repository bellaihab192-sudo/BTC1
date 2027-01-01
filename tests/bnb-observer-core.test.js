import { describe, expect, test } from "bun:test";
import { addressFromTopic, chunkValues, confirmationsAt, decodeTransferLog, isSuccessfulCanonicalReceipt, normalizeAddress, normalizeHash, toHexBlock, TRANSFER_TOPIC } from "../bnb-observer-core.js";

const address = "0x1234567890abcdef1234567890abcdef12345678";
const topicAddress = "0x" + address.slice(2).padStart(64,"0");
const hash = "0x" + "a".repeat(64);

describe("BNB observer core", () => {
  test("chunks recipient topics within bounded RPC request sizes", () => {
    expect(chunkValues([1,2,3,4,5],2)).toEqual([[1,2],[3,4],[5]]);
    expect(chunkValues([],100)).toEqual([]);
    expect(() => chunkValues([1],0)).toThrow();
  });
  test("encodes block numbers without losing precision", () => {
    expect(toHexBlock(56n)).toBe("0x38");
    expect(() => toHexBlock(-1n)).toThrow();
  });
  test("normalizes and validates EVM identifiers", () => {
    expect(normalizeAddress(address.toUpperCase().replace("0X","0x"))).toBe(address);
    expect(normalizeHash(hash.toUpperCase().replace("0X","0x"))).toBe(hash);
    expect(() => normalizeAddress("0x1234")).toThrow();
    expect(() => normalizeHash("0x1234")).toThrow();
    expect(addressFromTopic(topicAddress)).toBe(address);
  });
  test("computes confirmations inclusively and safely", () => {
    expect(confirmationsAt(100n,100n)).toBe(1);
    expect(confirmationsAt(110n,100n)).toBe(11);
    expect(confirmationsAt(99n,100n)).toBe(0);
  });
  test("accepts only successful receipts matching the canonical transaction and block", () => {
    const receipt = {status:"0x1",transactionHash:hash,blockHash:hash,blockNumber:"0x10"};
    expect(isSuccessfulCanonicalReceipt(receipt,hash,hash,16n)).toBe(true);
    expect(isSuccessfulCanonicalReceipt({...receipt,status:"0x0"},hash,hash,16n)).toBe(false);
    expect(isSuccessfulCanonicalReceipt({...receipt,blockNumber:"0xf"},hash,hash,16n)).toBe(false);
    expect(isSuccessfulCanonicalReceipt(null,hash,hash,16n)).toBe(false);
  });
  test("decodes only positive transfers to a tracked wallet", () => {
    const wallets = new Map([[address,{id:"link",user_id:"user"}]]);
    const asset = {symbol:"BTC",address:"0x5542ba9116f2888615be7be1f082d712896ef047"};
    const decoded = decodeTransferLog({
      address:asset.address, topics:[TRANSFER_TOPIC,topicAddress,topicAddress],
      data:"0x64", transactionHash:hash, blockHash:hash, blockNumber:"0x10", logIndex:"0x2"
    },asset,wallets);
    expect(decoded?.amount).toBe("100");
    expect(decoded?.eventIndex).toBe("2");
    expect(decodeTransferLog({topics:[TRANSFER_TOPIC]},asset,wallets)).toBeNull();
    expect(decodeTransferLog({
      address:asset.address,topics:[TRANSFER_TOPIC,topicAddress,topicAddress],
      data:"0x0",transactionHash:hash,blockHash:hash,blockNumber:"0x10",logIndex:"0x2"
    },asset,wallets)).toBeNull();
  });
});
