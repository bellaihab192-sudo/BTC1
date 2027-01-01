import postgres from "postgres";
import { matchLimitOrder } from "./exchange-engine.js";
import { deriveBitcoinMainnetDepositAddress } from "./bitcoin-deposit-address.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const SCALE = 10n ** 18n;
const V31_CONSENSUS_CHAIN_ID = "btc-mainnet-v10";
const V31_CANONICAL_GENESIS_HASH = "bfb41a155050972de714a51ed3a8a2ebbad169b374692da894b2238aefc3fe31";
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:[.][0-9]{1,18})?$/;
let sql;

function db() {
  if (!DATABASE_URL) throw Object.assign(new Error("DATABASE_URL is not configured"), { status: 503 });
  if (!sql) sql = postgres(DATABASE_URL, { max: 10, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}
function units(value, field, allowZero = false) {
  const s = String(value);
  if (!DECIMAL.test(s)) throw Object.assign(new Error("invalid " + field), { status: 400 });
  const [whole, fraction = ""] = s.split(".");
  const n = BigInt(whole) * SCALE + BigInt((fraction + "0".repeat(18)).slice(0,18));
  if (allowZero ? n < 0n : n <= 0n) throw Object.assign(new Error("invalid " + field), { status: 400 });
  return n;
}
function fmt(n) {
  const whole = n / SCALE;
  const fraction = (n % SCALE).toString().padStart(18,"0").replace(/0+$/,"");
  return fraction ? whole + "." + fraction : String(whole);
}
function mul(a,b) { return a * b / SCALE; }
export function toBaseUnits(value18, decimals, field = "amount") {
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 18) throw Object.assign(new Error("unsupported asset precision"),{status:400});
  const divisor = 10n ** BigInt(18-d);
  if (value18 % divisor !== 0n) throw Object.assign(new Error(field + " exceeds asset precision"),{status:400});
  return value18 / divisor;
}
function uuid() { return crypto.randomUUID(); }

async function account(tx, userId, assetId, type) {
  await tx`
    INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
    VALUES (${userId}, ${assetId}, ${type})
    ON CONFLICT (owner_user_id, asset_id, account_type)
      WHERE owner_user_id IS NOT NULL DO NOTHING
  `;
  const rows = await tx`
    SELECT id FROM ledger_accounts
    WHERE owner_user_id = ${userId} AND asset_id = ${assetId} AND account_type = ${type}
    FOR UPDATE
  `;
  return rows[0].id;
}

async function journal(tx, referenceType, referenceId, postings) {
  const journalId = uuid();
  await tx`INSERT INTO ledger_journals (id, reference_type, reference_id, status)
    VALUES (${journalId}, ${referenceType}, ${referenceId}, 'pending')`;
  for (const p of postings) {
    if (p.amount === 0n) continue;
    await tx`INSERT INTO ledger_postings (id, journal_id, account_id, asset_key, amount_base_units)
      VALUES (${uuid()}, ${journalId}, ${p.accountId}, ${p.assetKey}, ${p.amount.toString()})`;
  }
  await tx`UPDATE ledger_journals SET status = 'posted' WHERE id = ${journalId}`;
  return journalId;
}

async function ensureAccounts(tx, userId, market) {
  return {
    baseAvailable: await account(tx,userId,market.base_asset_id,"user_available"),
    baseLocked: await account(tx,userId,market.base_asset_id,"user_locked"),
    quoteAvailable: await account(tx,userId,market.quote_asset_id,"user_available"),
    quoteLocked: await account(tx,userId,market.quote_asset_id,"user_locked")
  };
}

async function availableBalance(tx, accountId, assetId) {
  const rows = await tx`SELECT COALESCE(SUM(amount_base_units),0)::text AS balance
    FROM ledger_postings WHERE account_id = ${accountId} AND asset_key = ${assetId}`;
  return BigInt(rows[0].balance);
}

export async function listExchangeAssets() {
  const client = db();
  return client`
    SELECT id, name, symbol, network, decimals,
      logo_url AS "logoUrl", is_native AS "isNative",
      trading_enabled AS "tradingEnabled",
      deposit_enabled AS "depositEnabled",
      withdrawal_enabled AS "withdrawalEnabled"
    FROM exchange_assets
    ORDER BY is_native DESC, symbol ASC
  `;
}

export async function listExchangeMarkets() {
  const client = db();
  return client`
    SELECT m.id, m.status, b.symbol AS base_symbol, q.symbol AS quote_symbol,
      m.price_tick::text, m.quantity_step::text, m.min_quantity::text
    FROM exchange_markets m
    JOIN exchange_assets b ON b.id = m.base_asset_id
    JOIN exchange_assets q ON q.id = m.quote_asset_id
    WHERE m.status = 'active' AND b.trading_enabled = TRUE AND q.trading_enabled = TRUE ORDER BY m.id
  `;
}

export async function listExchangeMarketCatalog() {
  const client = db();
  return client`
    SELECT m.id, m.status, b.symbol AS base_symbol, q.symbol AS quote_symbol,
      b.trading_enabled AS base_trading_enabled,
      q.trading_enabled AS quote_trading_enabled,
      b.deposit_enabled AS base_deposit_enabled,
      q.deposit_enabled AS quote_deposit_enabled,
      b.withdrawal_enabled AS base_withdrawal_enabled,
      q.withdrawal_enabled AS quote_withdrawal_enabled,
      b.logo_url AS base_logo_url, q.logo_url AS quote_logo_url,
      b.is_native AS base_is_native, q.is_native AS quote_is_native
    FROM exchange_markets m
    JOIN exchange_assets b ON b.id = m.base_asset_id
    JOIN exchange_assets q ON q.id = m.quote_asset_id
    ORDER BY m.id
  `;
}

export async function getExchangeOrderBook(marketId, depth = 25) {
  if (!marketId || marketId.length > 80) throw Object.assign(new Error("invalid market"),{status:400});
  const client = db();
  const safeDepth = Math.max(1,Math.min(50,Number(depth)||25));
  const rows = await client`
    SELECT side, price::text, SUM(quantity-filled_quantity)::text AS quantity,
      COUNT(*)::int AS orders
    FROM exchange_orders
    WHERE market_id = ${marketId} AND status IN ('open','partially_filled')
    GROUP BY side, price
    ORDER BY side, CASE WHEN side='buy' THEN price END DESC,
      CASE WHEN side='sell' THEN price END ASC
  `;
  return {
    bids: rows.filter(r=>r.side==="buy").slice(0,safeDepth),
    asks: rows.filter(r=>r.side==="sell").slice(0,safeDepth)
  };
}

export async function placeLimitOrder({ userId, marketId, side, price, quantity, idempotencyKey }) {
  // Fail closed until matching, ledger reconciliation, and operational release
  // checks have been run against the production database.
  if (Bun.env.EXCHANGE_TRADING_ENABLED !== "true")
    throw Object.assign(new Error("order entry is disabled pending production safety verification"), { status: 503 });
  if (!userId || !marketId || !["buy","sell"].includes(side)) throw Object.assign(new Error("invalid order"),{status:400});
  if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128)
    throw Object.assign(new Error("Idempotency-Key header required"),{status:400});
  const priceUnits = units(price,"price"), quantityUnits = units(quantity,"quantity");
  const client = db();
  return client.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${marketId}))`;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${userId + ":" + idempotencyKey}))`;
    const prior = await tx`SELECT response, request_hash FROM exchange_idempotency_keys
      WHERE user_id=${userId} AND idempotency_key=${idempotencyKey} FOR UPDATE`;
    const requestHash = await crypto.subtle.digest("SHA-256",new TextEncoder().encode([marketId,side,fmt(priceUnits),fmt(quantityUnits)].join("|")));
    const hashHex = [...new Uint8Array(requestHash)].map(x=>x.toString(16).padStart(2,"0")).join("");
    if (prior[0]) {
      if (prior[0].request_hash !== hashHex) throw Object.assign(new Error("idempotency key reused with different order"),{status:409});
      if (prior[0].response) return prior[0].response;
    } else {
      await tx`INSERT INTO exchange_idempotency_keys (user_id,idempotency_key,request_hash)
        VALUES (${userId},${idempotencyKey},${hashHex})`;
    }
    const markets = await tx`SELECT m.*, b.symbol AS base_symbol, q.symbol AS quote_symbol,
      b.decimals AS base_decimals, q.decimals AS quote_decimals
      FROM exchange_markets m JOIN exchange_assets b ON b.id=m.base_asset_id
      JOIN exchange_assets q ON q.id=m.quote_asset_id
      WHERE m.id=${marketId} AND m.status='active' AND b.trading_enabled=TRUE AND q.trading_enabled=TRUE FOR UPDATE OF m`;
    const market = markets[0];
    if (!market) throw Object.assign(new Error("market unavailable"),{status:404});
    if (priceUnits % units(market.price_tick,"price tick") !== 0n ||
        quantityUnits % units(market.quantity_step,"quantity step") !== 0n ||
        quantityUnits < units(market.min_quantity,"minimum quantity"))
      throw Object.assign(new Error("price or quantity does not meet market increments"),{status:400});
    const accounts = await ensureAccounts(tx,userId,market);
    const reserve = side==="buy"
      ? toBaseUnits(mul(priceUnits,quantityUnits),market.quote_decimals,"quote reserve")
      : toBaseUnits(quantityUnits,market.base_decimals,"base quantity");
    toBaseUnits(quantityUnits,market.base_decimals,"base quantity");
    const reserveAsset = side==="buy" ? market.quote_asset_id : market.base_asset_id;
    const availableAccount = side==="buy" ? accounts.quoteAvailable : accounts.baseAvailable;
    const lockedAccount = side==="buy" ? accounts.quoteLocked : accounts.baseLocked;
    const balance = await availableBalance(tx,availableAccount,reserveAsset);
    if (balance < reserve) throw Object.assign(new Error("insufficient available balance"),{status:409});
    const orderId = uuid();
    await tx`INSERT INTO exchange_orders (id,user_id,market_id,client_order_id,side,order_type,price,quantity)
      VALUES (${orderId},${userId},${marketId},${idempotencyKey},${side},'limit',${fmt(priceUnits)},${fmt(quantityUnits)})`;
    await journal(tx,"exchange_order_reserve",orderId,[
      {accountId:availableAccount,assetKey:reserveAsset,amount:-reserve},
      {accountId:lockedAccount,assetKey:reserveAsset,amount:reserve}
    ]);

    const restingRows = await tx`SELECT id::text,user_id::text,market_id,side,price::text,quantity::text,
      (quantity-filled_quantity)::text AS remaining_quantity,status,created_at
      FROM exchange_orders
      WHERE market_id=${marketId} AND side=${side==="buy"?"sell":"buy"}
        AND status IN ('open','partially_filled') AND user_id <> ${userId}
        AND ((${side}='buy' AND price <= ${fmt(priceUnits)}) OR (${side}='sell' AND price >= ${fmt(priceUnits)}))
      ORDER BY CASE WHEN ${side}='buy' THEN price END ASC,
        CASE WHEN ${side}='sell' THEN price END DESC, created_at ASC, id ASC
      FOR UPDATE`;
    const makerOrders = restingRows.map(r=>({
      id:r.id, userId:r.user_id, marketId:r.market_id, side:r.side, price:r.price,
      quantity:r.quantity, remainingQuantity:r.remaining_quantity, status:r.status, createdAt:r.created_at
    }));
    const incoming = {id:orderId,userId,marketId,side,price:fmt(priceUnits),quantity:fmt(quantityUnits),
      remainingQuantity:fmt(quantityUnits),createdAt:new Date().toISOString()};
    const matched = matchLimitOrder(incoming,makerOrders);
    let incomingFilled = 0n;
    const makerFilled = new Map();
    for (const trade of matched.trades) {
      const maker = makerOrders.find(o=>o.id===trade.makerOrderId);
      const buyer = side==="buy" ? incoming : maker;
      const seller = side==="sell" ? incoming : maker;
      const buyerAccounts = await ensureAccounts(tx,buyer.userId,market);
      const sellerAccounts = await ensureAccounts(tx,seller.userId,market);
      const q = units(trade.quantity,"trade quantity"), p = units(trade.price,"trade price");
      const baseQuantity = toBaseUnits(q,market.base_decimals,"trade quantity");
      const cost = toBaseUnits(mul(p,q),market.quote_decimals,"trade quote amount");
      const buyerReserve = toBaseUnits(mul(units(buyer.price,"buyer limit price"),q),market.quote_decimals,"buyer quote reserve");
      const refund = buyerReserve-cost;
      const tradeId = uuid();
      const buyerQuote = [
        {accountId:buyerAccounts.quoteLocked,assetKey:market.quote_asset_id,amount:-buyerReserve},
        {accountId:buyerAccounts.quoteAvailable,assetKey:market.quote_asset_id,amount:refund},
        {accountId:sellerAccounts.quoteAvailable,assetKey:market.quote_asset_id,amount:cost}
      ];
      const basePostings = [
        {accountId:sellerAccounts.baseLocked,assetKey:market.base_asset_id,amount:-baseQuantity},
        {accountId:buyerAccounts.baseAvailable,assetKey:market.base_asset_id,amount:baseQuantity}
      ];
      const journalId = await journal(tx,"exchange_trade",tradeId,[...buyerQuote,...basePostings]);
      await tx`INSERT INTO exchange_trades (id,market_id,maker_order_id,taker_order_id,price,quantity,ledger_journal_id)
        VALUES (${tradeId},${marketId},${trade.makerOrderId},${orderId},${trade.price},${trade.quantity},${journalId})`;
      incomingFilled += q;
      makerFilled.set(maker.id,(makerFilled.get(maker.id)||0n)+q);
    }
    for (const maker of makerOrders) {
      const filled = makerFilled.get(maker.id);
      if (!filled) continue;
      const newFilled = units(maker.quantity,"maker quantity")-units(maker.remainingQuantity,"maker remaining")+filled;
      const newRemaining = units(maker.quantity,"maker quantity")-newFilled;
      await tx`UPDATE exchange_orders SET filled_quantity=${fmt(newFilled)},
        status=${newRemaining===0n?"filled":"partially_filled"},updated_at=now() WHERE id=${maker.id}`;
    }
    const finalFilled = incomingFilled;
    const remaining = quantityUnits-finalFilled;
    await tx`UPDATE exchange_orders SET filled_quantity=${fmt(finalFilled)},
      status=${remaining===0n?"filled":finalFilled>0n?"partially_filled":"open"},updated_at=now()
      WHERE id=${orderId}`;
    const response = {orderId,marketId,side,price:fmt(priceUnits),quantity:fmt(quantityUnits),
      filledQuantity:fmt(finalFilled),remainingQuantity:fmt(remaining),
      status:remaining===0n?"filled":finalFilled>0n?"partially_filled":"open",
      trades:matched.trades.length};
    await tx`UPDATE exchange_idempotency_keys SET response=${tx.json(response)}
      WHERE user_id=${userId} AND idempotency_key=${idempotencyKey}`;
    return response;
  });
}

