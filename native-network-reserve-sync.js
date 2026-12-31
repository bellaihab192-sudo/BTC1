import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
// Do not silently point the reserve worker at a generic/legacy node service.
const NODE_URL = (Bun.env.BTC_V31_NODE_URL || "").trim().replace(/\/$/, "");
const NODE_TOKEN = Bun.env.BTC_V31_NODE_TOKEN || "";
const NATIVE_NETWORK_ID = "btc-native";
// V31 software release uses this stable consensus chain ID; the Genesis hash
// below is the immutable discriminator that prevents legacy/foreign chain reuse.
const V31_CONSENSUS_CHAIN_ID = "btc-mainnet-v10";
const V31_CANONICAL_GENESIS_HASH = "bfb41a155050972de714a51ed3a8a2ebbad169b374692da894b2238aefc3fe31";
const EXPECTED_CHAIN_ID = (Bun.env.BTC_V31_CHAIN_ID || "").trim();
const EXPECTED_GENESIS_HASH = (Bun.env.BTC_V31_GENESIS_HASH || "").trim().toLowerCase();

let sql;
let started = false;
let running = false;

function assertV31Configuration(expectedChainId, expectedGenesisHash, nodeUrl = NODE_URL) {
  if (!nodeUrl) throw new Error("BTC_V31_NODE_URL must explicitly identify the deployed V31 service");
  if (expectedChainId !== V31_CONSENSUS_CHAIN_ID) {
    throw new Error("BTC_V31_CHAIN_ID must equal the canonical V31 consensus chain ID");
  }
  if (String(expectedGenesisHash || "").toLowerCase() !== V31_CANONICAL_GENESIS_HASH) {
    throw new Error("BTC_V31_GENESIS_HASH does not match the pinned canonical V31 Genesis");
  }
}

function db() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(DATABASE_URL, { max: 1, idle_timeout: 15, connect_timeout: 10 });
  return sql;
}

function integerString(value, label) {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + " is not a safe non-negative integer");
    return String(value);
  }
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(label + " is not a non-negative integer");
  }
  return value;
}

