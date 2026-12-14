import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { placeLimitOrder, cancelLimitOrder } from "./exchange-service.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const enabled = Boolean(DATABASE_URL);
// The CI-only PostgreSQL fixture explicitly opts into order entry. Production
// remains fail-closed unless its operator separately enables the release gate.
if (enabled) Bun.env.EXCHANGE_TRADING_ENABLED = "true";
const sql = enabled ? postgres(DATABASE_URL,{max:2}) : null;
const BASE = "ci-btc";
const QUOTE = "ci-usd";
const MARKET = "CI-BTC-USD";

async function account(userId, assetId, type) {
  await sql`INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
    VALUES (${userId},${assetId},${type})
    ON CONFLICT(owner_user_id,asset_id,account_type) WHERE owner_user_id IS NOT NULL DO NOTHING`;
  const rows=await sql`SELECT id FROM ledger_accounts WHERE owner_user_id=${userId}
    AND asset_id=${assetId} AND account_type=${type}`;
  return rows[0].id;
}
async function balance(userId, assetId, type) {
  const a=await account(userId,assetId,type);
  const rows=await sql`SELECT COALESCE(SUM(amount_base_units),0)::text AS n
    FROM ledger_postings WHERE account_id=${a} AND asset_key=${assetId}`;
  return BigInt(rows[0].n);
}
async function fund(userId, assetId, amount) {
  const available=await account(userId,assetId,"user_available");
  await sql`INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
    VALUES (NULL,${assetId},'custody')
    ON CONFLICT(asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING`;
  const rows=await sql`SELECT id FROM ledger_accounts WHERE owner_user_id IS NULL
    AND asset_id=${assetId} AND account_type='custody'`;
  const journalId=crypto.randomUUID();
  await sql.begin(async tx=>{
    await tx`INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES (${journalId},'ci_funding',${crypto.randomUUID()},'pending')`;
    await tx`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES (${crypto.randomUUID()},${journalId},${available},${assetId},${amount})`;
    await tx`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES (${crypto.randomUUID()},${journalId},${rows[0].id},${assetId},${(-BigInt(amount)).toString()})`;
    await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
  });
}

describe("PostgreSQL exchange execution", () => {
  test("reserves funds, settles maker-price trades, and releases cancelled remainder", async () => {
    if (!enabled) return;
    await sql`INSERT INTO exchange_assets(id,name,symbol,network,decimals,trading_enabled)
      VALUES (${BASE},'CI Bitcoin','CIBTC','ci',8,TRUE),(${QUOTE},'CI Dollar','CIUSD','ci',2,TRUE)
      ON CONFLICT(id) DO UPDATE SET decimals=EXCLUDED.decimals,trading_enabled=TRUE`;
    await sql`INSERT INTO exchange_markets(id,base_asset_id,quote_asset_id,price_tick,quantity_step,min_quantity,status)
      VALUES (${MARKET},${BASE},${QUOTE},'0.01','0.00000001','0.00000001','active')
      ON CONFLICT(id) DO UPDATE SET status='active'`;
    const seller=crypto.randomUUID(), buyer=crypto.randomUUID();
    await sql`INSERT INTO app_users(id,email,password_hash) VALUES
      (${seller},${seller+'@ci.invalid'},'test-hash'),(${buyer},${buyer+'@ci.invalid'},'test-hash')`;
    await fund(seller,BASE,"200000000");
    await fund(buyer,QUOTE,"1200");

    const sell=await placeLimitOrder({userId:seller,marketId:MARKET,side:"sell",price:"10",quantity:"2",idempotencyKey:"ci-sell-"+seller});
    expect(sell.status).toBe("open");
    expect(await balance(seller,BASE,"user_available")).toBe(0n);

    const buyArgs={userId:buyer,marketId:MARKET,side:"buy",price:"12",quantity:"1",idempotencyKey:"ci-buy-"+buyer};
    const buy=await placeLimitOrder(buyArgs);
    expect(buy.status).toBe("filled");
    expect(buy.trades).toBe(1);
    const replay=await placeLimitOrder(buyArgs);
    expect(replay).toEqual(buy);
    await expect(placeLimitOrder({...buyArgs,quantity:"0.5"})).rejects.toMatchObject({status:409});
    const feeRows=await sql`SELECT buyer_fee::text,seller_fee::text FROM exchange_trades WHERE taker_order_id=${buy.orderId}`;
    expect(feeRows).toHaveLength(1);
    // No fee schedule has been approved: ensure the engine records zero fees
    // rather than silently inventing a charge.
    expect(feeRows[0]).toEqual({buyer_fee:"0.000000000000000000",seller_fee:"0.000000000000000000"});
    const unbalanced=await sql`
      SELECT count(*)::int AS n FROM ledger_journals j
      WHERE j.reference_type IN ('exchange_order_reserve','exchange_trade','exchange_order_cancel')
        AND EXISTS (
          SELECT 1 FROM ledger_postings p WHERE p.journal_id=j.id
          GROUP BY p.asset_key HAVING SUM(p.amount_base_units)<>0
        )`;
    expect(unbalanced[0].n).toBe(0);
    expect(await balance(buyer,BASE,"user_available")).toBe(100000000n);
    expect(await balance(buyer,QUOTE,"user_available")).toBe(200n);
    expect(await balance(seller,QUOTE,"user_available")).toBe(1000n);
    expect(await balance(seller,BASE,"user_locked")).toBe(100000000n);

    const cancelled=await cancelLimitOrder({userId:seller,orderId:sell.orderId});
    expect(cancelled.status).toBe("cancelled");
    expect(await balance(seller,BASE,"user_locked")).toBe(0n);
    expect(await balance(seller,BASE,"user_available")).toBe(100000000n);
    const again=await cancelLimitOrder({userId:seller,orderId:sell.orderId});
    expect(again.status).toBe("cancelled");
    await expect(placeLimitOrder({
      userId:buyer,marketId:MARKET,side:"buy",price:"10",quantity:"1",
      idempotencyKey:"ci-insufficient-"+buyer
    })).rejects.toMatchObject({status:409});
    expect(await balance(buyer,QUOTE,"user_available")).toBe(200n);

    // Concurrent orders must not reserve the same available balance twice.
    const concurrentBuyer=crypto.randomUUID();
    await sql`INSERT INTO app_users(id,email,password_hash)
      VALUES (${concurrentBuyer},${concurrentBuyer+'@ci.invalid'},'test-hash')`;
    await fund(concurrentBuyer,QUOTE,"1000");
    const concurrentOrders=await Promise.allSettled([
      placeLimitOrder({userId:concurrentBuyer,marketId:MARKET,side:"buy",price:"10",quantity:"0.75",idempotencyKey:"ci-race-a-"+concurrentBuyer}),
      placeLimitOrder({userId:concurrentBuyer,marketId:MARKET,side:"buy",price:"10",quantity:"0.75",idempotencyKey:"ci-race-b-"+concurrentBuyer})
    ]);
    const accepted=concurrentOrders.filter(r=>r.status==="fulfilled");
    const rejected=concurrentOrders.filter(r=>r.status==="rejected");
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({status:409});
    expect(await balance(concurrentBuyer,QUOTE,"user_available")).toBe(250n);
    expect(await balance(concurrentBuyer,QUOTE,"user_locked")).toBe(750n);
    await cancelLimitOrder({userId:concurrentBuyer,orderId:accepted[0].value.orderId});
    expect(await balance(concurrentBuyer,QUOTE,"user_available")).toBe(1000n);
    expect(await balance(concurrentBuyer,QUOTE,"user_locked")).toBe(0n);
  });
});
