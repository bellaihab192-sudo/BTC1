import { describe, expect, test } from "bun:test";
import { normalizeNativeAmmSnapshot } from "./native-mainnet-btc-btcb-pool.js";

const hash = "a".repeat(64);
function snapshots({ asset1 = "token:btcb", r0 = 1000, r1 = 2000 } = {}) {
  return {
    poolsSnapshot: {
      network_id: "btc-mainnet-v10", height: 42, tip_hash: hash,
      pools: [{ pool_id: "btc-btcb-mainnet", asset0: "btc:native", asset1, fee_bps: 30, created_at_height: 40 }]
    },
    reservesSnapshot: {
      network_id: "btc-mainnet-v10", height: 42, tip_hash: hash,
      reserves: [{ pool_id: "btc-btcb-mainnet", asset0: "btc:native", asset1,
        reserve0_base_units: r0, reserve1_base_units: r1, utxo_count: 2,
        lp_supply_base_units: 3000, lp_utxo_count: 1 }]
    }
  };
}
describe("native Mainnet BTC/BTCB reserve view", () => {
  test("reports canonical reserves and keeps trading disabled", () => {
    const result = normalizeNativeAmmSnapshot({ ...snapshots(), btcBAssetId: "token:btcb" });
    expect(result.pairStatus).toBe("funded_both_sides");
    expect(result.pair.nativeBtcReserveBaseUnits).toBe("1000");
    expect(result.pair.counterAssetReserveBaseUnits).toBe("2000");
    expect(result.swapsEnabled).toBe(false);
    expect(result.liquidityDepositsEnabled).toBe(false);
  });
  test("keeps a one-sided pool visible but not swap-ready", () => {
    const result = normalizeNativeAmmSnapshot({ ...snapshots({ r0: 1000, r1: 0 }), btcBAssetId: "token:btcb" });
    expect(result.pairStatus).toBe("waiting_counter_asset");
  });
  test("rejects snapshots pinned to different canonical tips", () => {
    const input = snapshots();
    input.reservesSnapshot.tip_hash = "b".repeat(64);
    expect(() => normalizeNativeAmmSnapshot({ ...input, btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects non-Mainnet network identifiers", () => {
    const input = snapshots();
    input.poolsSnapshot.network_id = "testnet";
    expect(() => normalizeNativeAmmSnapshot({ ...input, btcBAssetId: "token:btcb" })).toThrow();
  });
  test("does not select a BTCB pair when the native asset ID is not configured", () => {
    const result = normalizeNativeAmmSnapshot(snapshots());
    expect(result.pairStatus).toBe("asset_id_not_configured");
    expect(result.pair).toBeNull();
  });
  test("exposes native-BTC pool counter asset IDs without classifying them as BTCB", () => {
    const result = normalizeNativeAmmSnapshot(snapshots());
    expect(result.nativeBtcPools).toHaveLength(1);
    expect(result.nativeBtcPools[0].asset1).toBe("token:btcb");
    expect(result.nativeBtcPools[0].counterAssetReserveBaseUnits).toBe("2000");
    expect(result.btcBAssetId).toBeNull();
    expect(result.pair).toBeNull();
  });
  test("rejects incomplete reserve snapshots instead of treating missing data as zero", () => {
    const input = snapshots();
    input.reservesSnapshot.reserves = [];
    expect(() => normalizeNativeAmmSnapshot({ ...input, btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects negative reserve values", () => {
    const input = snapshots({ r0: -1, r1: 100 });
    expect(() => normalizeNativeAmmSnapshot({ ...input, btcBAssetId: "token:btcb" })).toThrow();
  });
  test("rejects duplicate pool registrations", () => {
    const input = snapshots();
    input.poolsSnapshot.pools.push({ ...input.poolsSnapshot.pools[0] });
    expect(() => normalizeNativeAmmSnapshot({ ...input, btcBAssetId: "token:btcb" })).toThrow();
  });
  test("does not infer a pair from a different asset ID", () => {
    const result = normalizeNativeAmmSnapshot({ ...snapshots(), btcBAssetId: "token:other" });
    expect(result.pairStatus).toBe("pair_not_registered");
    expect(result.pair).toBeNull();
  });
});
