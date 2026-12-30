import { describe, expect, test } from "bun:test";
import { normalizeNativeReserveSnapshot } from "./native-network-reserve-sync.js";

const identity = {
  chain_id: "btc-mainnet-v31-test-fixture",
  asset_id: "btc:native",
  symbol: "BTC",
  genesis_hash: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  network_status: "Bitcoin Mainnet"
};
const address = "btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d";
const balance = {
  network_id: "btc-mainnet-v31-test-fixture",
  address,
  balance_satoshi: "300",
  spendable_balance_satoshi: "100",
  height: 72,
  utxos: [{ output: { value: 100 } }, { output: { value: 200 } }]
};
const tip = { height: 72, tip_hash: "a".repeat(64) };
const expectedIdentity = { expectedChainId: "btc-mainnet-v31-test-fixture", expectedGenesisHash: "c".repeat(64) };

describe("native network reserve snapshot", () => {
  test("accepts matching identity and UTXO-backed balance", () => {
    const result = normalizeNativeReserveSnapshot({ identity, balance, tip, address, ...expectedIdentity });
    expect(result.balanceSatoshis).toBe("300");
    expect(result.spendableBalanceSatoshis).toBe("100");
    expect(result.utxoCount).toBe(2);
    expect(result.height).toBe(72);
  });

  test("rejects a different chain identity", () => {
    expect(() => normalizeNativeReserveSnapshot({
      identity: { ...identity, chain_id: "testnet" }, balance, tip, address, ...expectedIdentity
    })).toThrow();
  });

  test("rejects a balance that does not match the UTXO sum", () => {
    expect(() => normalizeNativeReserveSnapshot({
      identity, balance: { ...balance, balance_satoshi: "301" }, tip, address, ...expectedIdentity
    })).toThrow();
  });

  test("rejects a stale tip height", () => {
    expect(() => normalizeNativeReserveSnapshot({
      identity, balance, tip: { ...tip, height: 71 }, address, ...expectedIdentity
    })).toThrow();
  });
});
