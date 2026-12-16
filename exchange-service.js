import postgres from "postgres";
import { matchLimitOrder } from "./exchange-engine.js";
import { deriveBitcoinMainnetDepositAddress } from "./bitcoin-deposit-address.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const SCALE = 10n ** 18n;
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
      q.withdrawal_enabled AS quote_withdrawal_enabled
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
  return client`
    SELECT a.id AS "assetId", a.symbol, a.name,
      COALESCE(SUM(p.amount_base_units),0)::text AS "balanceBaseUnits",
      COALESCE(SUM(p.amount_base_units) FILTER (WHERE la.account_type='user_available'),0)::text AS "availableBaseUnits",
      COALESCE(SUM(p.amount_base_units) FILTER (WHERE la.account_type='user_locked'),0)::text AS "lockedBaseUnits",
      a.decimals
    FROM ledger_accounts la
    JOIN exchange_assets a ON a.id=la.asset_id
    LEFT JOIN ledger_postings p ON p.account_id=la.id
    WHERE la.owner_user_id=${userId}
      AND la.account_type IN ('user_available','user_locked')
    GROUP BY a.id,a.symbol,a.name,a.decimals
    ORDER BY a.symbol,a.id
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
    activeMarkets: row.active_markets, tradingAssets: row.trading_assets,
    depositNetworks: row.deposit_networks, withdrawalNetworks: row.withdrawal_networks,
    bridgeNetworks: row.bridge_networks, activeStakingPrograms: row.active_staking_programs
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

export function bitcoinAmountToSatoshis(value) {
  const amountText = String(value ?? "");
  if (!/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(amountText)) {
    throw Object.assign(new Error("amount must be a positive BTC value with at most 8 decimals"), { status: 400 });
  }
  const [whole, fraction = ""] = amountText.split(".");
  const amountSats = BigInt(whole) * 100000000n + BigInt((fraction + "00000000").slice(0, 8));
  if (amountSats <= 0n || amountSats > 2100000000000000n) {
    throw Object.assign(new Error("withdrawal amount is outside the supported range"), { status: 400 });
  }
  return amountSats;
}

export async function createBitcoinMainnetWithdrawalRequest({
  userId, destinationAddress, destinationScriptPubKey, amountBtc, idempotencyKey
}) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  if (typeof destinationAddress !== "string" || typeof destinationScriptPubKey !== "string" ||
      !/^(?:[0-9a-f]{2})+$/i.test(destinationScriptPubKey)) {
    throw Object.assign(new Error("invalid Bitcoin Mainnet destination"), { status: 400 });
  }
  if (typeof idempotencyKey !== "string" || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    throw Object.assign(new Error("Idempotency-Key header required"), { status: 400 });
  }
  const amountSats = bitcoinAmountToSatoshis(amountBtc);
  const canonical = [destinationAddress, destinationScriptPubKey.toLowerCase(), amountSats.toString()].join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const requestHash = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
  const client = db();
  return client.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${userId + ":btc-mainnet-withdrawal:" + idempotencyKey}))`;
    const prior = await tx`SELECT id::text, request_hash, status, amount_satoshis::text,
      destination_address FROM bitcoin_mainnet_withdrawals
      WHERE user_id=${userId} AND idempotency_key=${idempotencyKey} FOR UPDATE`;
    if (prior[0]) {
      if (prior[0].request_hash !== requestHash) {
        throw Object.assign(new Error("idempotency key reused with different withdrawal details"), { status: 409 });
      }
      return { withdrawalId: prior[0].id, status: prior[0].status,
        amountSatoshis: prior[0].amount_satoshis, destinationAddress: prior[0].destination_address,
        created: false, fundsReserved: false, broadcast: false };
    }
    const inserted = await tx`INSERT INTO bitcoin_mainnet_withdrawals
      (user_id, source_asset_id, destination_asset_id, destination_address,
       destination_script_pub_key, amount_satoshis, idempotency_key, request_hash, status)
      VALUES (${userId}, 'btc-native', 'bitcoin-mainnet', ${destinationAddress},
       ${destinationScriptPubKey.toLowerCase()}, ${amountSats.toString()},
       ${idempotencyKey}, ${requestHash}, 'requested')
      RETURNING id::text, status, amount_satoshis::text`;
    await tx`INSERT INTO bitcoin_mainnet_withdrawal_events
      (withdrawal_id, event_type, actor, details)
      VALUES (${inserted[0].id}, 'requested', 'user',
       ${tx.json({ destinationAddress, amountSatoshis: amountSats.toString(), destinationNetwork: "bitcoin-mainnet" })})`;
    return { withdrawalId: inserted[0].id, status: inserted[0].status,
      amountSatoshis: inserted[0].amount_satoshis, destinationAddress,
      created: true, fundsReserved: false, broadcast: false };
  });
}

