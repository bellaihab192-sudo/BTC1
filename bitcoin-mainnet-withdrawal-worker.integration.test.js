import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import crypto from "node:crypto";

const enabled = Bun.env.BTC_WITHDRAWAL_INTEGRATION_TESTS === "1";
const suite = enabled ? describe : describe.skip;
let sql;
let createWithdrawalRequest;
let settleBitcoinMainnetWithdrawalBroadcast;

suite("Bitcoin Mainnet canonical withdrawal settlement integration", () => {
  beforeAll(async () => {
    if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is required for opted-in integration tests");
    sql = postgres(Bun.env.DATABASE_URL, { max: 6 });
    const [db] = await sql`SELECT current_database() AS name`;
    if (db.name !== "btc_ci") throw new Error("Refusing settlement integration tests outside disposable btc_ci database");
    ({ createWithdrawalRequest } = await import("./withdrawal-service.js"));
    ({ settleBitcoinMainnetWithdrawalBroadcast } = await import("./bitcoin-mainnet-withdrawal-worker.js"));
  });

  afterAll(async () => { if (sql) await sql.end(); });

  test("settles once, refunds unused fee, and advances the canonical request with the same TXID", async () => {
    const userId = crypto.randomUUID();
    const token = crypto.randomUUID();
    const txid = crypto.randomBytes(32).toString("hex");
    const email = userId + "@btc-settlement-ci.invalid";

    await sql`INSERT INTO app_users(id,email,password_hash) VALUES (${userId},${email},'ci-only')`;
    await sql`INSERT INTO exchange_networks(id,display_name,family,native_asset_id,withdrawal_enabled)
      VALUES ('bitcoin-mainnet','Bitcoin Mainnet CI','bitcoin','bitcoin-mainnet',true)
      ON CONFLICT (id) DO UPDATE SET withdrawal_enabled=true`;
    await sql`UPDATE exchange_assets SET withdrawal_enabled=true WHERE id='btc-native'`;

    await sql`INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
      VALUES (${userId},'btc-native','user_available'),(${userId},'btc-native','user_locked')`;
    await sql`INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
      VALUES (NULL,'btc-native','custody')
      ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING`;
    const accounts = await sql`SELECT id,account_type FROM ledger_accounts
      WHERE owner_user_id=${userId} AND asset_id='btc-native'
      UNION ALL
      SELECT id,account_type FROM ledger_accounts
      WHERE owner_user_id IS NULL AND asset_id='btc-native' AND account_type='custody'`;
    const available = accounts.find(x => x.account_type === "user_available").id;
    const custody = accounts.find(x => x.account_type === "custody").id;

    const fundingJournal = crypto.randomUUID();
    await sql`INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES (${fundingJournal},'ci_btc_settlement_funding',${userId},'pending')`;
    await sql`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES
        (${crypto.randomUUID()},${fundingJournal},${available},'btc-native',100000),
        (${crypto.randomUUID()},${fundingJournal},${custody},'btc-native',-100000)`;
    await sql`UPDATE ledger_journals SET status='posted' WHERE id=${fundingJournal}`;

    const request = await createWithdrawalRequest({
      userId,
      networkId: "bitcoin-mainnet",
      assetId: "btc-native",
      destinationAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      amountBaseUnits: "10000",
      feeBaseUnits: "1000",
      idempotencyKey: "ci-btc-settle-" + userId
    });
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${request.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${request.withdrawalId}`;

    const [worker] = await sql`SELECT id::text,ledger_reservation_journal_id::text
      FROM bitcoin_mainnet_withdrawals WHERE unified_request_id=${request.withdrawalId}`;
    expect(worker?.id).toBeTruthy();
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${request.withdrawalId}`;

    await sql`UPDATE bitcoin_mainnet_withdrawals
      SET status='signed',
          network_fee_satoshis=600,
          payout_txid=${txid},
          raw_transaction_hash=${crypto.createHash("sha256").update("ci-raw-tx").digest("hex")},
          signed_raw_tx_ciphertext='ci-ciphertext',
          signed_raw_tx_nonce='ci-nonce',
          signed_raw_tx_tag='ci-tag',
          signed_at=now(),
          reserved_at=now(),
          worker_lease_token=${token},
          worker_lease_until=now()+interval '5 minutes'
      WHERE id=${worker.id}`;

    await settleBitcoinMainnetWithdrawalBroadcast(sql, {
      id: worker.id,
      leaseToken: token,
      unified_request_id: request.withdrawalId
    }, txid);

    const [canonical] = await sql`SELECT status,txid,broadcast_resolution,confirmations
      FROM multichain_withdrawal_requests WHERE id=${request.withdrawalId}`;
    expect(canonical.status).toBe("broadcast");
    expect(canonical.txid).toBe(txid);
    expect(canonical.broadcast_resolution).toBe("accepted");
    expect(canonical.confirmations).toBe(0);

    const [workerAfter] = await sql`SELECT status,payout_txid FROM bitcoin_mainnet_withdrawals WHERE id=${worker.id}`;
    expect(workerAfter.status).toBe("broadcast");
    expect(workerAfter.payout_txid).toBe(txid);

    const balances = await sql`SELECT a.account_type,COALESCE(SUM(p.amount_base_units),0)::text AS balance
      FROM ledger_accounts a
      LEFT JOIN ledger_postings p ON p.account_id=a.id
      LEFT JOIN ledger_journals j ON j.id=p.journal_id AND j.status='posted'
      WHERE a.owner_user_id=${userId} AND a.asset_id='btc-native'
      GROUP BY a.account_type`;
    const byType = Object.fromEntries(balances.map(x => [x.account_type,x.balance]));
    expect(byType.user_locked).toBe("0");
    expect(byType.user_available).toBe("90400");

    const [settlement] = await sql`SELECT count(*)::int AS journals
      FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
        AND reference_id=${worker.id}`;
    expect(settlement.journals).toBe(1);
    const [reservation] = await sql`SELECT count(*)::int AS journals
      FROM ledger_journals WHERE reference_type='withdrawal_reserve'
        AND reference_id=${request.withdrawalId}`;
    expect(reservation.journals).toBe(1);

    await expect(settleBitcoinMainnetWithdrawalBroadcast(sql, {
      id: worker.id,
      leaseToken: token,
      unified_request_id: request.withdrawalId
    }, txid)).resolves.toBeUndefined();
    const [settledAgain] = await sql`SELECT count(*)::int AS journals
      FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
        AND reference_id=${worker.id}`;
    expect(settledAgain.journals).toBe(1);
  });
});
