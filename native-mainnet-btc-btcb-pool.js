const NODE_URL = (Bun.env.BTC_V31_NODE_URL || "").trim().replace(/\/$/, "");
const NODE_TOKEN = Bun.env.BTC_V31_NODE_TOKEN || "";
const EXPECTED_CHAIN_ID = (Bun.env.BTC_V31_CHAIN_ID || "").trim();
const EXPECTED_GENESIS_HASH = (Bun.env.BTC_V31_GENESIS_HASH || "").trim().toLowerCase();
const NATIVE_BTC_ASSET_ID = "btc:native";
const BTCB_ASSET_ID = (Bun.env.NATIVE_BTCB_ASSET_ID || "").trim();

function fail(message, status = 503) {
  throw Object.assign(new Error(message), { status });
}
function assertV31Config({ nodeUrl = NODE_URL, expectedChainId = EXPECTED_CHAIN_ID,
  expectedGenesisHash = EXPECTED_GENESIS_HASH } = {}) {
  if (!nodeUrl) fail("BTC_V31_NODE_URL must explicitly identify the deployed V31 service");
  if (!expectedChainId || !/^[a-zA-Z0-9:_-]{3,128}$/.test(expectedChainId)) {
    fail("BTC_V31_CHAIN_ID must exactly match the deployed V31 node chain_id");
  }
  if (!/^[0-9a-f]{64}$/.test(expectedGenesisHash || "")) {
    fail("BTC_V31_GENESIS_HASH must match the deployed V31 genesis_hash");
  }
  return { nodeUrl, expectedChainId, expectedGenesisHash };
}
function safeBaseUnits(value, field) {
  const text = typeof value === "number"
    ? (Number.isSafeInteger(value) && value >= 0 ? String(value) : "")
    : String(value ?? "");
  if (!/^(0|[1-9][0-9]*)$/.test(text)) fail("invalid " + field + " from V31 native node");
  return text;
}
function validHash(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export function normalizeNativeAmmSnapshot({ identity, poolsSnapshot, reservesSnapshot,
  btcBAssetId = BTCB_ASSET_ID, expectedChainId = EXPECTED_CHAIN_ID,
  expectedGenesisHash = EXPECTED_GENESIS_HASH }) {
  assertV31Config({ nodeUrl: "injected-test-node", expectedChainId, expectedGenesisHash });
  if (!identity || identity.chain_id !== expectedChainId ||
      String(identity.genesis_hash || "").toLowerCase() !== expectedGenesisHash ||
      identity.asset_id !== NATIVE_BTC_ASSET_ID || identity.symbol !== "BTC" ||
      identity.network_status !== "mainnet_active") {
    fail("native AMM identity is not the configured active V31 Bitcoin Mainnet");
  }
  if (!poolsSnapshot || !reservesSnapshot ||
      poolsSnapshot.network_id !== expectedChainId || reservesSnapshot.network_id !== expectedChainId) {
    fail("native AMM response is not from the configured V31 Bitcoin Mainnet");
  }
  const height = Number(poolsSnapshot.height);
  const reserveHeight = Number(reservesSnapshot.height);
  const tipHash = String(poolsSnapshot.tip_hash || "").toLowerCase();
  if (!Number.isSafeInteger(height) || height < 0 || reserveHeight !== height ||
      !validHash(tipHash) || String(reservesSnapshot.tip_hash || "").toLowerCase() !== tipHash) {
    fail("pool registry and reserve snapshot are not pinned to the same canonical V31 block");
  }
  if (!Array.isArray(poolsSnapshot.pools) || !Array.isArray(reservesSnapshot.reserves)) {
    fail("V31 native AMM response is missing pool or reserve arrays");
  }
  const pools = poolsSnapshot.pools.map(pool => {
    if (!pool || typeof pool.pool_id !== "string" || !/^[a-zA-Z0-9_:-]{1,96}$/.test(pool.pool_id) ||
        typeof pool.asset0 !== "string" || typeof pool.asset1 !== "string" ||
        !/^[a-z0-9:._-]{3,96}$/.test(pool.asset0) ||
        !/^[a-z0-9:._-]{3,96}$/.test(pool.asset1) ||
        pool.asset0 >= pool.asset1 ||
        !Number.isSafeInteger(Number(pool.fee_bps)) || Number(pool.fee_bps) < 0 || Number(pool.fee_bps) >= 10000 ||
        !Number.isSafeInteger(Number(pool.created_at_height)) || Number(pool.created_at_height) < 0) {
      fail("invalid V31 native AMM pool registration");
    }
    return pool;
  });
  if (new Set(pools.map(pool => pool.pool_id)).size !== pools.length) {
    fail("duplicate pool IDs in V31 canonical registry response");
  }
  const reserves = reservesSnapshot.reserves.map(view => ({
    poolId: view.pool_id, asset0: view.asset0, asset1: view.asset1,
    reserve0BaseUnits: safeBaseUnits(view.reserve0_base_units, "reserve0"),
    reserve1BaseUnits: safeBaseUnits(view.reserve1_base_units, "reserve1"),
    utxoCount: Number(view.utxo_count),
    lpSupplyBaseUnits: safeBaseUnits(view.lp_supply_base_units, "LP supply"),
    lpUtxoCount: Number(view.lp_utxo_count)
  }));
  if (reserves.length !== pools.length ||
      new Set(reserves.map(view => view.poolId)).size !== reserves.length) {
    fail("V31 reserve snapshot is incomplete or contains duplicate pool IDs");
  }
  for (const view of reserves) {
    if (!view.poolId || !Number.isSafeInteger(view.utxoCount) || view.utxoCount < 0 ||
        !Number.isSafeInteger(view.lpUtxoCount) || view.lpUtxoCount < 0) {
      fail("invalid V31 native AMM reserve counters");
    }
    const registration = pools.find(pool => pool.pool_id === view.poolId);
    if (!registration || registration.asset0 !== view.asset0 || registration.asset1 !== view.asset1) {
      fail("V31 native AMM reserve view does not match canonical pool registration");
    }
  }
  const nativeBtcPools = pools.filter(pool =>
    pool.asset0 === NATIVE_BTC_ASSET_ID || pool.asset1 === NATIVE_BTC_ASSET_ID
  ).map(pool => {
    const view = reserves.find(item => item.poolId === pool.pool_id);
    const nativeIs0 = pool.asset0 === NATIVE_BTC_ASSET_ID;
    const r0 = view.reserve0BaseUnits;
    const r1 = view.reserve1BaseUnits;
    const has0 = BigInt(r0) > 0n, has1 = BigInt(r1) > 0n;
    return {
      poolId: pool.pool_id, asset0: pool.asset0, asset1: pool.asset1,
      feeBps: Number(pool.fee_bps), createdAtHeight: Number(pool.created_at_height),
      reserve0BaseUnits: r0, reserve1BaseUnits: r1,
      nativeBtcReserveBaseUnits: nativeIs0 ? r0 : r1,
      counterAssetReserveBaseUnits: nativeIs0 ? r1 : r0,
      reserveUtxoCount: view.utxoCount,
      lpSupplyBaseUnits: view.lpSupplyBaseUnits,
      lpUtxoCount: view.lpUtxoCount,
      status: has0 && has1 ? "funded_both_sides" :
        (has0 || has1 ? "waiting_counter_asset" : "registered_unfunded")
    };
  });
  const pair = btcBAssetId ? nativeBtcPools.find(pool =>
    (pool.asset0 === NATIVE_BTC_ASSET_ID && pool.asset1 === btcBAssetId) ||
    (pool.asset1 === NATIVE_BTC_ASSET_ID && pool.asset0 === btcBAssetId)
  ) || null : null;
  return {
    network: "bitcoin-mainnet", networkId: expectedChainId, height, tipHash,
    source: "configured_v31_canonical_amm_state",
    btcBAssetId: btcBAssetId || null,
    pairStatus: !btcBAssetId ? "asset_id_not_configured" :
      pair ? pair.status : "pair_not_registered",
    pair, nativeBtcPools,
    swapsEnabled: false, liquidityDepositsEnabled: false,
    bridgeBackingVerified: false,
    warning: "V31 canonical Mainnet reserve view only. BTCB bridge backing is not verified; swaps, deposits and bridge settlement remain disabled."
  };
}

async function nodeJson(path) {
  const { nodeUrl } = assertV31Config();
  const headers = { accept: "application/json" };
  if (NODE_TOKEN) headers["x-token"] = NODE_TOKEN;
  const response = await fetch(nodeUrl + path, {
    method: "GET", headers, signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) fail("V31 node returned HTTP " + response.status + " for " + path);
  return response.json();
}
export async function getNativeMainnetBtcBtcbPool() {
  const [identity, poolsSnapshot, reservesSnapshot] = await Promise.all([
    nodeJson("/api/v1/network/identity"),
    nodeJson("/api/v1/amm/pools"),
    nodeJson("/api/v1/amm/reserves")
  ]);
  return normalizeNativeAmmSnapshot({ identity, poolsSnapshot, reservesSnapshot });
}