export async function cancelLimitOrder({ userId, orderId }) {
  if (!userId || !orderId) throw Object.assign(new Error("invalid order"),{status:400});
  const client=db();
  return client.begin(async tx=>{
    const rows=await tx`SELECT o.*,m.base_asset_id,m.quote_asset_id,b.decimals AS base_decimals,q.decimals AS quote_decimals
      FROM exchange_orders o JOIN exchange_markets m ON m.id=o.market_id
      JOIN exchange_assets b ON b.id=m.base_asset_id JOIN exchange_assets q ON q.id=m.quote_asset_id
      WHERE o.id=${orderId} AND o.user_id=${userId} FOR UPDATE OF o`;
    const order=rows[0];
    if(!order) throw Object.assign(new Error("order not found"),{status:404});
    if(!["open","partially_filled"].includes(order.status)) return {orderId,status:order.status};
    const remaining=units(order.quantity,"quantity")-units(order.filled_quantity,"filled quantity",true);
    const assetId=order.side==="buy"?order.quote_asset_id:order.base_asset_id;
    const locked=await account(tx,userId,assetId,"user_locked");
    const available=await account(tx,userId,assetId,"user_available");
    const release=order.side==="buy"
      ? toBaseUnits(mul(units(order.price,"price"),remaining),order.quote_decimals,"quote release")
      : toBaseUnits(remaining,order.base_decimals,"base release");
    await journal(tx,"exchange_order_cancel",order.id,[
      {accountId:locked,assetKey:assetId,amount:-release},
      {accountId:available,assetKey:assetId,amount:release}
    ]);
    await tx`UPDATE exchange_orders SET status='cancelled',updated_at=now() WHERE id=${orderId}`;
    return {orderId,status:"cancelled",released:fmt(release),assetId};
  });
}


