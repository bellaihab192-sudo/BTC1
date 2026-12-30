import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const NODE_URL = (Bun.env.BTC_NODE_URL || "http://btc-mainnet-node.railway.internal:8081").replace(/\/$/, "");
const NODE_TOKEN = Bun.env.BTC_NODE_TOKEN || "";
const NATIVE_NETWORK_ID = "btc-native";
// V31 identity must be supplied from the deployed V31 node's own identity endpoint.
// Never silently accept the legacy V10 chain identity as the native reserve source.
const EXPECTED_CHAIN_ID = (Bun.env.BTC_NATIVE_EXPECTED_CHAIN_ID || "").trim();
const EXPECTED_GENESIS_HASH = (Bun.env.BTC_NATIVE_EXPECTED_GENESIS_HASH || "").trim().toLowerCase();

let sql;
let started = false;
let running = false;

function assertV31IdentityConfiguration(expectedChainId, expectedGenesisHash) {
  if (!expectedChainId || expectedChainId === "btc-mainnet-v10" ||
      !/^[a-zA-Z0-9:_-]{3,128}$/.test(expectedChainId)) {
    throw new Error("BTC_NATIVE_EXPECTED_CHAIN_ID must be set to the deployed V31 chain_id; legacy V10 is rejected");
  }
  if (!/^[0-9a-f]{64}$/.test(expectedGenesisHash || "")) {
    throw new Error("BTC_NATIVE_EXPECTED_GENESIS_HASH must be the 64-character genesis_hash reported by the deployed V31 node");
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

export function normalizeNativeReserveSnapshot({ identity, balance, tip, address,
  expectedChainId = EXPECTED_CHAIN_ID, expectedGenesisHash = EXPECTED_GENESIS_HASH }) {
  assertV31IdentityConfiguration(expectedChainId, expectedGenesisHash);
  if (!identity || identity.chain_id !== expectedChainId ||
      identity.asset_id !== "btc:native" || identity.symbol !== "BTC" ||
      String(identity.genesis_hash || "").toLowerCase() !== expectedGenesisHash.toLowerCase()) {
    throw new Error("native node identity does not match the configured V31 Bitcoin Mainnet chain and genesis");
  }
  if (!/^btc[0-9a-f]{64}$/.test(address || "") || !balance || balance.address !== address) {
    throw new Error("native reserve address mismatch");
  }
  if (balance.network_id !== EXPECTED_CHAIN_ID) throw new Error("wallet response belongs to a different network");
  if (!Array.isArray(balance.utxos) || balance.utxos.length > 100000) throw new Error("wallet UTXO response is invalid or oversized");

  const height = Number(balance.height);
  const tipHeight = Number(tip?.height);
  if (!Number.isSafeInteger(height) || height < 0 || !Number.isSafeInteger(tipHeight) || tipHeight !== height) {
    throw new Error("wallet balance and canonical reserve view heights do not match");
  }
  const blockHash = String(tip?.tip_hash || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(blockHash)) throw new Error("canonical node tip hash is missing or invalid");

  const balanceSatoshis = BigInt(integerString(balance.balance_satoshi, "balance_satoshi"));
  const spendableSatoshis = BigInt(integerString(balance.spendable_balance_satoshi, "spendable_balance_satoshi"));
  if (spendableSatoshis > balanceSatoshis) throw new Error("spendable balance exceeds total balance");

  let utxoTotal = 0n;
  for (const utxo of balance.utxos) {
    const output = utxo?.output;
    if (!output || (output.asset_id && output.asset_id !== "btc:native")) {
      throw new Error("reserve UTXO contains an invalid or non-native asset");
    }
    const value = BigInt(integerString(output.value, "UTXO output value"));
    if (value <= 0n) throw new Error("reserve UTXO value must be positive");
    utxoTotal += value;
  }
  if (utxoTotal !== balanceSatoshis) throw new Error("wallet balance does not equal the sum of canonical native UTXOs");

  return {
    chainId: identity.chain_id,
    genesisHash: String(identity.genesis_hash).toLowerCase(),
    networkStatus: typeof identity.network_status === "string" ? identity.network_status.slice(0, 128) : null,
    height,
    blockHash,
    balanceSatoshis: balanceSatoshis.toString(),
    spendableBalanceSatoshis: spendableSatoshis.toString(),
    utxoCount: balance.utxos.length
  };
}

async function nodeJson(path) {
  if (!NODE_URL) throw new Error("BTC_NODE_URL is not configured");
  const headers = { accept: "application/json" };
  if (NODE_TOKEN) headers["x-token"] = NODE_TOKEN;
  const response = await fetch(NODE_URL + path, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error("native node returned HTTP " + response.status + " for " + path);
  return response.json();
}

export async function syncNativeNetworkReserveOnce() {
  assertV31IdentityConfiguration();
  const client = db();
  const rows = await client.unsafe(
    "SELECT id, network_id, address FROM native_network_reserve_addresses WHERE network_id=$1 AND address_role='bridge_reserve' ORDER BY created_at DESC LIMIT 2",
    [NATIVE_NETWORK_ID]
  );
  if (rows.length !== 1) throw new Error("exactly one registered btc-native bridge reserve address is required");
  const reserve = rows[0];
  const [run] = await client.unsafe(
    "INSERT INTO native_network_reserve_sync_runs (network_id, reserve_address, status) VALUES ($1,$2,'running') RETURNING id",
    [reserve.network_id, reserve.address]
  );
  try {
    const address = encodeURIComponent(reserve.address);
    const [identity, balance, tip] = await Promise.all([
      nodeJson("/api/v1/network/identity"),
      nodeJson("/api/v1/wallet/balance?address=" + address),
      nodeJson("/api/v1/liquidity/reserves")
    ]);
    const snapshot = normalizeNativeReserveSnapshot({ identity, balance, tip, address: reserve.address });
    const mainnetActive = snapshot.networkStatus === "mainnet_active";
    const backingStatus = mainnetActive ? "verified" : "pending";
    const addressStatus = mainnetActive ? "verified" : "pending_onchain_verification";
    await client.begin(async tx => {
      await tx.unsafe(
        "UPDATE native_network_reserve_addresses SET verification_status=$1, verified_balance_satoshis=$2, verified_spendable_balance_satoshis=$3, verified_utxo_count=$4, last_verified_at=CASE WHEN $1='verified' THEN now() ELSE last_verified_at END, updated_at=now() WHERE id=$5",
        [addressStatus, snapshot.balanceSatoshis, snapshot.spendableBalanceSatoshis, snapshot.utxoCount, reserve.id]
      );
      await tx.unsafe(
        "UPDATE native_network_reserve_sync_runs SET node_chain_id=$1, node_genesis_hash=$2, node_network_status=$3, block_height=$4, block_hash=$5, balance_satoshis=$6, spendable_balance_satoshis=$7, utxo_count=$8, status='succeeded', finished_at=now(), error_code=NULL, error_message=NULL WHERE id=$9",
        [snapshot.chainId, snapshot.genesisHash, snapshot.networkStatus, snapshot.height, snapshot.blockHash, snapshot.balanceSatoshis, snapshot.spendableBalanceSatoshis, snapshot.utxoCount, run.id]
      );
      await tx.unsafe(
        `INSERT INTO dex_reserve_backings
          (dex_id, reserve_address_id, network_id, asset_id, backing_type,
           verified_total_satoshis, verified_available_satoshis, utxo_count,
           block_height, block_hash, status, last_verified_at, updated_at)
         VALUES ('bitcoin-mainnet-dex', $1, $2, 'btc-native', 'native-utxo-reserve',
           $3, $4, $5, $6, $7, $8, CASE WHEN $8='verified' THEN now() ELSE NULL END, now())
         ON CONFLICT (dex_id, reserve_address_id) DO UPDATE SET
           verified_total_satoshis=EXCLUDED.verified_total_satoshis,
           verified_available_satoshis=EXCLUDED.verified_available_satoshis,
           utxo_count=EXCLUDED.utxo_count,
           block_height=EXCLUDED.block_height,
           block_hash=EXCLUDED.block_hash,
           status=EXCLUDED.status,
           last_verified_at=EXCLUDED.last_verified_at,
           updated_at=now()`,
        [reserve.id, reserve.network_id, snapshot.balanceSatoshis, snapshot.spendableBalanceSatoshis,
         snapshot.utxoCount, snapshot.height, snapshot.blockHash, backingStatus]
      );
    });
    console.log("Native BTC reserve sync succeeded:", {
      chainId: snapshot.chainId,
      height: snapshot.height,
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
  return {
    reserve: reserves[0] || null,
    latestSync: runs[0] || null,
    dexBacking: backings[0] || null,
    dexBackingLinked: Boolean(backings[0] && backings[0].status === "verified"),
    dexTradingEnabled: false,
    payoutsEnabled: false
  };
}

export function startNativeNetworkReserveSync() {
  if (started) return;
  started = true;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await syncNativeNetworkReserveOnce();
    } catch (error) {
      console.error("Native BTC reserve sync failed:", error?.message || String(error));
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(tick, 60000);
}
