import postgres from "postgres";
import { quotePoolSwap } from "./amm-engine.js";
import { calculateNativeBtcFeeApr } from "./amm-apr.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const SCALE = 10n ** 18n;
let sql;
function db() {
  if (!DATABASE_URL) throw Object.assign(new Error("DATABASE_URL is not configured"), { status: 503 });
  if (!sql) sql = postgres(DATABASE_URL, { max: 10, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}
function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function decimalToBaseUnits(value, decimals, field) {
  const s = String(value);
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(s)) fail("invalid " + field);
  const [whole, fraction = ""] = s.split(".");
  if (fraction.length > decimals) fail(field + " exceeds asset precision");
  return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
}
function baseUnitsToDecimal(value, decimals) {
  const n = BigInt(value), scale = 10n ** BigInt(decimals);
  const whole = n / scale;
  const fraction = (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : String(whole);
}
function uuid() { return crypto.randomUUID(); }
async function ledgerAccount(tx, userId, assetId, type) {
  await tx`INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
    VALUES (${userId}, ${assetId}, ${type})
    ON CONFLICT (owner_user_id, asset_id, account_type)
      WHERE owner_user_id IS NOT NULL DO NOTHING`;
  const rows = await tx`SELECT id FROM ledger_accounts
    WHERE owner_user_id = ${userId} AND asset_id = ${assetId} AND account_type = ${type} FOR UPDATE`;
  if (!rows[0]) fail("ledger account unavailable", 503);
  return rows[0].id;
}
async function systemCustodyAccount(tx, assetId) {
  await tx`INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
    VALUES (NULL, ${assetId}, 'custody')
    ON CONFLICT (asset_id, account_type) WHERE owner_user_id IS NULL DO NOTHING`;
  const rows = await tx`SELECT id FROM ledger_accounts
    WHERE owner_user_id IS NULL AND asset_id = ${assetId} AND account_type = 'custody' FOR UPDATE`;
  if (!rows[0]) fail("pool custody account unavailable", 503);
  return rows[0].id;
}
async function balance(tx, accountId, assetId) {
  const rows = await tx`SELECT COALESCE(SUM(amount_base_units),0)::text AS amount
    FROM ledger_postings WHERE account_id = ${accountId} AND asset_key = ${assetId}`;
  return BigInt(rows[0].amount);
}
async function postSwapJournal(tx, swapId, userIn, poolIn, poolOut, userOut, assetIn, assetOut, amountIn, amountOut) {
  const journalId = uuid();
  await tx`INSERT INTO ledger_journals (id, reference_type, reference_id, status)
    VALUES (${journalId}, 'amm_swap', ${swapId}, 'pending')`;
  const entries = [
    [userIn, assetIn, -amountIn], [poolIn, assetIn, amountIn],
    [poolOut, assetOut, -amountOut], [userOut, assetOut, amountOut]
  ];
  for (const [accountId, assetKey, amount] of entries) {
    await tx`INSERT INTO ledger_postings (id, journal_id, account_id, asset_key, amount_base_units)
      VALUES (${uuid()}, ${journalId}, ${accountId}, ${assetKey}, ${amount.toString()})`;
  }
  await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
  return journalId;
}

export async function listAmmPools() {
  return db()`
    SELECT p.id, p.asset0_id AS "asset0Id", a0.symbol AS "asset0Symbol",
      p.asset1_id AS "asset1Id", a1.symbol AS "asset1Symbol",
      p.reserve0_base_units::text AS "reserve0BaseUnits",
      p.reserve1_base_units::text AS "reserve1BaseUnits",
      p.fee_bps AS "feeBps", p.status
    FROM amm_pools p
    JOIN exchange_assets a0 ON a0.id=p.asset0_id
    JOIN exchange_assets a1 ON a1.id=p.asset1_id
    ORDER BY p.id
  `;
}

export async function getAmmQuote({ poolId, assetInId, amountIn }) {
  if (!poolId || !assetInId) fail("poolId and assetInId are required");
  const rows = await db()`
    SELECT p.*, a0.decimals AS decimals0, a1.decimals AS decimals1
    FROM amm_pools p
    JOIN exchange_assets a0 ON a0.id=p.asset0_id
    JOIN exchange_assets a1 ON a1.id=p.asset1_id
    WHERE p.id=${poolId} AND p.status='active'
  `;
  const p = rows[0];
  if (!p) fail("AMM pool is unavailable", 404);
  const inputIs0 = assetInId === p.asset0_id;
  if (!inputIs0 && assetInId !== p.asset1_id) fail("asset is not part of this pool");
  const decimalsIn = inputIs0 ? p.decimals0 : p.decimals1;
  const decimalsOut = inputIs0 ? p.decimals1 : p.decimals0;
  const input = decimalToBaseUnits(amountIn, decimalsIn, "amountIn");
  const quote = quotePoolSwap({
    reserve0: String(p.reserve0_base_units), reserve1: String(p.reserve1_base_units),
    assetIn: inputIs0 ? "asset0" : "asset1", amountIn: input.toString(), feeBps: p.fee_bps
  });
  return {
    poolId, assetInId, assetOutId: inputIs0 ? p.asset1_id : p.asset0_id,
    amountIn: baseUnitsToDecimal(input, decimalsIn),
    amountOut: baseUnitsToDecimal(quote.amountOut, decimalsOut),
    amountOutBaseUnits: quote.amountOut, feeBaseUnits: quote.feeAmount,
    feeBps: quote.feeBps, reserve0After: inputIs0 ? quote.reserveInAfter : quote.reserveOutAfter,
    reserve1After: inputIs0 ? quote.reserveOutAfter : quote.reserveInAfter
  };
}

export function assertNativeAmmSettlementSupported(pool) {
  const nativeIds = new Set(["btc-native", "btc:native"]);
  if (pool && (nativeIds.has(pool.asset0_id) || nativeIds.has(pool.asset1_id))) {
    fail("native BTC AMM swaps cannot settle through the database-only ledger path; V31 consensus transaction construction, signing, broadcast, and canonical confirmation are not integrated", 503);
  }
}

export async function executeAmmSwap({ userId, poolId, assetInId, amountIn, minAmountOut, idempotencyKey }) {
  if (Bun.env.AMM_SWAPS_ENABLED !== "true") fail("AMM swaps are disabled pending reserve, custody and settlement verification", 503);
  if (!userId || !poolId || !assetInId) fail("authentication and swap fields are required", 400);
  if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128) fail("Idempotency-Key header required", 400);
  const client = db();
  return client.begin(async tx => {
    const poolRows = await tx`
      SELECT p.*, a0.symbol AS symbol0, a0.decimals AS decimals0, a0.trading_enabled AS trading0,
        a1.symbol AS symbol1, a1.decimals AS decimals1, a1.trading_enabled AS trading1
      FROM amm_pools p
      JOIN exchange_assets a0 ON a0.id=p.asset0_id
      JOIN exchange_assets a1 ON a1.id=p.asset1_id
      WHERE p.id=${poolId} AND p.status='active' FOR UPDATE OF p`;
    const p = poolRows[0];
    if (!p || !p.trading0 || !p.trading1) fail("pool or one of its assets is disabled", 409);
    assertNativeAmmSettlementSupported(p);
    const assetIds = [p.asset0_id, p.asset1_id].sort();
    for (const assetId of assetIds) await tx`SELECT pg_advisory_xact_lock(hashtext(${"amm-asset:" + assetId}))`;
    const inputIs0 = assetInId === p.asset0_id;
    if (!inputIs0 && assetInId !== p.asset1_id) fail("asset is not part of this pool");
    const decimalsIn = inputIs0 ? p.decimals0 : p.decimals1;
    const decimalsOut = inputIs0 ? p.decimals1 : p.decimals0;
    const amount = decimalToBaseUnits(amountIn, decimalsIn, "amountIn");
    const minimum = decimalToBaseUnits(minAmountOut, decimalsOut, "minAmountOut");
    if (amount <= 0n || minimum <= 0n) fail("amounts must be positive");
    const hashInput = [poolId, assetInId, amount.toString(), minimum.toString()].join("|");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hashInput));
    const requestHash = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
    const prior = await tx`SELECT request_hash, id::text, amount_out_base_units::text
      FROM amm_swaps WHERE user_id=${userId} AND idempotency_key=${idempotencyKey} FOR UPDATE`;
    if (prior[0]) {
      if (prior[0].request_hash !== requestHash) fail("idempotency key reused with different swap parameters", 409);
      return { swapId: prior[0].id, amountOutBaseUnits: prior[0].amount_out_base_units, replayed: true };
    }
    if (p.asset0_id === "btc-native" || p.asset1_id === "btc-native") {
      const backing = await tx`
        SELECT b.status AS backing_status, b.last_verified_at,
          s.status AS sync_status, s.node_network_status, s.finished_at
        FROM dex_reserve_backings b
        JOIN LATERAL (
          SELECT status, node_network_status, finished_at
          FROM native_network_reserve_sync_runs
          WHERE network_id=b.network_id ORDER BY started_at DESC LIMIT 1
        ) s ON TRUE
        WHERE b.dex_id='bitcoin-mainnet-dex' AND b.network_id='btc-native'
        ORDER BY b.updated_at DESC LIMIT 1`;
      if (!backing[0] || backing[0].backing_status !== "verified" ||
          backing[0].sync_status !== "succeeded" || backing[0].node_network_status !== "mainnet_active" ||
          !backing[0].last_verified_at || Date.now() - new Date(backing[0].last_verified_at).getTime() > 120000 ||
          !backing[0].finished_at || Date.now() - new Date(backing[0].finished_at).getTime() > 120000) {
        fail("native Bitcoin Mainnet reserve is not freshly verified on an active mainnet node", 503);
      }
    }
    const reserveIn = BigInt(inputIs0 ? p.reserve0_base_units : p.reserve1_base_units);
    const reserveOut = BigInt(inputIs0 ? p.reserve1_base_units : p.reserve0_base_units);
    const quote = quotePoolSwap({
      reserve0: String(p.reserve0_base_units), reserve1: String(p.reserve1_base_units),
      assetIn: inputIs0 ? "asset0" : "asset1", amountIn: amount.toString(), feeBps: p.fee_bps
    });
    const output = BigInt(quote.amountOut);
    if (output < minimum) fail("quoted output is below minAmountOut; refresh quote", 409);
    const assetOutId = inputIs0 ? p.asset1_id : p.asset0_id;
    const userIn = await ledgerAccount(tx, userId, assetInId, "user_available");
    const userOut = await ledgerAccount(tx, userId, assetOutId, "user_available");
    const custodyIn = await systemCustodyAccount(tx, assetInId);
    const custodyOut = await systemCustodyAccount(tx, assetOutId);
    if (await balance(tx, userIn, assetInId) < amount) fail("insufficient available input balance", 409);
    const custodyBalanceIn = await balance(tx, custodyIn, assetInId);
    const custodyBalanceOut = await balance(tx, custodyOut, assetOutId);
    const totalReserves = await tx`
      SELECT COALESCE(SUM(CASE WHEN asset0_id=${assetInId} THEN reserve0_base_units
        WHEN asset1_id=${assetInId} THEN reserve1_base_units ELSE 0 END),0)::text AS in_total,
        COALESCE(SUM(CASE WHEN asset0_id=${assetOutId} THEN reserve0_base_units
        WHEN asset1_id=${assetOutId} THEN reserve1_base_units ELSE 0 END),0)::text AS out_total
      FROM amm_pools WHERE status IN ('active','halted')`;
    if (custodyBalanceIn < BigInt(totalReserves[0].in_total) ||
        custodyBalanceOut < BigInt(totalReserves[0].out_total)) fail("pool custody does not cover recorded AMM reserves", 503);
    const swapId = uuid();
    const journalId = await postSwapJournal(tx, swapId, userIn, custodyIn, custodyOut, userOut,
      assetInId, assetOutId, amount, output);
    const next0 = inputIs0 ? BigInt(quote.reserveInAfter) : BigInt(quote.reserveOutAfter);
    const next1 = inputIs0 ? BigInt(quote.reserveOutAfter) : BigInt(quote.reserveInAfter);
    await tx`UPDATE amm_pools SET reserve0_base_units=${next0.toString()},
      reserve1_base_units=${next1.toString()}, updated_at=now() WHERE id=${poolId}`;
    await tx`INSERT INTO amm_swaps
      (id,pool_id,user_id,asset_in_id,asset_out_id,amount_in_base_units,amount_out_base_units,
       fee_base_units,fee_bps,request_hash,idempotency_key,ledger_journal_id)
      VALUES (${swapId},${poolId},${userId},${assetInId},${assetOutId},${amount.toString()},
       ${output.toString()},${quote.feeAmount},${quote.feeBps},${requestHash},${idempotencyKey},${journalId})`;
    const [newInBalance, newOutBalance] = await Promise.all([
      balance(tx, custodyIn, assetInId), balance(tx, custodyOut, assetOutId)
    ]);
    const [reservesIn, reservesOut] = await Promise.all([
      tx`SELECT COALESCE(SUM(CASE WHEN asset0_id=${assetInId} THEN reserve0_base_units
        WHEN asset1_id=${assetInId} THEN reserve1_base_units ELSE 0 END),0)::text AS total
        FROM amm_pools WHERE status IN ('active','halted')`,
      tx`SELECT COALESCE(SUM(CASE WHEN asset0_id=${assetOutId} THEN reserve0_base_units
        WHEN asset1_id=${assetOutId} THEN reserve1_base_units ELSE 0 END),0)::text AS total
        FROM amm_pools WHERE status IN ('active','halted')`
    ]);
    if (newInBalance < BigInt(reservesIn[0].total) || newOutBalance < BigInt(reservesOut[0].total)) {
      fail("post-swap custody reconciliation failed", 503);
    }
    return { swapId, poolId, assetInId, assetOutId,
      amountIn: baseUnitsToDecimal(amount, decimalsIn),
      amountOut: baseUnitsToDecimal(output, decimalsOut),
      feeBaseUnits: quote.feeAmount, feeBps: quote.feeBps, ledgerJournalId: journalId, status: "settled" };
  });
}