export async function listUserExchangeOrders(userId, limit = 50) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const client = db();
  return client`
    SELECT o.id::text AS "orderId", o.market_id AS "marketId",
      b.symbol AS "baseSymbol", q.symbol AS "quoteSymbol",
      o.side, o.order_type AS "orderType", o.price::text,
      o.quantity::text, o.filled_quantity::text AS "filledQuantity",
      o.status, o.created_at AS "createdAt", o.updated_at AS "updatedAt"
    FROM exchange_orders o
    JOIN exchange_markets m ON m.id=o.market_id
    JOIN exchange_assets b ON b.id=m.base_asset_id
    JOIN exchange_assets q ON q.id=m.quote_asset_id
    WHERE o.user_id=${userId}
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT ${safeLimit}
  `;
}

export async function listUserExchangeBalances(userId) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const client = db();
  // Return the complete asset catalogue, including zero balances, so the
  // canonical native BTC asset is visible before the first ledger posting.
  // This is an internal exchange-ledger balance, never an on-chain wallet claim.
  return client`
    SELECT a.id AS "assetId", a.symbol, a.name,
      COALESCE(SUM(p.amount_base_units),0)::text AS "balanceBaseUnits",
      COALESCE(SUM(p.amount_base_units) FILTER (WHERE la.account_type='user_available'),0)::text AS "availableBaseUnits",
      COALESCE(SUM(p.amount_base_units) FILTER (WHERE la.account_type='user_locked'),0)::text AS "lockedBaseUnits",
      a.decimals, a.logo_url AS "logoUrl", a.is_native AS "isNative"
    FROM exchange_assets a
    LEFT JOIN ledger_accounts la
      ON la.asset_id=a.id AND la.owner_user_id=${userId}
      AND la.account_type IN ('user_available','user_locked')
    LEFT JOIN ledger_postings p ON p.account_id=la.id
    GROUP BY a.id,a.symbol,a.name,a.decimals,a.logo_url,a.is_native
    ORDER BY a.is_native DESC,a.symbol,a.id
  `;
}


