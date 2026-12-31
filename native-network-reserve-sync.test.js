import { describe, expect, test } from "bun:test";
import { normalizeNativeReserveSnapshot, normalizeCanonicalAmmReadiness } from "./native-network-reserve-sync.js";

const identity = {
  chain_id: "btc-mainnet-v31",
  asset_id: "btc:native",
  symbol: "BTC",
  genesis_hash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  network_status: "mainnet_active"
};
const address = "btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d";
const blockHash = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const balance = {
  network_id: "btc-mainnet-v31",
  address,
  balance_satoshi: "300",
  spendable_balance_satoshi: "100",
  height: 72,
  block_hash: blockHash,
  spendable_utxos: [
    { outpoint: { txid: "1".repeat(64), index: 0 } }
  ],
  utxos: [
    { outpoint: { txid: "1".repeat(64), index: 0 }, output: { value: 100, address, asset_id: "btc:native" }, coinbase: false, height: 70 },
    { outpoint: { txid: "2".repeat(64), index: 1 }, output: { value: 200, address, asset_id: "btc:native" }, coinbase: false, height: 71 }
  ]
};
const tip = {
  chain_id: identity.chain_id,
  genesis_hash: identity.genesis_hash,
  height: 72,
  tip_hash: blockHash
};
const nodeStatus = { height: 72, tip_hash: blockHash };
const expected = {
  expectedChainId: identity.chain_id,
  expectedGenesisHash: identity.genesis_hash,
  nodeUrl: "https://btc-v31.example.invalid"
};
const snapshot = (values, config = expected) =>
  normalizeNativeReserveSnapshot({ ...values, nodeStatus: values.nodeStatus ?? nodeStatus, ...config });

describe("native network reserve snapshot", () => {
  test("accepts matching active V31 identity and UTXO-backed balance", () => {
    const result = snapshot({ identity, balance, tip, address });
    expect(result.balanceSatoshis).toBe("300");
    expect(result.spendableBalanceSatoshis).toBe("100");
    expect(result.utxoCount).toBe(2);
    expect(result.utxos[0].isSpendable).toBe(true);
    expect(result.utxos[1].isSpendable).toBe(false);
    expect(result.height).toBe(72);
    expect(result.networkStatus).toBe("mainnet_active");
  });


  test("rejects legacy V10 even when its identity and snapshots are self-consistent", () => {
    expect(() => snapshot({ identity: { ...identity, chain_id: "btc-mainnet-v10" },
      balance: { ...balance, network_id: "btc-mainnet-v10" },
      tip: { ...tip, chain_id: "btc-mainnet-v10" }, address })).toThrow(/exactly btc-mainnet-v31/);
    expect(() => snapshot({ identity, balance, tip, address }, {
      ...expected, expectedChainId: "btc-mainnet-v10"
    })).toThrow(/exactly btc-mainnet-v31/);
  });

  test("rejects missing explicit V31 service URL", () => {
    expect(() => snapshot({ identity, balance, tip, address }, { ...expected, nodeUrl: "" })).toThrow();
  });

  test("rejects a different chain identity", () => {
    expect(() => snapshot({
      identity: { ...identity, chain_id: "testnet" }, balance, tip, address
    })).toThrow();
  });

  test("rejects a non-active network", () => {
    expect(() => snapshot({
      identity: { ...identity, network_status: "mainnet_verification_required" }, balance, tip, address
    })).toThrow();
  });

  test("rejects a V31 canonical tip from a different chain or genesis", () => {
    expect(() => snapshot({
      identity, balance, tip: { ...tip, chain_id: "another-chain" }, address
    })).toThrow();
    expect(() => snapshot({
      identity, balance, tip: { ...tip, genesis_hash: "c".repeat(64) }, address
    })).toThrow();
  });

  test("rejects a V31 node status height mismatch", () => {
    expect(() => snapshot({ identity, balance, tip, address, nodeStatus: { ...nodeStatus, height: 71 } })).toThrow();
  });

  test("rejects a V31 node status tip hash mismatch", () => {
    expect(() => snapshot({ identity, balance, tip, address, nodeStatus: { ...nodeStatus, tip_hash: "e".repeat(64) } })).toThrow();
  });

  test("rejects a canonical tip whose block hash differs from the wallet snapshot", () => {
    expect(() => snapshot({
      identity, balance, tip: { ...tip, tip_hash: "d".repeat(64) }, address
    })).toThrow();
  });

  test("rejects a balance that does not match the UTXO sum", () => {
    expect(() => snapshot({
      identity, balance: { ...balance, balance_satoshi: "301" }, tip, address
    })).toThrow();
  });

  test("rejects a stale tip height", () => {
    expect(() => snapshot({
      identity, balance, tip: { ...tip, height: 71 }, address
    })).toThrow();
  });
});