export function normalizeNativeReserveSnapshot({ identity, balance, tip, nodeStatus, address,
  expectedChainId = EXPECTED_CHAIN_ID, expectedGenesisHash = EXPECTED_GENESIS_HASH,
  nodeUrl = NODE_URL }) {
  assertV31Configuration(expectedChainId, expectedGenesisHash, nodeUrl);
  if (!identity || identity.chain_id !== expectedChainId ||
      identity.asset_id !== "btc:native" || identity.symbol !== "BTC" ||
      String(identity.genesis_hash || "").toLowerCase() !== expectedGenesisHash ||
      identity.network_status !== "mainnet_active") {
    throw new Error("native node identity is not the configured, active V31 Bitcoin Mainnet");
  }
  if (!/^btc[0-9a-f]{64}$/.test(address || "") || !balance || balance.address !== address) {
    throw new Error("native reserve address mismatch");
  }
  if (balance.network_id !== expectedChainId) throw new Error("wallet response belongs to a different network");
  if (!Array.isArray(balance.utxos) || balance.utxos.length > 100000) throw new Error("wallet UTXO response is invalid or oversized");

  // The liquidity endpoint must describe the exact same canonical V31 tip.
  const canonicalTip = tip?.canonical_tip || tip;
  if (!canonicalTip || canonicalTip.chain_id !== expectedChainId ||
      String(canonicalTip.genesis_hash || "").toLowerCase() !== expectedGenesisHash) {
    throw new Error("liquidity reserve view does not identify the configured V31 chain");
  }
  const height = Number(balance.height);
  const tipHeight = Number(canonicalTip.height);
  if (!Number.isSafeInteger(height) || height < 0 || !Number.isSafeInteger(tipHeight) || tipHeight !== height) {
    throw new Error("wallet balance and canonical reserve view heights do not match");
  }
  const blockHash = String(canonicalTip.tip_hash || canonicalTip.block_hash || "").toLowerCase();
  const balanceBlockHash = String(balance.block_hash || balance.tip_hash || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(blockHash) || balanceBlockHash !== blockHash) {
    throw new Error("wallet and liquidity reserve view do not match the same canonical block hash");
  }
  const statusHeight = Number(nodeStatus?.height);
  const statusHash = String(nodeStatus?.tip_hash || "").toLowerCase();
  if (!Number.isSafeInteger(statusHeight) || statusHeight !== height || statusHash !== blockHash) {
    throw new Error("V31 node status height/hash does not match the canonical reserve snapshot");
  }

  const balanceSatoshis = BigInt(integerString(balance.balance_satoshi, "balance_satoshi"));
  const spendableSatoshis = BigInt(integerString(balance.spendable_balance_satoshi, "spendable_balance_satoshi"));
  if (spendableSatoshis > balanceSatoshis) throw new Error("spendable balance exceeds total balance");

  const spendableSet = new Set((Array.isArray(balance.spendable_utxos) ? balance.spendable_utxos : [])
    .map(u => String(u?.outpoint?.txid || "").toLowerCase() + ":" + String(u?.outpoint?.index ?? "")));
  let utxoTotal = 0n;
  let spendableUtxoTotal = 0n;
  const normalizedUtxos = balance.utxos.map(utxo => {
    const output = utxo?.output;
    const outpoint = utxo?.outpoint;
    const txid = String(outpoint?.txid || "").toLowerCase();
    const outputIndex = Number(outpoint?.index);
    if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isSafeInteger(outputIndex) || outputIndex < 0 ||
        !output || output.address !== address ||
        (output.asset_id && output.asset_id !== "btc:native")) {
      throw new Error("reserve UTXO has an invalid outpoint, address, or non-native asset");
    }
    const value = BigInt(integerString(output.value, "UTXO output value"));
    if (value <= 0n) throw new Error("reserve UTXO value must be positive");
    utxoTotal += value;
    const outputHeight = Number(utxo.height);
    if (!Number.isSafeInteger(outputHeight) || outputHeight < 0) throw new Error("reserve UTXO height is invalid");
    const coinbase = Boolean(utxo.coinbase);
    const isSpendable = spendableSet.has(txid + ":" + String(outputIndex)) &&
      !(coinbase && (height + 1 < outputHeight || height + 1 - outputHeight < 100));
    if (isSpendable) spendableUtxoTotal += value;
    return {
      txid, outputIndex, valueSatoshis: value.toString(),
      assetId: "btc:native", outputAddress: output.address,
      coinbase, outputHeight,
      poolId: output.liquidity_pool_id || null,
      ammReservePoolId: output.amm_reserve_pool_id || null,
      lpTokenPoolId: output.lp_token_pool_id || null,
      isSpendable
    };
  });
  if (utxoTotal !== balanceSatoshis) throw new Error("wallet balance does not equal the sum of canonical native UTXOs");
  if (spendableUtxoTotal !== spendableSatoshis) throw new Error("spendable balance does not equal the sum of mature, unreserved native UTXOs");

  return {
    chainId: identity.chain_id,
    genesisHash: String(identity.genesis_hash).toLowerCase(),
    networkStatus: identity.network_status,
    height,
    blockHash,
    balanceSatoshis: balanceSatoshis.toString(),
    spendableBalanceSatoshis: spendableSatoshis.toString(),
    utxoCount: normalizedUtxos.length,
    utxos: normalizedUtxos
  };
}

