import { beforeAll, afterAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import crypto from "node:crypto";

// These tests run only against the disposable PostgreSQL service in CI.
// Never point this opt-in suite at a production database.
const enabled = Bun.env.BTC_WITHDRAWAL_INTEGRATION_TESTS === "1";
const suite = enabled ? describe : describe.skip;
let sql;
let userId;
// Bitcoin Mainnet is the destination network; BTC Native is the debited ledger asset.
const assetId = "btc-native";
const networkId = "bitcoin-mainnet";
const destination = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
let createWithdrawalRequest;
let cancelWithdrawalRequest;

suite("PostgreSQL withdrawal reservation integration", () => {
  beforeAll(async () => {
    if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is required for opted-in integration tests");
    sql = postgres(Bun.env.DATABASE_URL, { max: 8 });
    const [db] = await sql`SELECT current_database() AS name`;
    if (db.name !== "btc_ci") throw new Error("Refusing withdrawal integration tests outside disposable btc_ci database");
    ({ createWithdrawalRequest, cancelWithdrawalRequest } = await import("./withdrawal-service.js"));

    userId = crypto.randomUUID();
    await sql`INSERT INTO app_users(id,email,password_hash) VALUES (${userId},${userId + "@withdrawal-ci.invalid"},'ci-only')`;
    await sql`INSERT INTO exchange_networks(id,display_name,family,native_asset_id,withdrawal_enabled)
      VALUES (${networkId},'Bitcoin Mainnet CI','bitcoin','bitcoin-mainnet',true)
      ON CONFLICT (id) DO UPDATE SET withdrawal_enabled=true`;
    await sql`UPDATE exchange_assets SET withdrawal_enabled=true WHERE id=${assetId}`;

    const available = crypto.randomUUID();
    const custody = crypto.randomUUID();
    await sql`INSERT INTO ledger_accounts(id,owner_user_id,asset_id,account_type)
      VALUES (${available},${userId},${assetId},'user_available')`;
    await sql`INSERT INTO ledger_accounts(id,owner_user_id,asset_id,account_type)
      VALUES (${custody},NULL,${assetId},'custody')
      ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING`;
    const [custodyRow] = await sql`SELECT id FROM ledger_accounts WHERE owner_user_id IS NULL
      AND asset_id=${assetId} AND account_type='custody'`;
    const journal = crypto.randomUUID();
    await sql`INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES (${journal},'withdrawal_ci_funding',${userId},'pending')`;
    await sql`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES (${crypto.randomUUID()},${journal},${available},${assetId},'1000000000'),
             (${crypto.randomUUID()},${journal},${custodyRow.id},${assetId},'-1000000000')`;
    await sql`UPDATE ledger_journals SET status='posted' WHERE id=${journal}`;
  });

  afterAll(async () => { if (sql) await sql.end(); });

  test("reserves amount plus fee, retries idempotently, and releases exactly once", async () => {
    const input = { userId, networkId, assetId, destinationAddress: destination,
      amountBaseUnits: "100", feeBaseUnits: "10", idempotencyKey: "ci-reserve-0001" };
    const first = await createWithdrawalRequest(input);
    expect(first.status).toBe("requested");
    expect(first.duplicate).toBe(false);
    const retry = await createWithdrawalRequest(input);
    expect(retry.withdrawalId).toBe(first.withdrawalId);
    expect(retry.duplicate).toBe(true);

    const [balances] = await sql`SELECT
      (SELECT SUM(p.amount_base_units) FROM ledger_postings p JOIN ledger_journals j
       ON j.id=p.journal_id AND j.status='posted' JOIN ledger_accounts a ON a.id=p.account_id
       WHERE a.owner_user_id=${userId} AND a.account_type='user_available' AND p.asset_key=${assetId})::text AS available,
      (SELECT SUM(p.amount_base_units) FROM ledger_postings p JOIN ledger_journals j
       ON j.id=p.journal_id AND j.status='posted' JOIN ledger_accounts a ON a.id=p.account_id
       WHERE a.owner_user_id=${userId} AND a.account_type='user_locked' AND p.asset_key=${assetId})::text AS locked`;
    expect(balances.available).toBe("999999890");
    expect(balances.locked).toBe("110");

    await expect(createWithdrawalRequest({ ...input, amountBaseUnits: "101" }))
      .rejects.toMatchObject({ status: 409 });
    const cancelled = await cancelWithdrawalRequest({ userId, withdrawalId: first.withdrawalId });
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.releasedBaseUnits).toBe("110");
    const repeatedCancel = await cancelWithdrawalRequest({ userId, withdrawalId: first.withdrawalId });
    expect(repeatedCancel.duplicate).toBe(true);
  });

  test("serializes concurrent withdrawals and prevents overspending", async () => {
    const make = (key) => createWithdrawalRequest({ userId, networkId, assetId,
      destinationAddress: destination, amountBaseUnits: "600000000", feeBaseUnits: "0",
      idempotencyKey: key });
    const results = await Promise.allSettled([make("ci-race-0001"), make("ci-race-0002")]);
    expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(x => x.status === "rejected" && x.reason?.status === 409)).toHaveLength(1);
  });
  test("database rejects skipped execution states and keeps a broadcast txid immutable", async () => {
    const request = await createWithdrawalRequest({ userId, networkId, assetId,
      destinationAddress: destination, amountBaseUnits: "25", feeBaseUnits: "2",
      idempotencyKey: "ci-state-guard-01" });
    await expect(sql`UPDATE multichain_withdrawal_requests SET status='broadcast',txid=${"a".repeat(64)} WHERE id=${request.withdrawalId}`)
      .rejects.toThrow(/invalid withdrawal state transition/);

    await expect(sql`UPDATE multichain_withdrawal_requests SET txid=${"c".repeat(64)} WHERE id=${request.withdrawalId}`)
      .rejects.toThrow(/only be recorded during the broadcast transition/);
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${request.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${request.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${request.withdrawalId}`;
    const txid = "a".repeat(64);
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcast',txid=${txid},broadcast_resolution='accepted',broadcast_resolution_ref='ci-node-accepted-01' WHERE id=${request.withdrawalId}`;
    await expect(sql`UPDATE multichain_withdrawal_requests SET txid=${"b".repeat(64)} WHERE id=${request.withdrawalId}`)
      .rejects.toThrow(/txid is immutable/);
    const [row] = await sql`SELECT status,txid,broadcast_at FROM multichain_withdrawal_requests WHERE id=${request.withdrawalId}`;
    expect(row.status).toBe("broadcast");
    expect(row.txid).toBe(txid);
    expect(row.broadcast_at).toBeTruthy();
    const events = await sql`SELECT to_status FROM withdrawal_state_events WHERE withdrawal_id=${request.withdrawalId} ORDER BY created_at,id`;
    expect(events.map(x => x.to_status)).toEqual(["reviewing","approved","broadcasting","broadcast"]);
  });

  test("ambiguous broadcast remains reserved until independently resolved", async () => {
    const request = await createWithdrawalRequest({ userId, networkId, assetId,
      destinationAddress: destination, amountBaseUnits: "40", feeBaseUnits: "3",
      idempotencyKey: "ci-ambiguous-01" });
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${request.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${request.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${request.withdrawalId}`;
    await expect(sql`UPDATE multichain_withdrawal_requests SET status='failed' WHERE id=${request.withdrawalId}`)
      .rejects.toThrow(/requires evidence that transaction was not broadcast/);
    await sql`UPDATE multichain_withdrawal_requests
      SET status='broadcast_unknown',broadcast_resolution='unknown',
          broadcast_resolution_ref='observer-timeout-01'
      WHERE id=${request.withdrawalId}`;
    const [held] = await sql`SELECT status FROM multichain_withdrawal_requests WHERE id=${request.withdrawalId}`;
    expect(held.status).toBe("broadcast_unknown");
    await expect(sql`UPDATE multichain_withdrawal_requests SET status='failed' WHERE id=${request.withdrawalId}`)
      .rejects.toThrow(/requires evidence that transaction was not broadcast/);
    await sql`UPDATE multichain_withdrawal_requests
      SET status='failed',broadcast_resolution='not_broadcast',
          broadcast_resolution_ref='observer-lookup-absent-01'
      WHERE id=${request.withdrawalId}`;
    const [resolved] = await sql`SELECT status,broadcast_resolution FROM multichain_withdrawal_requests WHERE id=${request.withdrawalId}`;
    expect(resolved.status).toBe("failed");
    expect(resolved.broadcast_resolution).toBe("not_broadcast");
  });

});