describe("canonical V31 AMM readiness", () => {
  const ammIdentity = {
    chain_id: "btc-mainnet-v31",
    genesis_hash: "a".repeat(64),
    network_status: "mainnet_active"
  };
  const poolsSnapshot = {
    network_id: "btc-mainnet-v31", height: 114, tip_hash: "b".repeat(64), pools: []
  };
  const reservesSnapshot = {
    network_id: "btc-mainnet-v31", height: 114, tip_hash: "b".repeat(64),
    reserves: [], lp_shares_enabled: false, swaps_enabled: false
  };
  const stateSnapshot = {
    network_id: "btc-mainnet-v31", height: 114, tip_hash: "b".repeat(64),
    state_source: "checksummed_local_development_snapshot",
    consensus_integrated: false, execution_available: false
  };
  const config = {
    expectedChainId: "btc-mainnet-v31",
    expectedGenesisHash: "a".repeat(64)
  };


  test("rejects V10 as an AMM identity even when all snapshots match", () => {
    expect(() => normalizeCanonicalAmmReadiness({
      identity: { ...ammIdentity, chain_id: "btc-mainnet-v10" },
      poolsSnapshot: { ...poolsSnapshot, network_id: "btc-mainnet-v10" },
      reservesSnapshot: { ...reservesSnapshot, network_id: "btc-mainnet-v10" },
      stateSnapshot: { ...stateSnapshot, network_id: "btc-mainnet-v10" },
      expectedChainId: "btc-mainnet-v10", expectedGenesisHash: "a".repeat(64)
    })).toThrow(/restricted to btc-mainnet-v31/);
  });

  test("does not treat a verified wallet reserve as a funded executable AMM", () => {
    const result = normalizeCanonicalAmmReadiness({
      identity: ammIdentity, poolsSnapshot, reservesSnapshot, stateSnapshot, ...config
    });
    expect(result.registeredPoolCount).toBe(0);
    expect(result.reservePoolCount).toBe(0);
    expect(result.fundedPoolCount).toBe(0);
    expect(result.consensusIntegrated).toBe(false);
    expect(result.executionAvailable).toBe(false);
    expect(result.ready).toBe(false);
  });

  test("rejects AMM snapshots from different canonical tips", () => {
    expect(() => normalizeCanonicalAmmReadiness({
      identity: ammIdentity, poolsSnapshot,
      reservesSnapshot: { ...reservesSnapshot, tip_hash: "c".repeat(64) },
      stateSnapshot, ...config
    })).toThrow();
  });

  test("requires registered, funded pools and every execution gate", () => {
    const pools = {
      ...poolsSnapshot,
      pools: [{ pool_id: "native-btc-usdt", asset0: "btc:native", asset1: "token:usdt" }]
    };
    const reserves = {
      ...reservesSnapshot, swaps_enabled: true, lp_shares_enabled: true,
      reserves: [{
        pool_id: "native-btc-usdt", asset0: "btc:native", asset1: "token:usdt",
        reserve0: "100000000", reserve1: "200000000"
      }]
    };
    const state = { ...stateSnapshot, consensus_integrated: true, execution_available: true };
    const result = normalizeCanonicalAmmReadiness({
      identity: ammIdentity, poolsSnapshot: pools, reservesSnapshot: reserves,
      stateSnapshot: state, ...config
    });
    expect(result.fundedPoolCount).toBe(1);
    expect(result.ready).toBe(true);
  });
});