async function nodeJson(path) {
  assertV31Configuration(EXPECTED_CHAIN_ID, EXPECTED_GENESIS_HASH);
  const headers = { accept: "application/json" };
  if (NODE_TOKEN) headers["x-token"] = NODE_TOKEN;
  const response = await fetch(NODE_URL + path, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error("V31 node returned HTTP " + response.status + " for " + path);
  return response.json();
}


export function normalizeCanonicalAmmReadiness({ identity, poolsSnapshot, reservesSnapshot, stateSnapshot,
  expectedChainId = EXPECTED_CHAIN_ID, expectedGenesisHash = EXPECTED_GENESIS_HASH }) {
  const chainId = expectedChainId;
  const genesisHash = String(expectedGenesisHash || "").toLowerCase();
  if (!identity || identity.chain_id !== chainId ||
      String(identity.genesis_hash || "").toLowerCase() !== genesisHash ||
      identity.network_status !== "mainnet_active") {
    throw new Error("canonical AMM identity is not the configured active V31 Mainnet");
  }
  const snapshots = [poolsSnapshot, reservesSnapshot, stateSnapshot];
  const height = Number(poolsSnapshot?.height);
  const tipHash = String(poolsSnapshot?.tip_hash || "").toLowerCase();
  if (!Number.isSafeInteger(height) || height < 0 || !/^[0-9a-f]{64}$/.test(tipHash)) {
    throw new Error("canonical AMM snapshot has an invalid height or tip hash");
  }
  for (const snapshot of snapshots) {
    if (snapshot?.network_id !== chainId || Number(snapshot.height) !== height ||
        String(snapshot.tip_hash || "").toLowerCase() !== tipHash) {
      throw new Error("V31 AMM registry, reserves, and state are not pinned to one canonical tip");
    }
  }
  if (!Array.isArray(poolsSnapshot.pools) || !Array.isArray(reservesSnapshot.reserves)) {
    throw new Error("V31 AMM registry or reserve snapshot is malformed");
  }
  const pools = poolsSnapshot.pools;
  const poolIds = new Set();
  for (const pool of pools) {
    if (!pool || typeof pool.pool_id !== "string" || !pool.pool_id ||
        typeof pool.asset0 !== "string" || typeof pool.asset1 !== "string" ||
        poolIds.has(pool.pool_id)) {
      throw new Error("V31 AMM registry contains an invalid or duplicate pool");
    }
    poolIds.add(pool.pool_id);
  }
  const reserveIds = new Set();
  let fundedPoolCount = 0;
  for (const reserve of reservesSnapshot.reserves) {
    const poolId = reserve?.pool_id;
    if (typeof poolId !== "string" || reserveIds.has(poolId) || !poolIds.has(poolId)) {
      throw new Error("V31 AMM reserve view references an unknown or duplicate pool");
    }
    reserveIds.add(poolId);
    const registration = pools.find(pool => pool.pool_id === poolId);
    if (reserve.asset0 !== registration.asset0 || reserve.asset1 !== registration.asset1) {
      throw new Error("V31 AMM reserve assets do not match canonical pool registration");
    }
    const reserve0 = BigInt(integerString(String(reserve.reserve0 ?? reserve.reserve0_base_units ?? "0"), "AMM reserve0"));
    const reserve1 = BigInt(integerString(String(reserve.reserve1 ?? reserve.reserve1_base_units ?? "0"), "AMM reserve1"));
    if (reserve0 > 0n && reserve1 > 0n) fundedPoolCount++;
  }
  const registryConsistent = reserveIds.size === poolIds.size;
  const consensusIntegrated = stateSnapshot.consensus_integrated === true;
  const executionAvailable = stateSnapshot.execution_available === true;
  const swapsEnabled = reservesSnapshot.swaps_enabled === true;
  const lpSharesEnabled = reservesSnapshot.lp_shares_enabled === true;
  const ready = registryConsistent && fundedPoolCount > 0 && consensusIntegrated &&
    executionAvailable && swapsEnabled && lpSharesEnabled;
  return {
    available: true,
    networkId: chainId,
    height,
    tipHash,
    registeredPoolCount: pools.length,
    reservePoolCount: reservesSnapshot.reserves.length,
    fundedPoolCount,
    registryConsistent,
    consensusIntegrated,
    executionAvailable,
    swapsEnabled,
    lpSharesEnabled,
    ready,
    stateSource: stateSnapshot.state_source || "unknown",
    reason: ready ? null : "V31 canonical AMM funding, LP consensus, and executable settlement gates are not all satisfied"
  };
}

async function readCanonicalAmmReadiness() {
  const [identity, poolsSnapshot, reservesSnapshot, stateSnapshot] = await Promise.all([
    nodeJson("/api/v1/network/identity"),
    nodeJson("/api/v1/amm/pools"),
    nodeJson("/api/v1/amm/reserves"),
    nodeJson("/api/v1/amm/state")
  ]);
  return normalizeCanonicalAmmReadiness({ identity, poolsSnapshot, reservesSnapshot, stateSnapshot });
}

export async function syncNativeNetworkReserveOnce() {
  assertV31Configuration(EXPECTED_CHAIN_ID, EXPECTED_GENESIS_HASH);
  const client = db();
  const rows = await client.unsafe(
    "SELECT id, network_id, address FROM native_network_reserve_addresses WHERE network_id=$1 AND address_role='bridge_reserve' ORDER BY created_at DESC LIMIT 2",
    [NATIVE_NETWORK_ID]
  );
  if (rows.length !== 1) throw new Error("exactly one registered btc-native official reserve address is required");
  const reserve = rows[0];
  const [run] = await client.unsafe(
    "INSERT INTO native_network_reserve_sync_runs (network_id, reserve_address, status) VALUES ($1,$2,'running') RETURNING id",
    [reserve.network_id, reserve.address]
  );
  try {
    const address = encodeURIComponent(reserve.address);
    const [identity, balance, tip, nodeStatus] = await Promise.all([
      nodeJson("/api/v1/network/identity"),
      nodeJson("/api/v1/wallet/balance?address=" + address),
      nodeJson("/api/v1/liquidity/reserves"),
      nodeJson("/api/v1/node/status")
    ]);
    const snapshot = normalizeNativeReserveSnapshot({ identity, balance, tip, nodeStatus, address: reserve.address });
    await client.begin(async tx => {
      await tx.unsafe(
        "UPDATE native_network_reserve_addresses SET verification_status='verified', verified_balance_satoshis=$1, verified_spendable_balance_satoshis=$2, verified_utxo_count=$3, last_verified_at=now(), updated_at=now() WHERE id=$4",
        [snapshot.balanceSatoshis, snapshot.spendableBalanceSatoshis, snapshot.utxoCount, reserve.id]
      );
      await tx.unsafe(
        "UPDATE native_network_reserve_sync_runs SET node_chain_id=$1, node_genesis_hash=$2, node_network_status=$3, block_height=$4, block_hash=$5, balance_satoshis=$6, spendable_balance_satoshis=$7, utxo_count=$8, status='succeeded', finished_at=now(), error_code=NULL, error_message=NULL WHERE id=$9",
        [snapshot.chainId, snapshot.genesisHash, snapshot.networkStatus, snapshot.height, snapshot.blockHash, snapshot.balanceSatoshis, snapshot.spendableBalanceSatoshis, snapshot.utxoCount, run.id]
      );
      await tx.unsafe(
        "UPDATE trusted_assets SET network_verification_status='verified', verified_chain_id=$1, verified_genesis_hash=$2, last_network_verification_at=now(), updated_at=now() WHERE asset_id='btc-native' AND trust_status='trusted'",
        [snapshot.chainId, snapshot.genesisHash]
      );
      await tx.unsafe(
        "DELETE FROM native_network_reserve_utxos WHERE reserve_address_id=$1",
        [reserve.id]
      );
      for (const utxo of snapshot.utxos) {
        await tx.unsafe(
          `INSERT INTO native_network_reserve_utxos
            (reserve_address_id, network_id, reserve_address, txid, output_index,
             value_satoshis, asset_id, output_address, coinbase, output_height,
             pool_id, amm_reserve_pool_id, lp_token_pool_id, is_spendable,
             snapshot_block_height, snapshot_block_hash, snapshot_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now())`,
          [reserve.id, reserve.network_id, reserve.address, utxo.txid, utxo.outputIndex,
           utxo.valueSatoshis, utxo.assetId, utxo.outputAddress, utxo.coinbase, utxo.outputHeight,
           utxo.poolId, utxo.ammReservePoolId, utxo.lpTokenPoolId, utxo.isSpendable,
           snapshot.height, snapshot.blockHash]
        );
      }
      await tx.unsafe(
        `INSERT INTO dex_reserve_backings
          (dex_id, reserve_address_id, network_id, asset_id, backing_type,
           verified_total_satoshis, verified_available_satoshis, utxo_count,
           block_height, block_hash, status, last_verified_at, updated_at)
         VALUES ('bitcoin-mainnet-dex', $1, $2, 'btc-native', 'native-utxo-reserve',
           $3, $4, $5, $6, $7, 'verified', now(), now())
         ON CONFLICT (dex_id, reserve_address_id) DO UPDATE SET
           verified_total_satoshis=EXCLUDED.verified_total_satoshis,
           verified_available_satoshis=EXCLUDED.verified_available_satoshis,
           utxo_count=EXCLUDED.utxo_count,
           block_height=EXCLUDED.block_height,
           block_hash=EXCLUDED.block_hash,
           status='verified',
           last_verified_at=now(),
           updated_at=now()`,
        [reserve.id, reserve.network_id, snapshot.balanceSatoshis, snapshot.spendableBalanceSatoshis,
         snapshot.utxoCount, snapshot.height, snapshot.blockHash]
      );
    });
    console.log("V31 native BTC reserve sync succeeded:", {
      chainId: snapshot.chainId, height: snapshot.height,
      balanceSatoshis: snapshot.balanceSatoshis,
      spendableBalanceSatoshis: snapshot.spendableBalanceSatoshis,
      utxoCount: snapshot.utxoCount
    });
    return snapshot;
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500);
    await client.unsafe(
      "UPDATE native_network_reserve_sync_runs SET status='failed', error_code='NATIVE_RESERVE_SYNC_FAILED', error_message=$1, finished_at=now() WHERE id=$2",
      [message, run.id]
    ).catch(() => {});
    await client.begin(async tx => {
      await tx.unsafe(
        "UPDATE native_network_reserve_addresses SET verification_status='verification_failed', updated_at=now() WHERE id=$1",
        [reserve.id]
      );
      await tx.unsafe(
        "UPDATE dex_reserve_backings SET status='failed', updated_at=now() WHERE dex_id='bitcoin-mainnet-dex' AND reserve_address_id=$1",
        [reserve.id]
      );
      await tx.unsafe(
        "UPDATE trusted_assets SET network_verification_status='failed', last_network_verification_at=now(), updated_at=now() WHERE asset_id='btc-native' AND trust_status='trusted'"
      );
    }).catch(() => {});
    throw error;
  }
}

