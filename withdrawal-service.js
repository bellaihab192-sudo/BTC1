import postgres from "postgres";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
let sql;
function db() {
  if (!DATABASE_URL) throw Object.assign(new Error("DATABASE_URL is not configured"), { status: 503 });
  if (!sql) sql = postgres(DATABASE_URL, { max: 5, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTEGER = /^(?:0|[1-9][0-9]{0,77})$/;
function fail(message, status=400) { throw Object.assign(new Error(message), { status }); }
export function validateWithdrawalDestination(family, networkId, address) {
  if (typeof address !== "string" || address !== address.trim() || address.length < 20 || address.length > 128) fail("invalid destination address");
  if (family === "bitcoin") {
    if (networkId === "bitcoin-mainnet") {
      try {
        return inspectBitcoinMainnetAddress(address);
      } catch {
        fail("destination is not a valid Bitcoin Mainnet address");
      }
    }
    fail("destination is not a valid Bitcoin Mainnet address");
  }
  if (family === "evm") {
    if (/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
    fail("destination is not a valid EVM address");
  }
  if (family === "other" && networkId === "btc-native" && /^btc[0-9a-f]{64}$/i.test(address)) return;
  fail("withdrawals are not supported for this network family");
}
async function account(tx, userId, assetId, type) {
  await tx`INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
    VALUES (${userId},${assetId},${type})
    ON CONFLICT (owner_user_id,asset_id,account_type)
      WHERE owner_user_id IS NOT NULL DO NOTHING`;
  const rows = await tx`SELECT id FROM ledger_accounts
    WHERE owner_user_id=${userId} AND asset_id=${assetId} AND account_type=${type} FOR UPDATE`;
  if (!rows[0]) fail("ledger account unavailable",503);
  return rows[0].id;
}
export async function createWithdrawalRequest({userId,networkId,assetId,destinationAddress,destinationTag="",amountBaseUnits,feeBaseUnits="0",idempotencyKey}) {
  if (!UUID.test(String(userId))) fail("authentication required",401);
  if (![networkId,assetId].every(v=>typeof v==="string" && v.length>0 && v.length<=128)) fail("network and asset are required");
  if (typeof amountBaseUnits!=="string" || !INTEGER.test(amountBaseUnits) || BigInt(amountBaseUnits)===0n) fail("amountBaseUnits must be a positive integer string");
  if (typeof feeBaseUnits!=="string" || !INTEGER.test(feeBaseUnits)) fail("feeBaseUnits must be a non-negative integer string");
  if (typeof idempotencyKey!=="string" || idempotencyKey.length<8 || idempotencyKey.length>128) fail("Idempotency-Key header required");
  if (typeof destinationTag!=="string" || destinationTag.length>128) fail("invalid destination tag");
  const total=BigInt(amountBaseUnits)+BigInt(feeBaseUnits);
  const client=db();
  return client.begin(async tx=>{
    await tx`SELECT pg_advisory_xact_lock(hashtext(${userId+":"+idempotencyKey}))`;
    const prior=await tx`SELECT id::text,status,txid,network_id,asset_id,destination_address,destination_tag,
      amount_base_units::text,fee_base_units::text
      FROM multichain_withdrawal_requests WHERE user_id=${userId} AND idempotency_key=${idempotencyKey} FOR UPDATE`;
    if(prior[0]) {
      const p=prior[0];
      const same=p.network_id===networkId && p.asset_id===assetId && p.destination_address===destinationAddress &&
        (p.destination_tag||"")===destinationTag && p.amount_base_units===amountBaseUnits && p.fee_base_units===feeBaseUnits;
      if(!same) fail("idempotency key reused with a different withdrawal",409);
      return {withdrawalId:p.id,status:p.status,txid:p.txid||null,duplicate:true};
    }
    const networks=await tx`SELECT n.id,n.family,n.withdrawal_enabled,a.id AS asset_id,a.withdrawal_enabled AS asset_withdrawal_enabled
      FROM exchange_networks n JOIN exchange_assets a ON a.id=${assetId}
      WHERE n.id=${networkId} FOR UPDATE OF n,a`;
    const network=networks[0];
    if(!network) fail("network or asset not found",404);
    if(!network.withdrawal_enabled || !network.asset_withdrawal_enabled) fail("withdrawals are disabled for this network or asset",503);
    if (network.family === "bitcoin" && (networkId !== "bitcoin-mainnet" || assetId !== "btc-native")) fail("Bitcoin Mainnet withdrawals must debit the btc-native ledger asset",400);
    const destination = validateWithdrawalDestination(network.family,networkId,destinationAddress);
    const destinationScriptPubKey = destination?.scriptPubKey || null;
    const available=await account(tx,userId,assetId,"user_available");
    const locked=await account(tx,userId,assetId,"user_locked");
    const rows=await tx`SELECT COALESCE(SUM(p.amount_base_units),0)::text AS balance
      FROM ledger_postings p
      JOIN ledger_journals j ON j.id=p.journal_id AND j.status='posted'
      WHERE p.account_id=${available} AND p.asset_key=${assetId}`;
    if(BigInt(rows[0].balance)<total) fail("insufficient available balance",409);
    const id=crypto.randomUUID();
    const journalId=crypto.randomUUID();
    await tx`INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES (${journalId},'withdrawal_reserve',${id},'pending')`;
    await tx`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES (${crypto.randomUUID()},${journalId},${available},${assetId},${(-total).toString()}),
             (${crypto.randomUUID()},${journalId},${locked},${assetId},${total.toString()})`;
    await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
    await tx`INSERT INTO multichain_withdrawal_requests(
      id,user_id,asset_id,network_id,destination_address,destination_tag,amount_base_units,fee_base_units,
      status,idempotency_key,ledger_journal_id,destination_script_pub_key
    ) VALUES (${id},${userId},${assetId},${networkId},${destinationAddress},${destinationTag||null},
      ${amountBaseUnits},${feeBaseUnits},'requested',${idempotencyKey},${journalId},${destinationScriptPubKey})`;
    return {withdrawalId:id,status:"requested",txid:null,duplicate:false,amountBaseUnits,feeBaseUnits,
      note:"Funds are reserved. No transaction has been signed or broadcast."};
  });
}

export async function cancelWithdrawalRequest({userId,withdrawalId}) {
  if (!UUID.test(String(userId)) || !UUID.test(String(withdrawalId))) fail("invalid withdrawal request",400);
  const client=db();
  return client.begin(async tx=>{
    const rows=await tx`SELECT id::text,asset_id,status,amount_base_units::text,fee_base_units::text,txid
      FROM multichain_withdrawal_requests WHERE id=${withdrawalId} AND user_id=${userId} FOR UPDATE`;
    const request=rows[0];
    if(!request) fail("withdrawal request not found",404);
    if(request.status==="cancelled") return {withdrawalId,status:"cancelled",duplicate:true};
    if(!["requested","reviewing"].includes(request.status) || request.txid) fail("withdrawal can no longer be cancelled",409);
    const total=BigInt(request.amount_base_units)+BigInt(request.fee_base_units);
    const available=await account(tx,userId,request.asset_id,"user_available");
    const locked=await account(tx,userId,request.asset_id,"user_locked");
    const lockedBalance=await tx`SELECT COALESCE(SUM(p.amount_base_units),0)::text AS balance
      FROM ledger_postings p
      JOIN ledger_journals j ON j.id=p.journal_id AND j.status='posted'
      WHERE p.account_id=${locked} AND p.asset_key=${request.asset_id}`;
    if(BigInt(lockedBalance[0].balance)<total) fail("locked withdrawal balance is inconsistent; manual review required",409);
    const journalId=crypto.randomUUID();
    await tx`INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES (${journalId},'withdrawal_cancel',${withdrawalId},'pending')`;
    await tx`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES (${crypto.randomUUID()},${journalId},${locked},${request.asset_id},${(-total).toString()}),
             (${crypto.randomUUID()},${journalId},${available},${request.asset_id},${total.toString()})`;
    await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
    await tx`UPDATE multichain_withdrawal_requests SET status='cancelled',updated_at=now()
      WHERE id=${withdrawalId}`;
    return {withdrawalId,status:"cancelled",duplicate:false,releasedBaseUnits:total.toString()};
  });
}
