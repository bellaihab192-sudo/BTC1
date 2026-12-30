import { describe, expect, test } from "bun:test";
import { normalizeNativeReserveSnapshot } from "./native-network-reserve-sync.js";

const identity = {
  chain_id: "btc-mainnet-v31",
  asset_id: "btc:native",
  symbol: "BTC",
  genesis_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  network_status: "mainnet_active"
};
const address = "btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d";
const balance = {
  network_id: "btc-mainnet-v31",
  address,
  balance_satoshi: "300",
  spendable_balance_satoshi: "100",
  height: 72,
  utxos: [{ output: { value: 100, address } }, { output: { value: 200, address } }]
};
const tip = { asset: "BTC", unit: "satoshi", height: 72, tip_hash: "b".repeat(64) };
const nodeStatus = { height: 72, tip_hash: "b".repeat(64) };
const expected = { expectedChainId: identity.chain_id, expectedGenesisHash: identity.genesis_hash };
const snapshot = (values) => normalizeNativeReserveSnapshot({ ...values, ...expected });

describe("native network reserve snapshot", () => {
  test("accepts matching identity and UTXO-backed balance", () => {
    const result = snapshot({ identity, balance, tip, nodeStatus, address });
    expect(result.balanceSatoshis).toBe("300");
    expect(result.spendableBalanceSatoshis).toBe("100");
    expect(result.utxoCount).toBe(2);
    expect(result.height).toBe(72);
  });

  test("rejects a different chain identity", () => {
    expect(() => snapshot({
      identity: { ...identity, chain_id: "testnet" }, balance, tip, nodeStatus, address
    })).toThrow();
  });

  test("rejects a balance that does not match the UTXO sum", () => {
    expect(() => snapshot({
      identity, balance: { ...balance, balance_satoshi: "301" }, tip, nodeStatus, address
    })).toThrow();
  });

  test("rejects a stale tip height", () => {
    expect(() => snapshot({
      identity, balance, tip: { ...tip, height: 71 }, nodeStatus, address
    })).toThrow();
  });

  test("rejects a node that is not mainnet_active", () => {
    expect(() => snapshot({ identity: { ...identity, network_status: "mainnet_verification_required" }, balance, tip, nodeStatus, address })).toThrow();
  });

  test("rejects a node status tip hash mismatch", () => {
    expect(() => snapshot({ identity, balance, tip, nodeStatus: { ...nodeStatus, tip_hash: "c".repeat(64) }, address })).toThrow();
  });

  test("rejects UTXOs belonging to another address", () => {
    expect(() => snapshot({ identity, balance: { ...balance, utxos: [{ output: { value: 300, address: "btc" + "0".repeat(64) } }] }, tip, nodeStatus, address })).toThrow();
  });
});