export async function listAmmAprAnalytics({ poolId = null } = {}) {
  const rows = await db()`
    SELECT p.id, p.asset0_id AS "asset0Id", a0.symbol AS "asset0Symbol",
      p.asset1_id AS "asset1Id", a1.symbol AS "asset1Symbol",
      p.reserve0_base_units::text AS "reserve0BaseUnits",
      p.reserve1_base_units::text AS "reserve1BaseUnits", p.status,
      (
        COALESCE((
          SELECT b.status FROM dex_reserve_backings b
          WHERE b.dex_id='bitcoin-mainnet-dex' AND b.network_id='btc-native'
          ORDER BY b.updated_at DESC LIMIT 1
        ), 'missing')='verified'
        AND COALESCE((
          SELECT s.status FROM native_network_reserve_sync_runs s
          WHERE s.network_id='btc-native' ORDER BY s.started_at DESC LIMIT 1
        ), '')='succeeded'
        AND COALESCE((
          SELECT s.node_network_status FROM native_network_reserve_sync_runs s
          WHERE s.network_id='btc-native' ORDER BY s.started_at DESC LIMIT 1
        ), '')='mainnet_active'
        AND COALESCE((
          SELECT b.last_verified_at > now()-interval '2 minutes'
          FROM dex_reserve_backings b
          WHERE b.dex_id='bitcoin-mainnet-dex' AND b.network_id='btc-native'
          ORDER BY b.updated_at DESC LIMIT 1
        ), false)
        AND COALESCE((
          SELECT s.finished_at > now()-interval '2 minutes'
          FROM native_network_reserve_sync_runs s
          WHERE s.network_id='btc-native' ORDER BY s.started_at DESC LIMIT 1
        ), false)
      ) AS "nativeReserveBackingVerified",
      (
        COALESCE((
          SELECT SUM(lp.amount_base_units)::numeric
          FROM ledger_accounts la JOIN ledger_postings lp ON lp.account_id=la.id AND lp.asset_key=la.asset_id
          WHERE la.owner_user_id IS NULL AND la.account_type='custody' AND la.asset_id=p.asset0_id
        ),0) >= COALESCE((
          SELECT SUM(CASE WHEN ap.asset0_id=p.asset0_id THEN ap.reserve0_base_units
            WHEN ap.asset1_id=p.asset0_id THEN ap.reserve1_base_units ELSE 0 END)
          FROM amm_pools ap WHERE ap.status IN ('active','halted')
        ),0)
        AND
        COALESCE((
          SELECT SUM(lp.amount_base_units)::numeric
          FROM ledger_accounts la JOIN ledger_postings lp ON lp.account_id=la.id AND lp.asset_key=la.asset_id
          WHERE la.owner_user_id IS NULL AND la.account_type='custody' AND la.asset_id=p.asset1_id
        ),0) >= COALESCE((
          SELECT SUM(CASE WHEN ap.asset0_id=p.asset1_id THEN ap.reserve0_base_units
            WHEN ap.asset1_id=p.asset1_id THEN ap.reserve1_base_units ELSE 0 END)
          FROM amm_pools ap WHERE ap.status IN ('active','halted')
        ),0)
      ) AS "custodyReconciled",
      COALESCE((
        SELECT json_agg(json_build_object(
          'assetInId', s.asset_in_id,
          'feeBaseUnits', s.fee_base_units::text
        ) ORDER BY s.created_at)
        FROM amm_swaps s
        WHERE s.pool_id=p.id AND s.created_at >= now()-interval '24 hours'
      ), '[]'::json) AS "swaps24h"
    FROM amm_pools p
    JOIN exchange_assets a0 ON a0.id=p.asset0_id
    JOIN exchange_assets a1 ON a1.id=p.asset1_id
    WHERE p.asset1_id='btc-native' AND (${poolId}::text IS NULL OR p.id=${poolId})
    ORDER BY p.id
  `;
  return rows.map(pool => {
    const swaps = Array.isArray(pool.swaps24h) ? pool.swaps24h : [];
    const nativeReserveBackingVerified = pool.nativeReserveBackingVerified === true;
    const custodyReconciled = pool.custodyReconciled === true;
    const eligible = pool.status === "active" && nativeReserveBackingVerified && custodyReconciled;
    const apr = calculateNativeBtcFeeApr({
      reserve0: pool.reserve0BaseUnits,
      reserve1: pool.reserve1BaseUnits,
      asset0Id: pool.asset0Id,
      asset1Id: pool.asset1Id,
      swaps,
      poolStatus: eligible ? "active" : "disabled"
    });
    return {
      poolId: pool.id,
      pair: pool.asset0Symbol + "/BTC",
      asset0Id: pool.asset0Id,
      nativeQuoteAssetId: pool.asset1Id,
      status: pool.status,
      nativeReserveBackingVerified,
      custodyReconciled,
      reserve0BaseUnits: pool.reserve0BaseUnits,
      reserveNativeBtcBaseUnits: pool.reserve1BaseUnits,
      swaps24h: swaps.length,
      ...apr,
      aprSource: "internal-amm-recorded-fees",
      note: "Estimated fee APR from the preceding 24 hours, annualized. Hidden when the native reserve backing is stale or pool custody does not reconcile. Not a guaranteed yield and not PancakeSwap APR."
    };
  });
}