// Readiness probe for the standalone Exchange service. This verifies the
// persistent database and the minimum schema required by account/trading APIs.
export async function checkExchangeDatabase() {
  const client = db();
  const [row] = await client`
    SELECT current_database() AS database_name,
      to_regclass('public.app_users') IS NOT NULL AS app_users,
      to_regclass('public.ledger_journals') IS NOT NULL AS ledger_journals,
      to_regclass('public.exchange_assets') IS NOT NULL AS exchange_assets,
      to_regclass('public.exchange_markets') IS NOT NULL AS exchange_markets,
      to_regclass('public.exchange_orders') IS NOT NULL AS exchange_orders,
      to_regclass('public.exchange_trades') IS NOT NULL AS exchange_trades
  `;
  const required = ["app_users","ledger_journals","exchange_assets","exchange_markets","exchange_orders","exchange_trades"];
  const missing = required.filter((key) => row[key] !== true);
  if (row.database_name !== "btc_exchange" || missing.length) {
    throw Object.assign(new Error("Exchange database schema is not ready"), {
      status: 503, missing, database: row.database_name
    });
  }
  return { database: row.database_name, schema: "ready" };
}


export async function getExchangeHealth() {
  const client = db();
  const [row] = await client`
    SELECT current_database() AS database_name,
      (SELECT count(*)::int FROM exchange_assets WHERE trading_enabled) AS trading_assets,
      (SELECT count(*)::int FROM exchange_markets WHERE status='active') AS active_markets,
      (SELECT count(*)::int FROM exchange_networks WHERE deposit_enabled) AS deposit_networks,
      (SELECT count(*)::int FROM exchange_networks WHERE withdrawal_enabled) AS withdrawal_networks,
      (SELECT count(*)::int FROM exchange_networks WHERE bridge_enabled) AS bridge_networks,
      (SELECT count(*)::int FROM staking_programs WHERE status='active') AS active_staking_programs
  `;
  const tradingReady = row.database_name === "btc_exchange" && row.trading_assets >= 2 && row.active_markets > 0;
  const orderEntryEnabled = Bun.env.EXCHANGE_TRADING_ENABLED === "true";
  return {
    database: row.database_name, schema: "ready",
    trading: tradingReady ? "configured" : "disabled",
    orderEntryEnabled,
    ammSwapEnabled: Bun.env.AMM_SWAPS_ENABLED === "true",
    activeMarkets: row.active_markets, tradingAssets: row.trading_assets,
    depositNetworks: row.deposit_networks, withdrawalNetworks: row.withdrawal_networks,
    bridgeNetworks: row.bridge_networks, activeStakingPrograms: row.active_staking_programs
  };
}


