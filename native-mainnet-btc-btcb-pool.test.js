import { describe, expect, test } from "bun:test";
import { normalizeNativeAmmSnapshot } from "./native-mainnet-btc-btcb-pool.js";

const chainId = "btc-independent-mainnet-v31";
const genesisHash = "a".repeat(64);
const hash = "b".repeat(64);
const identity = { chain_id: chainId, genesis_hash: genesisHash, asset_id: "btc:native", symbol: "BTC", network_status: "mainnet_active" };
const config = { expectedChainId: chainId, expectedGenesisHash: genesisHash };
function snapshots({ asset1 = "token:btcb", r0 = 1000, r1 = 2000 } = {}) {
  return {
    identity,
    poolsSnapshot: { network_id: chainId, height: 42, tip_hash: hash,
      pools: [{ pool_id: "btc-btcb-mainnet", asset0: "btc:native", asset1, fee_bps: 30, created_at_height: 40 }] },
    reservesSnapshot: { network_id: chainId, height: 42, tip_hash: hash,
      reserves: [{ pool_id: "btc-btcb-mainnet", asset0: "btc:native", asset1,
        reserve0_base_units: r0, reserve1_base_units: r1, utxo_count: 2, lp_supply_base_units: 3000, lp_utxo_count: 1 }] }
  };
}
const normalize = (input, extra = {}) => normalizeNativeAmmSnapshot({ ...input, ...config, ...extra });

describe("native Mainnet BTC/BTCB reserve view", () => {
  test("reports canonical V31 reserves and keeps trading disabled", () => {
    const result = normalize(snapshots(), { btcBAssetId: "token:btcb" });
    expect(result.networkId).toBe(chainId);
    expect(result.source).toBe("configured_v31_canonical_amm_state");
    expect(result.pairStatus).toBe("funded_both_sides");
    expect(result.pair.nativeBtcReserveBaseUnits).toBe("1000");
    expect(result.pair.counterAssetReserveBaseUnits).toBe("2000");
    expect(result.swapsEnabled).toBe(false);
    expect(result.liquidityDepositsEnabled).toBe(false);
    expect(result.bridgeBackingVerified).toBe(false);
  });
  test("keeps a one-sided pool visible but not swap-ready", () => {
    expect(normalize(snapshots({ r0: 1000, r1: 0 }), { btcBAssetId: "token:btcb" }).pairStatus).toBe("waiting_counter_asset");
  });
  test("rejects snapshots pinned to different canonical tips", () => {
    const input = snapshots(); input.reservesSnapshot.tip_hash = "c".repeat(64);
    expect(() => normalize(input, { btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects a legacy or non-V31 network identifier", () => {
    const input = snapshots(); input.poolsSnapshot.network_id = "btc-mainnet-v10";
    expect(() => normalize(input, { btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects a mismatched chain ID or genesis identity", () => {
    expect(() => normalize({ ...snapshots(), identity: { ...identity, chain_id: "another-chain" } })).toThrow();
    expect(() => normalize({ ...snapshots(), identity: { ...identity, genesis_hash: "c".repeat(64) } })).toThrow();
  });
  test("rejects a node that is not active Bitcoin Mainnet", () => {
    expect(() => normalize({ ...snapshots(), identity: { ...identity, network_status: "mainnet_verification_required" } })).toThrow();
  });
  test("rejects a wrong native asset identity", () => {
    expect(() => normalize({ ...snapshots(), identity: { ...identity, asset_id: "token:btc" } })).toThrow();
  });
  test("does not select a BTCB pair when the native asset ID is not configured", () => {
    const result = normalize(snapshots());
    expect(result.pairStatus).toBe("asset_id_not_configured"); expect(result.pair).toBeNull();
  });
  test("exposes native-BTC pool counter asset IDs without classifying them as BTCB", () => {
    const result = normalize(snapshots());
    expect(result.nativeBtcPools).toHaveLength(1); expect(result.nativeBtcPools[0].asset1).toBe("token:btcb");
    expect(result.nativeBtcPools[0].counterAssetReserveBaseUnits).toBe("2000");
    expect(result.btcBAssetId).toBeNull(); expect(result.pair).toBeNull();
  });
  test("rejects incomplete reserve snapshots instead of treating missing data as zero", () => {
    const input = snapshots(); input.reservesSnapshot.reserves = [];
    expect(() => normalize(input, { btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects negative reserve values", () => {
    expect(() => normalize(snapshots({ r0: -1, r1: 100 }), { btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects duplicate pool registrations", () => {
    const input = snapshots(); input.poolsSnapshot.pools.push({ ...input.poolsSnapshot.pools[0] });
    expect(() => normalize(input, { btcBAssetId: "token:btcb" })).toThrow();
  });
  test("does not infer a pair from a different asset ID", () => {
    const result = normalize(snapshots(), { btcBAssetId: "token:other" });
    expect(result.pairStatus).toBe("pair_not_registered"); expect(result.pair).toBeNull();
  });
  test("requires an explicit V31 chain ID and genesis hash", () => {
    expect(() => normalizeNativeAmmSnapshot({ ...snapshots(), expectedChainId: "", expectedGenesisHash: "" })).toThrow();
  });
});