export async function getNativeNetworkReserveStatus() {
  const client = db();
  const reserves = await client.unsafe(
    "SELECT network_id, address, address_role, verification_status, verified_balance_satoshis::text AS verified_balance_satoshis, verified_spendable_balance_satoshis::text AS verified_spendable_balance_satoshis, verified_utxo_count, last_verified_at FROM native_network_reserve_addresses WHERE network_id=$1 AND address_role='bridge_reserve' ORDER BY created_at DESC LIMIT 1",
    [NATIVE_NETWORK_ID]
  );
  const runs = await client.unsafe(
    "SELECT node_chain_id, node_genesis_hash, node_network_status, block_height, block_hash, balance_satoshis::text AS balance_satoshis, spendable_balance_satoshis::text AS spendable_balance_satoshis, utxo_count, status, error_code, error_message, started_at, finished_at FROM native_network_reserve_sync_runs WHERE network_id=$1 ORDER BY started_at DESC LIMIT 1",
    [NATIVE_NETWORK_ID]
  );
  const backings = await client.unsafe(
    "SELECT dex_id, network_id, asset_id, backing_type, verified_total_satoshis::text AS verified_total_satoshis, verified_available_satoshis::text AS verified_available_satoshis, utxo_count, block_height, block_hash, status, last_verified_at FROM dex_reserve_backings WHERE dex_id='bitcoin-mainnet-dex' AND network_id=$1 ORDER BY updated_at DESC LIMIT 1",
    [NATIVE_NETWORK_ID]
  );
  const trustedAssets = await client.unsafe(
    "SELECT asset_id, trust_status, network_id, network_verification_status, verified_chain_id, verified_genesis_hash, decimals, logo_url, last_network_verification_at FROM trusted_assets WHERE asset_id='btc-native' LIMIT 1"
  );
  const nativeUtxoSnapshots = await client.unsafe(
    `SELECT COUNT(*)::text AS utxo_count,
            COALESCE(SUM(value_satoshis),0)::text AS total_satoshis,
            COUNT(*) FILTER (WHERE is_spendable)::text AS spendable_utxo_count,
            COALESCE(SUM(value_satoshis) FILTER (WHERE is_spendable),0)::text AS spendable_satoshis,
            MAX(snapshot_block_height) AS block_height,
            MAX(snapshot_block_hash) AS block_hash,
            MAX(snapshot_at) AS snapshot_at
       FROM native_network_reserve_utxos
      WHERE reserve_address_id = (
        SELECT id FROM native_network_reserve_addresses
         WHERE network_id=$1 AND address_role='bridge_reserve'
         ORDER BY created_at DESC LIMIT 1
      )`,
    [NATIVE_NETWORK_ID]
  );
  const reserveBackingVerified = Boolean(backings[0] && backings[0].status === "verified" &&
    backings[0].last_verified_at && Date.now() - new Date(backings[0].last_verified_at).getTime() <= 120000);
  let canonicalAmm;
  try {
    canonicalAmm = await readCanonicalAmmReadiness();
  } catch (error) {
    canonicalAmm = {
      available: false, registeredPoolCount: 0, reservePoolCount: 0,
      fundedPoolCount: 0, consensusIntegrated: false, executionAvailable: false,
      swapsEnabled: false, lpSharesEnabled: false, ready: false,
      reason: String(error?.message || error).slice(0, 300)
    };
  }
  const dexBackingLinked = reserveBackingVerified && canonicalAmm.available === true &&
    canonicalAmm.registryConsistent === true && canonicalAmm.fundedPoolCount > 0;
  return {
    reserve: reserves[0] || null,
    latestSync: runs[0] || null,
    trustedAsset: trustedAssets[0] || null,
    nativeUtxoSnapshot: nativeUtxoSnapshots[0] || null,
    dexBacking: backings[0] || null,
    reserveBackingVerified,
    canonicalAmm,
    dexBackingLinked,
    dexTradingEnabled: dexBackingLinked && canonicalAmm.ready === true,
    payoutsEnabled: false
  };
}

export function startNativeNetworkReserveSync() {
  if (started) return;
  started = true;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await syncNativeNetworkReserveOnce(); }
    catch (error) { console.error("V31 native BTC reserve sync failed:", error?.message || String(error)); }
    finally { running = false; }
  };
  void tick();
  setInterval(tick, 60000);
}