export async function getNativeWithdrawalReadiness() {
  const client = db();
  const [schema] = await client`
    SELECT
      to_regclass('public.native_network_reserve_addresses') IS NOT NULL AS reserve_addresses,
      to_regclass('public.native_network_reserve_utxos') IS NOT NULL AS reserve_utxos,
      to_regclass('public.native_network_withdrawal_utxo_reservations') IS NOT NULL AS withdrawal_reservations,
      to_regclass('public.native_network_withdrawal_executions') IS NOT NULL AS withdrawal_executions,
      to_regclass('public.native_network_withdrawal_jobs') IS NOT NULL AS signing_jobs,
      to_regclass('public.native_network_withdrawal_broadcast_jobs') IS NOT NULL AS broadcast_jobs,
      to_regprocedure('public.approve_native_network_withdrawal(uuid,uuid,text)') IS NOT NULL AS approval_function,
      to_regprocedure('public.claim_native_network_withdrawal_job(text,integer)') IS NOT NULL AS signing_claim_function,
      to_regprocedure('public.claim_native_network_withdrawal_broadcast_job(text,integer)') IS NOT NULL AS broadcast_claim_function,
      to_regprocedure('public.mark_native_network_withdrawal_broadcast(uuid,text)') IS NOT NULL AS broadcast_mark_function,
      to_regprocedure('public.settle_native_network_withdrawal(uuid,integer,text,bigint)') IS NOT NULL AS settlement_function,
      to_regprocedure('public.reverse_native_network_withdrawal_settlement(uuid)') IS NOT NULL AS reorg_reversal_function
  `;
  const schemaKeys = [
    "reserve_addresses","reserve_utxos","withdrawal_reservations","withdrawal_executions",
    "signing_jobs","broadcast_jobs","approval_function","signing_claim_function",
    "broadcast_claim_function","broadcast_mark_function","settlement_function","reorg_reversal_function"
  ];
  const missingSchemaObjects = schemaKeys.filter(key => schema[key] !== true);
  if (missingSchemaObjects.length) {
    return { ready:false, schemaReady:false, missingSchemaObjects,
      networkEnabled:false, assetEnabled:false, reserveSnapshotFresh:false,
      spendableReserveUtxos:0, nodeIdentityVerified:false, signerReady:false,
      feeConfigured:false, workerEnabled:false, broadcastEnabled:false };
  }

  const [state] = await client`
    SELECT
      COALESCE((SELECT withdrawal_enabled FROM exchange_networks WHERE id='btc-native'),false) AS network_enabled,
      COALESCE((SELECT withdrawal_enabled FROM exchange_assets WHERE id='btc-native'),false) AS asset_enabled,
      EXISTS(
        SELECT 1 FROM native_network_reserve_addresses
         WHERE network_id='btc-native'
           AND address='btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
           AND verification_status='verified'
           AND last_verified_at>=now()-interval '5 minutes'
      ) AS reserve_snapshot_fresh,
      (SELECT count(*)::int FROM native_network_reserve_utxos u
        JOIN native_network_reserve_addresses a ON a.id=u.reserve_address_id
       WHERE a.network_id='btc-native'
         AND a.address='btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
         AND u.network_id='btc-native' AND u.is_spendable=true
         AND u.snapshot_at>=now()-interval '5 minutes') AS spendable_reserve_utxos
  `;

  const expectedChainId = (Bun.env.BTC_V31_CHAIN_ID || "").trim();
  const expectedGenesis = (Bun.env.BTC_V31_GENESIS_HASH || "").trim().toLowerCase();
  const nodeUrl = (Bun.env.BTC_V31_NODE_URL || "").trim().replace(/\/$/,"");
  const signerToken = Bun.env.V31_NATIVE_RESERVE_SIGNER_TOKEN || "";
  let nodeIdentityVerified = false;
  let signerReady = false;
  let signerSeedConfigured = false;
  let reserveAddressConfigured = false;
  let nodeError = null;
  let signerError = null;
  if (nodeUrl && expectedChainId===V31_CONSENSUS_CHAIN_ID && expectedGenesis===V31_CANONICAL_GENESIS_HASH) {
    const headers = { accept:"application/json" };
    if (Bun.env.BTC_V31_NODE_TOKEN) headers["x-token"] = Bun.env.BTC_V31_NODE_TOKEN;
    try {
      const identityResponse = await fetch(nodeUrl+"/api/v1/network/identity",{
        headers,signal:AbortSignal.timeout(8000)
      });
      if (!identityResponse.ok) throw new Error("V31 identity endpoint unavailable");
      const identity = await identityResponse.json();
      nodeIdentityVerified = identity.chain_id===expectedChainId &&
        String(identity.genesis_hash||"").toLowerCase()===expectedGenesis &&
        identity.network_status==="mainnet_active";
      if (!nodeIdentityVerified) nodeError = "V31 node identity does not match the pinned Mainnet";
    } catch (error) {
      nodeError = error?.message || "V31 node identity check failed";
    }
    if (nodeIdentityVerified) {
      if (signerToken.length<32) {
        signerError = "V31 signer token is not configured on the web service";
      } else {
        try {
          const signerResponse = await fetch(nodeUrl+"/api/v1/native-reserve/signer/status",{
            headers:{...headers,"x-v31-reserve-signer-token":signerToken},
            signal:AbortSignal.timeout(8000)
          });
          if (!signerResponse.ok) throw new Error("V31 signer readiness endpoint unavailable");
          const signer = await signerResponse.json();
          signerSeedConfigured = signer.configured===true;
          reserveAddressConfigured = signer.reserve_address_configured===true;
          signerReady = signer.ready===true && signer.key_matches_reserve===true;
          if (!signerSeedConfigured) signerError = "V31_NATIVE_RESERVE_SIGNING_SEED_HEX is missing on the node";
          else if (!reserveAddressConfigured) signerError = "V31_NATIVE_RESERVE_ADDRESS is missing on the node";
          else if (!signerReady) signerError = "V31 signing seed does not control the configured official reserve address";
        } catch (error) {
          signerError = error?.message || "V31 signer readiness check failed";
        }
      }
    }
  } else {
    nodeError = "V31 node URL or exact canonical chain ID/Genesis configuration is missing or mismatched";
  }

  const feeText = (Bun.env.NATIVE_NETWORK_WITHDRAWAL_FEE_SATS || "").trim();
  const feeConfigured = /^(?:[1-9][0-9]*)$/.test(feeText);
  const workerEnabled = Bun.env.NATIVE_NETWORK_WITHDRAWAL_WORKER_ENABLED === "true";
  const broadcastEnabled = Bun.env.NATIVE_NETWORK_WITHDRAWAL_BROADCAST_ENABLED === "true";
  const schemaReady = missingSchemaObjects.length===0;
  const reserveSnapshotFresh = state.reserve_snapshot_fresh===true && Number(state.spendable_reserve_utxos)>0;
  const ready = schemaReady && state.network_enabled===true && state.asset_enabled===true &&
    reserveSnapshotFresh && nodeIdentityVerified && signerReady && feeConfigured &&
    workerEnabled && broadcastEnabled;
  return {
    ready, schemaReady, missingSchemaObjects,
    networkEnabled:state.network_enabled===true,
    assetEnabled:state.asset_enabled===true,
    reserveSnapshotFresh,
    spendableReserveUtxos:Number(state.spendable_reserve_utxos),
    nodeIdentityVerified, signerReady, signerSeedConfigured, reserveAddressConfigured,
    feeConfigured, workerEnabled, broadcastEnabled,
    nodeError, signerError, signerTokenConfigured:signerToken.length>=32
  };
}


function safeHistoryLimit(value) {
  const n = Number(value);
  return Number.isInteger(n) ? Math.max(1, Math.min(100, n)) : 50;
}