export function validateNativeWithdrawalRequest({ destinationAddress, amountBaseUnits, idempotencyKey }) {
  if (typeof destinationAddress !== "string" || !/^btc[0-9a-f]{64}$/.test(destinationAddress)) {
    throw Object.assign(new Error("a valid native BTC destination address is required"), { status: 400 });
  }
  if (typeof amountBaseUnits !== "string" || !/^[1-9][0-9]{0,77}$/.test(amountBaseUnits)) {
    throw Object.assign(new Error("amountBaseUnits must be a positive integer string"), { status: 400 });
  }
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
    throw Object.assign(new Error("a valid Idempotency-Key header is required"), { status: 400 });
  }
  return { destinationAddress, amount: BigInt(amountBaseUnits), idempotencyKey };
}

export async function createUserNativeWithdrawalRequest({ userId, destinationAddress, amountBaseUnits, idempotencyKey }) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const request = validateNativeWithdrawalRequest({ destinationAddress, amountBaseUnits, idempotencyKey });
  const configuredFee = Bun.env.BTC_NATIVE_WITHDRAWAL_FEE_BASE_UNITS || "";
  if (!/^[1-9][0-9]{0,77}$/.test(configuredFee)) {
    throw Object.assign(new Error("native BTC withdrawal fee policy is not configured"), { status: 503 });
  }
  const fee = BigInt(configuredFee);
  const total = request.amount + fee;
  if (total > 21000000n * 100000000n) {
    throw Object.assign(new Error("withdrawal amount exceeds native BTC supply bounds"), { status: 400 });
  }

  const client = db();
  return client.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${userId + ":" + request.idempotencyKey}))`;
    const prior = await tx`
      SELECT id::text AS id, destination_address AS "destinationAddress",
        amount_base_units::text AS "amountBaseUnits", fee_base_units::text AS "feeBaseUnits",
        status, txid, created_at AS "createdAt"
      FROM multichain_withdrawal_requests
      WHERE user_id=${userId} AND idempotency_key=${request.idempotencyKey}
      LIMIT 1 FOR UPDATE
    `;
    if (prior[0]) {
      if (prior[0].destinationAddress !== request.destinationAddress ||
          prior[0].amountBaseUnits !== request.amount.toString() ||
          prior[0].feeBaseUnits !== fee.toString()) {
        throw Object.assign(new Error("Idempotency-Key was already used for a different withdrawal"), { status: 409 });
      }
      return { request: prior[0], created: false, broadcasted: false };
    }

    const readiness = await tx`
      SELECT n.id
      FROM exchange_networks n
      JOIN exchange_assets a ON a.id=n.native_asset_id
      JOIN native_network_reserve_addresses r
        ON r.network_id=n.id AND r.address_role='bridge_reserve'
      JOIN LATERAL (
        SELECT status,node_network_status,finished_at
        FROM native_network_reserve_sync_runs
        WHERE network_id=n.id ORDER BY started_at DESC LIMIT 1
      ) s ON TRUE
      WHERE n.id='btc-native' AND n.family='bitcoin'
        AND n.chain_id='btc-mainnet-v10' AND n.native_asset_id='btc-native'
        AND a.decimals=8 AND n.withdrawal_enabled=TRUE
        AND r.verification_status='verified'
        AND r.last_verified_at > now()-interval '2 minutes'
        AND s.status='succeeded' AND s.node_network_status='mainnet_active'
        AND s.finished_at > now()-interval '2 minutes'
      LIMIT 1
    `;
    if (!readiness.length) {
      throw Object.assign(new Error("native BTC withdrawals are disabled until the launched mainnet and reserve are freshly verified"), { status: 409 });
    }

    const available = await account(tx,userId,"btc-native","user_available");
    const locked = await account(tx,userId,"btc-native","user_locked");
    const balance = await availableBalance(tx,available,"btc-native");
    if (balance < total) {
      throw Object.assign(new Error("insufficient available BTC balance including the network fee"), { status: 409 });
    }

    const [inserted] = await tx`
      INSERT INTO multichain_withdrawal_requests
        (user_id,asset_id,network_id,destination_address,amount_base_units,
         fee_base_units,status,idempotency_key)
      VALUES (${userId},'btc-native','btc-native',${request.destinationAddress},
        ${request.amount.toString()},${fee.toString()},'requested',${request.idempotencyKey})
      RETURNING id, id::text AS "requestId", destination_address AS "destinationAddress",
        amount_base_units::text AS "amountBaseUnits", fee_base_units::text AS "feeBaseUnits",
        status, created_at AS "createdAt"
    `;
    const journalId = await journal(tx,"multichain_withdrawal",inserted.id,[
      { accountId: available, assetKey: "btc-native", amount: -total },
      { accountId: locked, assetKey: "btc-native", amount: total }
    ]);
    await tx`UPDATE multichain_withdrawal_requests SET ledger_journal_id=${journalId},updated_at=now() WHERE id=${inserted.id}`;
    return { request: inserted, created: true, broadcasted: false };
  });
}


async function releaseNativeWithdrawalFunds(tx, row, referenceType, note) {
  const available = await account(tx,row.user_id,"btc-native","user_available");
  const locked = await account(tx,row.user_id,"btc-native","user_locked");
  const total = BigInt(row.amount_base_units) + BigInt(row.fee_base_units);
  const journalId = await journal(tx,referenceType,row.id,[
    {accountId:locked,assetKey:"btc-native",amount:-total},
    {accountId:available,assetKey:"btc-native",amount:total}
  ]);
  await tx`UPDATE multichain_withdrawal_requests
    SET status='rejected',ledger_journal_id=${journalId},review_note=${note},updated_at=now()
    WHERE id=${row.id}`;
  await tx`INSERT INTO custody_audit_events
    (subject_type,subject_id,action,outcome,details)
    VALUES ('withdrawal',${row.id}::text,${referenceType},'rejected',${tx.json({note})})`;
}

export async function reviewNativeWithdrawalRequest({ requestId, decision, note = "" }) {
  if (typeof requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(requestId))
    throw Object.assign(new Error("invalid withdrawal request id"),{status:400});
  if (!["approve","reject"].includes(decision))
    throw Object.assign(new Error("decision must be approve or reject"),{status:400});
  const safeNote = typeof note === "string" ? note.trim().slice(0,500) : "";
  const client = db();
  return client.begin(async tx => {
    const rows = await tx`SELECT id,user_id,amount_base_units::text,fee_base_units::text,status
      FROM multichain_withdrawal_requests
      WHERE id=${requestId} AND network_id='btc-native' AND asset_id='btc-native'
      FOR UPDATE`;
    const row = rows[0];
    if (!row) throw Object.assign(new Error("native BTC withdrawal request not found"),{status:404});
    if (row.status !== "requested")
      throw Object.assign(new Error("only a new requested withdrawal can be reviewed"),{status:409});
    if (decision === "reject") {
      await releaseNativeWithdrawalFunds(tx,row,"native_withdrawal_rejected",safeNote || "rejected by custody reviewer");
      return {requestId,status:"rejected",fundsReleased:true};
    }
    await tx`UPDATE multichain_withdrawal_requests
      SET status='approved',review_note=${safeNote},updated_at=now()
      WHERE id=${requestId}`;
    await tx`INSERT INTO custody_audit_events
      (subject_type,subject_id,action,outcome,details)
      VALUES ('withdrawal',${requestId},'native_withdrawal_approved','accepted',${tx.json({note:safeNote})})`;
    return {requestId,status:"approved",fundsReleased:false};
  });
}

export async function failNativeWithdrawalBeforeBroadcast({ requestId, errorCode, leaseToken }) {
  const safeCode = String(errorCode || "node_rejected_transaction").slice(0,120);
  const client = db();
  return client.begin(async tx => {
    const rows = await tx`SELECT id,user_id,amount_base_units::text,fee_base_units::text,status
      FROM multichain_withdrawal_requests
      WHERE id=${requestId} AND network_id='btc-native'
        AND worker_lease_token=${leaseToken}
      FOR UPDATE`;
    const row = rows[0];
    if (!row || row.status !== "broadcasting") return false;
    await releaseNativeWithdrawalFunds(tx,row,"native_withdrawal_failed_before_broadcast",safeCode);
    await tx`UPDATE multichain_withdrawal_requests
      SET status='failed',txid=NULL,signed_transaction=NULL,worker_lease_until=NULL,worker_lease_token=NULL,
          worker_last_error=${safeCode},updated_at=now()
      WHERE id=${requestId}`;
    return true;
  });
}

export async function listUserWithdrawals(userId, limit = 50) {
  if (!userId) throw Object.assign(new Error("authentication required"), { status: 401 });
  const client = db();
  return client`
    SELECT id, destination_address, amount_base_units, fee_base_units, status, txid,
      created_at, updated_at, asset, network
    FROM (
      SELECT w.id::text AS id, w.destination_address, w.amount_base_units::text AS amount_base_units,
        w.fee_base_units::text AS fee_base_units, w.status, w.txid,
        w.created_at, w.updated_at, a.symbol AS asset, n.display_name AS network
      FROM multichain_withdrawal_requests w
      JOIN exchange_assets a ON a.id=w.asset_id
      JOIN exchange_networks n ON n.id=w.network_id
      WHERE w.user_id=${userId}
      UNION ALL
      SELECT w.id::text, w.destination_address, w.amount_satoshis::text,
        w.network_fee_satoshis::text, w.status, w.payout_txid,
        w.created_at, w.updated_at, 'BTC'::text, 'Bitcoin Mainnet'::text
      FROM bitcoin_mainnet_withdrawals w
      WHERE w.user_id=${userId}
    ) withdrawals
    ORDER BY created_at DESC LIMIT ${safeHistoryLimit(limit)}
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
      WHERE d.user_id=${userId} AND d.asset_id='bitcoin-mainnet'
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
      WHERE a.id='bitcoin-mainnet' AND n.id='bitcoin-mainnet'
        AND n.family='bitcoin' AND n.chain_id='mainnet' AND a.decimals=8
      LIMIT 1
    `;
    if (!config[0]) {
      throw Object.assign(new Error("Bitcoin Mainnet asset/network configuration is missing or invalid"), { status: 503 });
    }

    await tx`
      UPDATE user_deposit_addresses SET status='quarantined'
      WHERE user_id=${userId} AND asset_id='bitcoin-mainnet'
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
        (${userId}, 'bitcoin-mainnet', 'bitcoin-mainnet', ${derived.address},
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

