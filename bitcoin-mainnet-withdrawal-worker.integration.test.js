import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import crypto from "node:crypto";

const enabled = Bun.env.BTC_WITHDRAWAL_INTEGRATION_TESTS === "1";
const suite = enabled ? describe : describe.skip;
let sql;
let createWithdrawalRequest;
let settleBitcoinMainnetWithdrawalBroadcast;
let updateBitcoinMainnetWithdrawalConfirmations;
let processBitcoinMainnetWithdrawalOnce;

suite("Bitcoin Mainnet canonical withdrawal settlement integration", () => {
  beforeAll(async () => {
    if (!Bun.env.DATABASE_URL) throw new Error("DATABASE_URL is required for opted-in integration tests");
    sql = postgres(Bun.env.DATABASE_URL, { max: 6 });
    const [db] = await sql`SELECT current_database() AS name`;
    if (db.name !== "btc_ci") throw new Error("Refusing settlement integration tests outside disposable btc_ci database");
    ({ createWithdrawalRequest } = await import("./withdrawal-service.js"));
    ({ settleBitcoinMainnetWithdrawalBroadcast, updateBitcoinMainnetWithdrawalConfirmations, processBitcoinMainnetWithdrawalOnce } = await import("./bitcoin-mainnet-withdrawal-worker.js"));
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
    expect(byType.user_available).toBe("89400");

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

    const reserveAddressId = crypto.randomUUID();
    const inputTxid = crypto.randomBytes(32).toString("hex");
    await sql`INSERT INTO bitcoin_mainnet_reserve_addresses(id,address,address_type,script_pub_key,status)
      VALUES (${reserveAddressId},'ci-reserve-'||${reserveAddressId}::text,'legacy','51','active')`;
    await sql`INSERT INTO bitcoin_mainnet_reserve_utxos(
      txid,output_index,reserve_address_id,amount_satoshis,script_pub_key,
      block_hash,block_height,confirmations,status,proof_verified
    ) VALUES (
      ${inputTxid},0,${reserveAddressId},12000,'51',${crypto.randomBytes(32).toString("hex")},100,6,'confirmed_unspent',true
    )`;
    await sql`INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations(
      withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status
    ) VALUES (${worker.id},${inputTxid},0,12000,'reserved')`;

    const rpcAtTwo = { call: async () => ({ confirmations: 2 }) };
    await updateBitcoinMainnetWithdrawalConfirmations(sql,rpcAtTwo,{
      id:worker.id,leaseToken:token,payout_txid:txid
    });
    const [pending] = await sql`SELECT status,confirmations FROM multichain_withdrawal_requests
      WHERE id=${request.withdrawalId}`;
    expect(pending.status).toBe("broadcast");
    expect(pending.confirmations).toBe(2);

    const rpcAtSix = { call: async () => ({ confirmations: 6 }) };
    await updateBitcoinMainnetWithdrawalConfirmations(sql,rpcAtSix,{
      id:worker.id,leaseToken:token,payout_txid:txid
    });
    const [finalized] = await sql`SELECT status,confirmations FROM multichain_withdrawal_requests
      WHERE id=${request.withdrawalId}`;
    expect(finalized.status).toBe("confirmed");
    expect(finalized.confirmations).toBe(6);
    const [spentInput] = await sql`SELECT status,spent_by_txid
      FROM bitcoin_mainnet_withdrawal_utxo_reservations
      WHERE withdrawal_id=${worker.id} AND utxo_txid=${inputTxid}`;
    expect(spentInput.status).toBe("spent");
    expect(spentInput.spent_by_txid).toBe(txid);

    // Re-reading the same final confirmation depth must be idempotent:
    // no second confirmed event, no new ledger settlement, and no UTXO rewrite.
    await updateBitcoinMainnetWithdrawalConfirmations(sql,rpcAtSix,{
      id:worker.id,leaseToken:token,payout_txid:txid
    });
    const [confirmedEvents] = await sql`SELECT count(*)::int AS events
      FROM bitcoin_mainnet_withdrawal_events
      WHERE withdrawal_id=${worker.id} AND event_type='confirmed'`;
    expect(confirmedEvents.events).toBe(1);
    const [confirmedSettlement] = await sql`SELECT count(*)::int AS journals
      FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
        AND reference_id=${worker.id}`;
    expect(confirmedSettlement.journals).toBe(1);
    const [spentInputAfterRepeat] = await sql`SELECT status,spent_by_txid
      FROM bitcoin_mainnet_withdrawal_utxo_reservations
      WHERE withdrawal_id=${worker.id} AND utxo_txid=${inputTxid}`;
    expect(spentInputAfterRepeat.status).toBe("spent");
    expect(spentInputAfterRepeat.spent_by_txid).toBe(txid);

    const conflicted = { call: async () => ({ confirmations: -1 }) };
    await updateBitcoinMainnetWithdrawalConfirmations(sql,conflicted,{
      id:worker.id,leaseToken:token,payout_txid:txid
    });
    const [review] = await sql`SELECT status,review_note,confirmations FROM multichain_withdrawal_requests
      WHERE id=${request.withdrawalId}`;
    expect(review.status).toBe("manual_review");
    expect(review.confirmations).toBe(0);
    expect(review.review_note).toMatch(/conflicted or reorged/);
    const [quarantined] = await sql`SELECT status FROM bitcoin_mainnet_withdrawal_utxo_reservations
      WHERE withdrawal_id=${worker.id} AND utxo_txid=${inputTxid}`;
    expect(quarantined.status).toBe("quarantined");
    const [workerReview] = await sql`SELECT status,failure_code FROM bitcoin_mainnet_withdrawals WHERE id=${worker.id}`;
    expect(workerReview.status).toBe("manual_review");
    expect(workerReview.failure_code).toBe("bitcoin_transaction_conflicted_or_reorged");

    // A previously confirmed payout whose depth falls below finality must be
    // moved out of confirmed in both records, and its reserved inputs quarantined.
    const reorgRequest = await createWithdrawalRequest({
      userId,
      networkId: "bitcoin-mainnet",
      assetId: "btc-native",
      destinationAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      amountBaseUnits: "5000",
      feeBaseUnits: "1000",
      idempotencyKey: "ci-btc-depth-reorg-" + userId
    });
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${reorgRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${reorgRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${reorgRequest.withdrawalId}`;
    const [reorgWorker] = await sql`SELECT id::text FROM bitcoin_mainnet_withdrawals
      WHERE unified_request_id=${reorgRequest.withdrawalId}`;
    const reorgToken = crypto.randomUUID();
    const reorgTxid = crypto.randomBytes(32).toString("hex");
    await sql`UPDATE bitcoin_mainnet_withdrawals
      SET status='signed',network_fee_satoshis=500,payout_txid=${reorgTxid},
          raw_transaction_hash=${crypto.createHash("sha256").update("ci-reorg-raw").digest("hex")},
          signed_raw_tx_ciphertext='ci-ciphertext',signed_raw_tx_nonce='ci-nonce',
          signed_raw_tx_tag='ci-tag',signed_at=now(),reserved_at=now(),
          worker_lease_token=${reorgToken},worker_lease_until=now()+interval '5 minutes'
      WHERE id=${reorgWorker.id}`;
    await settleBitcoinMainnetWithdrawalBroadcast(sql,{
      id:reorgWorker.id,leaseToken:reorgToken,unified_request_id:reorgRequest.withdrawalId
    },reorgTxid);
    const reorgAddressId = crypto.randomUUID();
    const reorgInputTxid = crypto.randomBytes(32).toString("hex");
    await sql`INSERT INTO bitcoin_mainnet_reserve_addresses(id,address,address_type,script_pub_key,status)
      VALUES (${reorgAddressId},'ci-reorg-reserve-'||${reorgAddressId}::text,'legacy','51','active')`;
    await sql`INSERT INTO bitcoin_mainnet_reserve_utxos(
      txid,output_index,reserve_address_id,amount_satoshis,script_pub_key,
      block_hash,block_height,confirmations,status,proof_verified
    ) VALUES (
      ${reorgInputTxid},0,${reorgAddressId},7000,'51',${crypto.randomBytes(32).toString("hex")},101,6,'confirmed_unspent',true
    )`;
    await sql`INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations(
      withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status
    ) VALUES (${reorgWorker.id},${reorgInputTxid},0,7000,'reserved')`;
    await updateBitcoinMainnetWithdrawalConfirmations(sql,{call:async()=>({confirmations:6})},{
      id:reorgWorker.id,leaseToken:reorgToken,payout_txid:reorgTxid
    });
    const [reorgFinalized] = await sql`SELECT status,confirmations FROM multichain_withdrawal_requests
      WHERE id=${reorgRequest.withdrawalId}`;
    expect(reorgFinalized.status).toBe("confirmed");
    expect(reorgFinalized.confirmations).toBe(6);
    await updateBitcoinMainnetWithdrawalConfirmations(sql,{call:async()=>({confirmations:5})},{
      id:reorgWorker.id,leaseToken:reorgToken,payout_txid:reorgTxid
    });
    const [depthReview] = await sql`SELECT status,confirmations,review_note FROM multichain_withdrawal_requests
      WHERE id=${reorgRequest.withdrawalId}`;
    expect(depthReview.status).toBe("manual_review");
    expect(depthReview.confirmations).toBe(5);
    expect(depthReview.review_note).toMatch(/below finality/);
    const [workerDepthReview] = await sql`SELECT status,failure_code,confirmations
      FROM bitcoin_mainnet_withdrawals WHERE id=${reorgWorker.id}`;
    expect(workerDepthReview.status).toBe("manual_review");
    expect(workerDepthReview.failure_code).toBe("bitcoin_confirmation_reorg");
    expect(workerDepthReview.confirmations).toBe(5);
    const [depthQuarantine] = await sql`SELECT status FROM bitcoin_mainnet_withdrawal_utxo_reservations
      WHERE withdrawal_id=${reorgWorker.id} AND utxo_txid=${reorgInputTxid}`;
    expect(depthQuarantine.status).toBe("quarantined");

    // If Bitcoin Core cannot find the transaction during a transient wallet/RPC
    // lookup failure, the worker must not infer a drop, refund the user, or
    // mutate the already-settled broadcast state.
    const lookupRequest = await createWithdrawalRequest({
      userId,
      networkId: "bitcoin-mainnet",
      assetId: "btc-native",
      destinationAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      amountBaseUnits: "3000",
      feeBaseUnits: "1000",
      idempotencyKey: "ci-btc-lookup-unavailable-" + userId
    });
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${lookupRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${lookupRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${lookupRequest.withdrawalId}`;
    const [lookupWorker] = await sql`SELECT id::text FROM bitcoin_mainnet_withdrawals
      WHERE unified_request_id=${lookupRequest.withdrawalId}`;
    const lookupToken = crypto.randomUUID();
    const lookupTxid = crypto.randomBytes(32).toString("hex");
    await sql`UPDATE bitcoin_mainnet_withdrawals
      SET status='signed',network_fee_satoshis=500,payout_txid=${lookupTxid},
          raw_transaction_hash=${crypto.createHash("sha256").update("ci-lookup-unavailable").digest("hex")},
          signed_raw_tx_ciphertext='ci-ciphertext',signed_raw_tx_nonce='ci-nonce',
          signed_raw_tx_tag='ci-tag',signed_at=now(),reserved_at=now(),
          worker_lease_token=${lookupToken},worker_lease_until=now()+interval '5 minutes'
      WHERE id=${lookupWorker.id}`;
    await settleBitcoinMainnetWithdrawalBroadcast(sql,{
      id:lookupWorker.id,leaseToken:lookupToken,unified_request_id:lookupRequest.withdrawalId
    },lookupTxid);
    await expect(updateBitcoinMainnetWithdrawalConfirmations(sql,{
      call:async()=>{ throw new Error("simulated Bitcoin Core transaction lookup unavailable"); }
    },{id:lookupWorker.id,leaseToken:lookupToken,payout_txid:lookupTxid}))
      .rejects.toThrow("simulated Bitcoin Core transaction lookup unavailable");
    const [lookupWorkerAfter] = await sql`SELECT status,confirmations FROM bitcoin_mainnet_withdrawals
      WHERE id=${lookupWorker.id}`;
    const [lookupCanonicalAfter] = await sql`SELECT status,confirmations,txid
      FROM multichain_withdrawal_requests WHERE id=${lookupRequest.withdrawalId}`;
    expect(lookupWorkerAfter.status).toBe("broadcast");
    expect(lookupCanonicalAfter.status).toBe("broadcast");
    expect(lookupCanonicalAfter.txid).toBe(lookupTxid);
    expect(lookupCanonicalAfter.confirmations).toBe(0);
    const [lookupSettlement] = await sql`SELECT count(*)::int AS journals
      FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
        AND reference_id=${lookupWorker.id}`;
    expect(lookupSettlement.journals).toBe(1);

    // A signed transaction in PostgreSQL must remain signed when the
    // broadcast feature flag is disabled. This is a real PostgreSQL-backed
    // worker test: no RPC broadcast call and no canonical settlement are allowed.
    const disabledRequest = await createWithdrawalRequest({
      userId,
      networkId: "bitcoin-mainnet",
      assetId: "btc-native",
      destinationAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      amountBaseUnits: "4000",
      feeBaseUnits: "1000",
      idempotencyKey: "ci-btc-broadcast-disabled-" + userId
    });
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${disabledRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${disabledRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${disabledRequest.withdrawalId}`;
    const [disabledWorker] = await sql`SELECT id::text FROM bitcoin_mainnet_withdrawals
      WHERE unified_request_id=${disabledRequest.withdrawalId}`;
    const disabledTxid = crypto.randomBytes(32).toString("hex");
    await sql`UPDATE bitcoin_mainnet_withdrawals
      SET status='signed',payout_txid=${disabledTxid},
          raw_transaction_hash=${crypto.createHash("sha256").update("disabled-gate-raw").digest("hex")},
          signed_raw_tx_ciphertext='intentionally-not-decrypted',
          signed_raw_tx_nonce='intentionally-not-decrypted',
          signed_raw_tx_tag='intentionally-not-decrypted',
          reserved_at=COALESCE(reserved_at,now()),
          signed_at=now(),worker_lease_token=NULL,worker_lease_until=now()-interval '2 minutes'
      WHERE id=${disabledWorker.id}`;

    const previousGateEnv = {
      worker: Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED,
      broadcast: Bun.env.BTC_MAINNET_BROADCAST_ENABLED,
      key: Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY
    };
    Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED = "true";
    Bun.env.BTC_MAINNET_BROADCAST_ENABLED = "false";
    Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");
    let disabledBroadcastCalls = 0;
    try {
      const disabledResult = await processBitcoinMainnetWithdrawalOnce({
        sql,
        rpc: {
          broadcastFinalizedTransaction: async () => {
            disabledBroadcastCalls += 1;
            return { txid: disabledTxid };
          }
        }
      });
      expect(disabledResult).toEqual({
        processed: false,
        reason: "broadcast-disabled",
        withdrawalId: disabledWorker.id
      });
      expect(disabledBroadcastCalls).toBe(0);
      const [stillSigned] = await sql`SELECT status,payout_txid,worker_lease_token
        FROM bitcoin_mainnet_withdrawals WHERE id=${disabledWorker.id}`;
      expect(stillSigned.status).toBe("signed");
      expect(stillSigned.payout_txid).toBe(disabledTxid);
      expect(stillSigned.worker_lease_token).toBeNull();
      const [stillCanonical] = await sql`SELECT status,txid,broadcast_resolution
        FROM multichain_withdrawal_requests WHERE id=${disabledRequest.withdrawalId}`;
      expect(stillCanonical.status).toBe("broadcasting");
      expect(stillCanonical.txid).toBeNull();
      expect(stillCanonical.broadcast_resolution).toBeNull();
      const [noSettlement] = await sql`SELECT count(*)::int AS journals
        FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
          AND reference_id=${disabledWorker.id}`;
      expect(noSettlement.journals).toBe(0);
      // Keep this intentionally malformed signed row out of the subsequent
      // restart-recovery claim; it exists only to prove the broadcast gate.
      await sql`UPDATE bitcoin_mainnet_withdrawals
        SET worker_lease_until=now()+interval '1 hour'
        WHERE id=${disabledWorker.id}`;
    } finally {
      if (previousGateEnv.worker === undefined) delete Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED;
      else Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED = previousGateEnv.worker;
      if (previousGateEnv.broadcast === undefined) delete Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
      else Bun.env.BTC_MAINNET_BROADCAST_ENABLED = previousGateEnv.broadcast;
      if (previousGateEnv.key === undefined) delete Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY;
      else Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY = previousGateEnv.key;
    }

    // Simulate a process crash after Bitcoin Core accepted the transaction but
    // before PostgreSQL settlement committed. On restart, only the persisted,
    // encrypted raw transaction may be retried; signing a replacement is forbidden.
    const recoveryRequest = await createWithdrawalRequest({
      userId,
      networkId: "bitcoin-mainnet",
      assetId: "btc-native",
      destinationAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT",
      amountBaseUnits: "5000",
      feeBaseUnits: "1000",
      idempotencyKey: "ci-btc-recovery-" + userId
    });
    await sql`UPDATE multichain_withdrawal_requests SET status='reviewing' WHERE id=${recoveryRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=${recoveryRequest.withdrawalId}`;
    await sql`UPDATE multichain_withdrawal_requests SET status='broadcasting' WHERE id=${recoveryRequest.withdrawalId}`;
    const [recoveryRow] = await sql`SELECT id::text FROM bitcoin_mainnet_withdrawals
      WHERE unified_request_id=${recoveryRequest.withdrawalId}`;
    const recoveryTxid = crypto.randomBytes(32).toString("hex");
    const recoveryRaw = "020000000001" + "ab".repeat(40);
    const recoveryNonce = crypto.randomBytes(12);
    const recoveryKey = crypto.randomBytes(32);
    const cipher = crypto.createCipheriv("aes-256-gcm", recoveryKey, recoveryNonce);
    cipher.setAAD(Buffer.from("bitcoin-mainnet-withdrawal-v1"));
    const encryptedRaw = Buffer.concat([cipher.update(Buffer.from(recoveryRaw,"hex")),cipher.final()]);
    const recoveryInput = { txid: crypto.randomBytes(32).toString("hex"), vout: 0 };
    await sql`UPDATE bitcoin_mainnet_withdrawals
      SET status='reserved',reserved_at=now(),network_fee_satoshis=500,
          draft_inputs=${sql.json([recoveryInput])}
      WHERE id=${recoveryRow.id}`;
    await sql`UPDATE bitcoin_mainnet_withdrawals SET status='signing' WHERE id=${recoveryRow.id}`;
    await sql`UPDATE bitcoin_mainnet_withdrawals
      SET status='signed',
          payout_txid=${recoveryTxid},
          raw_transaction_hash=${crypto.createHash("sha256").update(Buffer.from(recoveryRaw,"hex")).digest("hex")},
          signed_raw_tx_ciphertext=${encryptedRaw.toString("base64")},
          signed_raw_tx_nonce=${recoveryNonce.toString("base64")},
          signed_raw_tx_tag=${cipher.getAuthTag().toString("base64")},
          signed_at=now(),
          worker_lease_token=NULL,
          worker_lease_until=now()-interval '2 minutes'
      WHERE id=${recoveryRow.id}`;

    const previousEnv = {
      worker: Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED,
      broadcast: Bun.env.BTC_MAINNET_BROADCAST_ENABLED,
      key: Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY
    };
    Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED = "true";
    Bun.env.BTC_MAINNET_BROADCAST_ENABLED = "true";
    Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY = recoveryKey.toString("hex");
    const broadcastRaw = [];
    let broadcastAttempts = 0;
    const recoveryRpc = {
      lockReservedUtxos: async inputs => {
        expect(inputs).toEqual([recoveryInput]);
        return { locked: true, count: inputs.length };
      },
      broadcastFinalizedTransaction: async raw => {
        broadcastRaw.push(raw);
        broadcastAttempts += 1;
        if (broadcastAttempts === 1) {
          // The remote node accepted the transaction, but the response was lost.
          throw new Error("simulated connection loss after remote acceptance");
        }
        return { txid: recoveryTxid };
      },
      call: async method => {
        expect(method).toBe("gettransaction");
        return { confirmations: 0 };
      }
    };
    try {
      await expect(processBitcoinMainnetWithdrawalOnce({ sql, rpc: recoveryRpc }))
        .rejects.toThrow("simulated connection loss");
      const [unknown] = await sql`SELECT status FROM multichain_withdrawal_requests
        WHERE id=${recoveryRequest.withdrawalId}`;
      expect(unknown.status).toBe("broadcast_unknown");

      const restarted = await processBitcoinMainnetWithdrawalOnce({ sql, rpc: recoveryRpc });
      expect(restarted.status).toBe("broadcast");
      expect(restarted.txid).toBe(recoveryTxid);
      expect(broadcastAttempts).toBe(2);
      expect(broadcastRaw).toEqual([recoveryRaw,recoveryRaw]);
      const [recovered] = await sql`SELECT status,payout_txid FROM bitcoin_mainnet_withdrawals
        WHERE id=${recoveryRow.id}`;
      expect(recovered.status).toBe("broadcast");
      expect(recovered.payout_txid).toBe(recoveryTxid);
      const [recoverySettlement] = await sql`SELECT count(*)::int AS journals
        FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
          AND reference_id=${recoveryRow.id}`;
      expect(recoverySettlement.journals).toBe(1);

      // A subsequent worker cycle must follow confirmation tracking, not
      // rebroadcast or create another settlement journal.
      const confirmationCycle = await processBitcoinMainnetWithdrawalOnce({ sql, rpc: recoveryRpc });
      expect(confirmationCycle.status).toBe("confirmation-checked");
      expect(broadcastAttempts).toBe(2);
      expect(broadcastRaw).toEqual([recoveryRaw,recoveryRaw]);
      const [settlementAfterConfirmationCycle] = await sql`SELECT count(*)::int AS journals
        FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
          AND reference_id=${recoveryRow.id}`;
      expect(settlementAfterConfirmationCycle.journals).toBe(1);
    } finally {
      if (previousEnv.worker === undefined) delete Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED;
      else Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED = previousEnv.worker;
      if (previousEnv.broadcast === undefined) delete Bun.env.BTC_MAINNET_BROADCAST_ENABLED;
      else Bun.env.BTC_MAINNET_BROADCAST_ENABLED = previousEnv.broadcast;
      if (previousEnv.key === undefined) delete Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY;
      else Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY = previousEnv.key;
    }
  });
});