export async function listUserDeposits(userId, limit = 50) {
  const client = db();
  return client`
    SELECT d.id::text, d.txid, d.output_index::text, d.amount_base_units::text,
      d.confirmations, d.required_confirmations, d.status, d.first_seen_at,
      d.finalized_at, a.symbol AS asset, n.display_name AS network
    FROM chain_deposits d
    JOIN exchange_assets a ON a.id=d.asset_id
    JOIN exchange_networks n ON n.id=d.network_id
    WHERE d.user_id=${userId}
    ORDER BY d.first_seen_at DESC LIMIT ${safeHistoryLimit(limit)}
  `;
}

export async function createUserBitcoinMainnetWithdrawal({userId,destinationAddress,amountBtc,idempotencyKey}) {
  if (!userId) throw Object.assign(new Error("authentication required"),{status:401});
  if (typeof destinationAddress !== "string" || !destinationAddress.trim())
    throw Object.assign(new Error("valid Bitcoin Mainnet destination is required"),{status:400});
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey))
    throw Object.assign(new Error("a valid Idempotency-Key header is required"),{status:400});
  if (typeof amountBtc !== "string" || !/^(?:0|[1-9][0-9]*)(?:[.][0-9]{1,8})?$/.test(amountBtc))
    throw Object.assign(new Error("amount must be a positive BTC decimal with at most 8 places"),{status:400});
  const [whole,fraction=""] = amountBtc.split(".");
  const amountSats = BigInt(whole)*100000000n+BigInt((fraction+"00000000").slice(0,8));
  if (amountSats <= 0n || amountSats > 2100000000000000n)
    throw Object.assign(new Error("amount is outside the Bitcoin Mainnet monetary range"),{status:400});
  const feeText = Bun.env.BITCOIN_MAINNET_WITHDRAWAL_FEE_SATS || "";
  if (!/^(?:0|[1-9][0-9]*)$/.test(feeText))
    throw Object.assign(new Error("Bitcoin Mainnet withdrawal fee policy is not configured; request not created"),{status:503});
  const feeSats = BigInt(feeText);
  const client = db();
  return client.begin(async tx => {
    const policy = await tx`
      SELECT a.withdrawal_enabled AS asset_enabled,
             n.withdrawal_enabled AS network_enabled,
             n.family, n.chain_id, a.decimals
      FROM exchange_assets a
      JOIN exchange_networks n ON n.native_asset_id=a.id
      WHERE a.id='btc-native' AND n.id='bitcoin-mainnet'
      FOR SHARE OF a,n
    `;
    if (!policy[0] || policy[0].asset_enabled !== true || policy[0].network_enabled !== true ||
        policy[0].family !== "bitcoin" || policy[0].chain_id !== "mainnet" || Number(policy[0].decimals) !== 8)
      throw Object.assign(new Error("Bitcoin Mainnet withdrawals are not enabled by verified asset/network policy"),{status:409});
    const inserted = await tx`
      INSERT INTO multichain_withdrawal_requests
        (user_id,asset_id,network_id,destination_address,amount_base_units,fee_base_units,status,idempotency_key)
      VALUES
        (${userId},'btc-native','bitcoin-mainnet',${destinationAddress},${amountSats.toString()},${feeSats.toString()},'requested',${idempotencyKey})
      ON CONFLICT (user_id,idempotency_key) DO NOTHING
      RETURNING id::text,status,destination_address,amount_base_units::text AS amount_satoshis,
        fee_base_units::text AS fee_satoshis,created_at
    `;
    if (inserted[0]) return {...inserted[0],network:"bitcoin-mainnet",asset:"BTC",broadcast:false};
    const existing = await tx`
      SELECT id::text,status,destination_address,amount_base_units::text AS amount_satoshis,
        fee_base_units::text AS fee_satoshis,created_at
      FROM multichain_withdrawal_requests
      WHERE user_id=${userId} AND idempotency_key=${idempotencyKey}
      FOR UPDATE
    `;
    if (!existing[0] || existing[0].destination_address !== destinationAddress ||
        existing[0].amount_satoshis !== amountSats.toString() || existing[0].fee_satoshis !== feeSats.toString())
      throw Object.assign(new Error("Idempotency-Key was already used for a different withdrawal request"),{status:409});
    return {...existing[0],network:"bitcoin-mainnet",asset:"BTC",broadcast:false,replayed:true};
  });
}

export async function createUserNativeNetworkWithdrawal({userId,destinationAddress,amountBtc,idempotencyKey}) {
  if (!userId) throw Object.assign(new Error("authentication required"),{status:401});
  if (typeof destinationAddress!=="string" ||
      !/^btc[0-9a-f]{64}$/.test(destinationAddress.trim()))
    throw Object.assign(new Error("valid V31 native BTC destination address is required"),{status:400});
  if (typeof idempotencyKey!=="string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey))
    throw Object.assign(new Error("a valid Idempotency-Key header is required"),{status:400});
  if (typeof amountBtc!=="string" || !/^(?:0|[1-9][0-9]*)(?:[.][0-9]{1,8})?$/.test(amountBtc))
    throw Object.assign(new Error("amount must be a positive BTC decimal with at most 8 places"),{status:400});
  const [whole,fraction=""]=amountBtc.split(".");
  const amountSats=BigInt(whole)*100000000n+BigInt((fraction+"00000000").slice(0,8));
  if(amountSats<=0n || amountSats>2100000000000000n)
    throw Object.assign(new Error("amount is outside the V31 native BTC monetary range"),{status:400});
  const feeText=Bun.env.NATIVE_NETWORK_WITHDRAWAL_FEE_SATS || "";
  if(!/^(?:0|[1-9][0-9]*)$/.test(feeText))
    throw Object.assign(new Error("V31 native withdrawal fee policy is not configured; request not created"),{status:503});
  const feeSats=BigInt(feeText);
  if(amountSats+feeSats>2100000000000000n)
    throw Object.assign(new Error("amount plus fee exceeds the V31 native BTC monetary range"),{status:400});
  const client=db();
  return client.begin(async tx=>{
    const policy=await tx`
      SELECT a.withdrawal_enabled AS asset_enabled,n.withdrawal_enabled AS network_enabled,
             n.family,n.chain_id,a.decimals
        FROM exchange_assets a
        JOIN exchange_networks n ON n.native_asset_id=a.id
       WHERE a.id='btc-native' AND n.id='btc-native'
       FOR SHARE OF a,n
    `;
    if(!policy[0] || policy[0].asset_enabled!==true || policy[0].network_enabled!==true ||
       policy[0].family!=="bitcoin" || Number(policy[0].decimals)!==8)
      throw Object.assign(new Error("V31 native BTC withdrawals are not enabled by verified network and asset policy"),{status:409});
    const inserted=await tx`
      INSERT INTO multichain_withdrawal_requests
        (user_id,asset_id,network_id,destination_address,amount_base_units,fee_base_units,status,idempotency_key)
      VALUES
        (${userId},'btc-native','btc-native',${destinationAddress.trim()},${amountSats.toString()},${feeSats.toString()},'requested',${idempotencyKey})
      ON CONFLICT (user_id,idempotency_key) DO NOTHING
      RETURNING id::text,status,destination_address,amount_base_units::text AS amount_satoshis,
        fee_base_units::text AS fee_satoshis,created_at
    `;
    if(inserted[0]) return {...inserted[0],network:"Bitcoin Mainnet (V31 Native)",asset:"BTC",broadcast:false};
    const existing=await tx`
      SELECT id::text,status,destination_address,amount_base_units::text AS amount_satoshis,
        fee_base_units::text AS fee_satoshis,created_at
        FROM multichain_withdrawal_requests
       WHERE user_id=${userId} AND idempotency_key=${idempotencyKey}
       FOR UPDATE
    `;
    if(!existing[0] || existing[0].destination_address!==destinationAddress.trim() ||
       existing[0].amount_satoshis!==amountSats.toString() || existing[0].fee_satoshis!==feeSats.toString())
      throw Object.assign(new Error("Idempotency-Key was already used for a different native withdrawal"),{status:409});
    return {...existing[0],network:"Bitcoin Mainnet (V31 Native)",asset:"BTC",broadcast:false,replayed:true};
  });
}

export async function listUserWithdrawals(userId, limit = 50) {
  const client = db();
  return client`
    SELECT w.id::text, w.destination_address, w.amount_base_units::text,
      w.fee_base_units::text, w.status, w.txid, w.created_at, w.updated_at,
      a.symbol AS asset, n.display_name AS network
    FROM multichain_withdrawal_requests w
    JOIN exchange_assets a ON a.id=w.asset_id
    JOIN exchange_networks n ON n.id=w.network_id
    WHERE w.user_id=${userId}
    ORDER BY w.created_at DESC LIMIT ${safeHistoryLimit(limit)}
  `;
}

export async function listStakingPrograms() {
  const client = db();
  return client`
    SELECT p.id, p.display_name, a.symbol AS asset, n.display_name AS network,
      p.minimum_base_units::text, p.maximum_base_units::text,
      p.lock_seconds, p.reward_rate_bps, p.status
    FROM staking_programs p
    JOIN exchange_assets a ON a.id=p.asset_id
    JOIN exchange_networks n ON n.id=p.network_id
    ORDER BY p.status='active' DESC, p.display_name
  `;
}

export async function listUserStakingPositions(userId, limit = 50) {
  const client = db();
  return client`
    SELECT s.id::text, s.principal_base_units::text, s.status,
      s.opened_at, s.unlock_at, s.closed_at, p.display_name AS program,
      a.symbol AS asset, n.display_name AS network
    FROM staking_positions s
    JOIN staking_programs p ON p.id=s.program_id
    JOIN exchange_assets a ON a.id=p.asset_id
    JOIN exchange_networks n ON n.id=p.network_id
    WHERE s.user_id=${userId}
    ORDER BY s.created_at DESC LIMIT ${safeHistoryLimit(limit)}
  `;
}


// Return only the authenticated user's active deposit destinations.
// Script material and custody metadata are intentionally never exposed.
export async function listUserDepositAddresses(userId, networkId = "bitcoin-mainnet") {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const safeNetwork = typeof networkId === "string" && /^[a-z0-9-]{2,64}$/.test(networkId)
    ? networkId : "bitcoin-mainnet";
  const client = db();
  return client`
    SELECT d.id::text AS id, d.address, d.memo_tag AS "memoTag",
      a.symbol AS asset, n.id AS "networkId", n.display_name AS network,
      d.created_at AS "createdAt", n.deposit_enabled AS "depositEnabled",
      d.derivation_index AS "derivationIndex"
    FROM user_deposit_addresses d
    JOIN exchange_assets a ON a.id=d.asset_id
    JOIN exchange_networks n ON n.id=d.network_id
    WHERE d.user_id=${userId} AND d.network_id=${safeNetwork}
      AND d.status='active'
    ORDER BY d.created_at DESC
    LIMIT 50
  `;
}


/**
 * Allocate one unique Bitcoin Mainnet receive address per customer from an
 * account-level BIP84 xpub. This service never handles private keys.
 * Deposit acceptance remains controlled independently by exchange_networks.
 */
export async function createUserBitcoinMainnetDepositAddress(userId) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const accountXpub = Bun.env.BTC_MAINNET_DEPOSIT_XPUB || "";
  if (!accountXpub) {
    throw Object.assign(new Error("Bitcoin Mainnet deposit address derivation is not configured; no address was created"), { status: 503 });
  }

  const client = db();
  return client.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"btc-mainnet-deposit:" + userId}))`;
    const existing = await tx`
      SELECT d.id::text AS id, d.address, d.derivation_index::text AS "derivationIndex",
        n.deposit_enabled AS "depositEnabled", n.confirmations_required AS "requiredConfirmations",
        d.created_at AS "createdAt"
      FROM user_deposit_addresses d
      JOIN exchange_networks n ON n.id=d.network_id
      WHERE d.user_id=${userId} AND d.asset_id='btc-native'
        AND d.network_id='bitcoin-mainnet' AND d.status='active'
        AND d.script_pub_key IS NOT NULL
      LIMIT 1
      FOR UPDATE OF d
    `;
    if (existing[0]) return { ...existing[0], created: false };

    const config = await tx`
      SELECT a.id AS asset_id, a.decimals, n.confirmations_required, n.deposit_enabled
      FROM exchange_assets a
      JOIN exchange_networks n ON n.native_asset_id=a.id
      WHERE a.id='btc-native' AND n.id='bitcoin-mainnet'
        AND n.family='bitcoin' AND n.chain_id='mainnet' AND a.decimals=8
      LIMIT 1
    `;
    if (!config[0]) {
      throw Object.assign(new Error("Bitcoin Mainnet asset/network configuration is missing or invalid"), { status: 503 });
    }

    await tx`
      UPDATE user_deposit_addresses SET status='quarantined'
      WHERE user_id=${userId} AND asset_id='btc-native'
        AND network_id='bitcoin-mainnet' AND status='active'
        AND script_pub_key IS NULL
    `;

    const counter = await tx`
      INSERT INTO bitcoin_deposit_derivation_counters (network_id, next_index)
      VALUES ('bitcoin-mainnet', 1)
      ON CONFLICT (network_id) DO UPDATE
        SET next_index=bitcoin_deposit_derivation_counters.next_index+1
      RETURNING (next_index-1)::text AS allocated_index
    `;
    const derivationIndex = Number(counter[0].allocated_index);
    if (!Number.isSafeInteger(derivationIndex) || derivationIndex < 0 || derivationIndex > 0x7fffffff) {
      throw Object.assign(new Error("Bitcoin deposit address derivation index is exhausted"), { status: 503 });
    }
    const derived = deriveBitcoinMainnetDepositAddress(accountXpub, derivationIndex);
    const inserted = await tx`
      INSERT INTO user_deposit_addresses
        (user_id, asset_id, network_id, address, script_pub_key, derivation_index, status)
      VALUES
        (${userId}, 'btc-native', 'bitcoin-mainnet', ${derived.address},
         ${derived.scriptPubKey}, ${derivationIndex}, 'active')
      RETURNING id::text AS id, address, derivation_index::text AS "derivationIndex",
        created_at AS "createdAt"
    `;
    return {
      ...inserted[0],
      depositEnabled: config[0].deposit_enabled,
      requiredConfirmations: config[0].confirmations_required,
      created: true
    };
  });
}

// Public recent executions for the market tape. Fee columns are returned as
// persisted; this endpoint never estimates or fabricates fee amounts.
export async function listExchangeTrades(marketId, limit = 50) {
  if (marketId && (typeof marketId !== "string" || marketId.length > 80))
    throw Object.assign(new Error("invalid market"), { status: 400 });
  const safeLimit = safeHistoryLimit(limit);
  const client = db();
  return client`
    SELECT t.id::text AS "tradeId", t.market_id AS "marketId",
      b.symbol AS "baseSymbol", q.symbol AS "quoteSymbol",
      t.price::text, t.quantity::text,
      t.buyer_fee::text AS "buyerFee", t.seller_fee::text AS "sellerFee",
      t.created_at AS "createdAt"
    FROM exchange_trades t
    JOIN exchange_markets m ON m.id=t.market_id
    JOIN exchange_assets b ON b.id=m.base_asset_id
    JOIN exchange_assets q ON q.id=m.quote_asset_id
    WHERE (${marketId}::text IS NULL OR t.market_id=${marketId})
    ORDER BY t.created_at DESC, t.id DESC
    LIMIT ${safeLimit}
  `;
}

// Authenticated execution history for a customer, with the fee actually
// recorded for their side of each trade.
export async function listUserExchangeTrades(userId, limit = 50) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const safeLimit = safeHistoryLimit(limit);
  const client = db();
  return client`
    SELECT t.id::text AS "tradeId", t.market_id AS "marketId",
      b.symbol AS "baseSymbol", q.symbol AS "quoteSymbol",
      t.price::text, t.quantity::text,
      CASE WHEN maker.user_id=${userId} THEN maker.side ELSE taker.side END AS side,
      CASE WHEN maker.user_id=${userId} AND maker.side='buy' THEN t.buyer_fee
           WHEN maker.user_id=${userId} AND maker.side='sell' THEN t.seller_fee
           WHEN taker.side='buy' THEN t.buyer_fee ELSE t.seller_fee END::text AS fee,
      CASE WHEN maker.user_id=${userId} THEN maker.id::text ELSE taker.id::text END AS "orderId",
      t.created_at AS "createdAt"
    FROM exchange_trades t
    JOIN exchange_orders maker ON maker.id=t.maker_order_id
    JOIN exchange_orders taker ON taker.id=t.taker_order_id
    JOIN exchange_markets m ON m.id=t.market_id
    JOIN exchange_assets b ON b.id=m.base_asset_id
    JOIN exchange_assets q ON q.id=m.quote_asset_id
    WHERE maker.user_id=${userId} OR taker.user_id=${userId}
    ORDER BY t.created_at DESC, t.id DESC
    LIMIT ${safeLimit}
  `;
}



export async function listUserBnbWalletObservations(userId, limit = 50) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const client = db();
  return client`
    SELECT o.id::text, o.asset_symbol AS asset, a.decimals, o.tx_hash, o.event_index::text,
       o.block_number::text, o.block_hash, o.from_address, o.to_address,
      o.amount_base_units::text, o.confirmations, o.status, o.first_seen_at, o.updated_at
    FROM bnb_wallet_observations o
    JOIN bnb_mainnet_assets a ON a.symbol=o.asset_symbol AND a.chain_id=56
    WHERE o.user_id=${userId}
    ORDER BY o.block_number DESC, o.event_index DESC
    LIMIT ${safeHistoryLimit(limit)}
  `;
}
