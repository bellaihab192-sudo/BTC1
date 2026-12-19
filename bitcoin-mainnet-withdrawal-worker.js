import postgres from "postgres";
import { BitcoinMainnetWalletRpc } from "./bitcoin-mainnet-wallet-rpc.js";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const LEASE_SECONDS = 90;

function database() {
  if (!DATABASE_URL) throw Object.assign(new Error("DATABASE_URL is required"), { status: 503 });
  return postgres(DATABASE_URL, { max: 3, idle_timeout: 10, connect_timeout: 10 });
}

export function isBitcoinMainnetBroadcastEnabled(env = Bun.env) {
  return env.BTC_MAINNET_BROADCAST_ENABLED === "true";
}

function encryptionKey() {
  const value = String(Bun.env.BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY || "");
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw Object.assign(new Error("32-byte signed-transaction encryption key is not configured"), { status: 503 });
  }
  return Buffer.from(value, "hex");
}

async function encryptRawTransaction(hex) {
  const key = await crypto.subtle.importKey("raw", encryptionKey(), "AES-GCM", false, ["encrypt"]);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode("bitcoin-mainnet-withdrawal-v1") },
    key,
    Buffer.from(hex, "hex")
  ));
  const tag = encrypted.slice(-16);
  const ciphertext = encrypted.slice(0, -16);
  return {
    ciphertext: Buffer.from(ciphertext).toString("base64"),
    nonce: Buffer.from(nonce).toString("base64"),
    tag: Buffer.from(tag).toString("base64")
  };
}

async function decryptRawTransaction(row) {
  const key = await crypto.subtle.importKey("raw", encryptionKey(), "AES-GCM", false, ["decrypt"]);
  const ciphertext = Buffer.concat([
    Buffer.from(row.signed_raw_tx_ciphertext, "base64"),
    Buffer.from(row.signed_raw_tx_tag, "base64")
  ]);
  const clear = await crypto.subtle.decrypt({
    name: "AES-GCM",
    iv: Buffer.from(row.signed_raw_tx_nonce, "base64"),
    additionalData: new TextEncoder().encode("bitcoin-mainnet-withdrawal-v1")
  }, key, ciphertext);
  return Buffer.from(clear).toString("hex");
}

export function chooseInputs(walletRows, verifiedRows, requiredSatoshis, feeRate) {
  const verified = new Map(verifiedRows.map(row => [
    row.txid + ":" + Number(row.output_index),
    { amount: BigInt(row.amount_satoshis), scriptPubKey: String(row.script_pub_key || "").toLowerCase() }
  ]));
  const candidates = walletRows.filter(row => {
    const proof = verified.get(row.txid + ":" + row.vout);
    return proof &&
      proof.amount === BigInt(row.amountSatoshis) &&
      /^[0-9a-f]+$/.test(proof.scriptPubKey) &&
      proof.scriptPubKey.length % 2 === 0 &&
      typeof row.scriptPubKey === "string" &&
      row.scriptPubKey.toLowerCase() === proof.scriptPubKey;
  }).sort((a,b) => b.amountSatoshis - a.amountSatoshis);
  const selected = [];
  let total = 0n;
  for (const row of candidates) {
    selected.push({ txid: row.txid, vout: row.vout });
    total += BigInt(row.amountSatoshis);
    // Conservative estimate covers legacy and SegWit inputs before Core's
    // exact wallet fee quote is available.
    const estimatedFee = BigInt(feeRate) * BigInt(180 * selected.length + 120);
    if (total >= BigInt(requiredSatoshis) + estimatedFee) {
      return { inputs: selected, totalSatoshis: total.toString() };
    }
    if (selected.length >= 100) break;
  }
  throw Object.assign(new Error("official reserve wallet has insufficient verified spendable UTXOs for this withdrawal and fee"), { status: 409 });
}

async function renewLease(sql, withdrawal) {
  const rows = await sql`
    UPDATE bitcoin_mainnet_withdrawals
    SET worker_lease_until=now()+make_interval(secs => ${LEASE_SECONDS}),updated_at=now()
    WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
    RETURNING id
  `;
  if (!rows.length) throw new Error("withdrawal worker lease expired or was taken by another worker");
}

async function claimOne(sql) {
  return sql.begin(async tx => {
    const rows = await tx`
      SELECT id::text, status
      FROM bitcoin_mainnet_withdrawals
      WHERE status IN ('requested','reserved','signing','signed','broadcast','confirmed')
        AND (worker_lease_until IS NULL OR worker_lease_until < now())
      ORDER BY created_at, id
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `;
    if (!rows.length) return null;
    const token = crypto.randomUUID();
    const claimed = await tx`
      UPDATE bitcoin_mainnet_withdrawals
      SET worker_lease_token=${token},
          worker_lease_until=now()+make_interval(secs => ${LEASE_SECONDS}),
          updated_at=now()
      WHERE id=${rows[0].id}
      RETURNING id::text, status, unified_request_id::text, destination_address, destination_script_pub_key,
        amount_satoshis::text, network_fee_satoshis::text, required_confirmations,
        unsigned_psbt, draft_inputs, draft_fee_satoshis::text,
        signed_raw_tx_ciphertext, signed_raw_tx_nonce, signed_raw_tx_tag,
        payout_txid, ledger_reservation_journal_id::text, user_id::text
    `;
    return { ...claimed[0], leaseToken: token };
  });
}

async function reserveDraft(sql, withdrawal, draft, inputs) {
  await sql.begin(async tx => {
    const staged = await tx`
      UPDATE bitcoin_mainnet_withdrawals
      SET unsigned_psbt=${draft.psbt},
          draft_inputs=${tx.json(inputs)},
          draft_fee_satoshis=${draft.feeSatoshis},
          updated_at=now()
      WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
        AND status='requested'
      RETURNING id
    `;
    if (!staged.length) throw new Error("withdrawal lease was lost before exact UTXO reservation");
    const result = await tx`
      SELECT public.reserve_unified_bitcoin_mainnet_withdrawal_exact(
        ${withdrawal.id}::uuid,
        ${draft.feeSatoshis}::bigint,
        ${tx.json(inputs)}::jsonb
      ) AS journal_id
    `;
    if (!result[0]?.journal_id) throw new Error("atomic exact-outpoint reservation returned no journal");
  });
}

async function signAndPersist(sql, rpc, withdrawal) {
  const inputs = Array.isArray(withdrawal.draft_inputs) ? withdrawal.draft_inputs : [];
  if (!withdrawal.unsigned_psbt || !inputs.length ||
      BigInt(withdrawal.draft_fee_satoshis || "0") !== BigInt(withdrawal.network_fee_satoshis || "0")) {
    throw Object.assign(new Error("reserved withdrawal is missing its exact unsigned PSBT or fee binding"), { status: 409 });
  }
  const destination = inspectBitcoinMainnetAddress(withdrawal.destination_address);
  if (destination.scriptPubKey !== withdrawal.destination_script_pub_key) {
    throw Object.assign(new Error("stored withdrawal destination script does not match its Mainnet address"), { status: 409 });
  }
  const lease = await sql`
    UPDATE bitcoin_mainnet_withdrawals
    SET status='signing',
        worker_lease_until=now()+make_interval(secs => ${LEASE_SECONDS}),
        updated_at=now()
    WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
      AND status IN ('reserved','signing')
    RETURNING id
  `;
  if (!lease.length) throw new Error("withdrawal lease was lost before signing");
  await sql`
    INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
    VALUES (${withdrawal.id},'signing_started','system',${sql.json({ inputCount: inputs.length })})
  `;
  const signed = await rpc.signFinalizePreparedWithdrawalPsbt({
    psbt: withdrawal.unsigned_psbt,
    inputs,
    destinationScriptPubKey: destination.scriptPubKey,
    amountSatoshis: Number(withdrawal.amount_satoshis),
    expectedFeeSatoshis: Number(withdrawal.draft_fee_satoshis)
  });
  const encrypted = await encryptRawTransaction(signed.rawTransactionHex);
  const saved = await sql`
    UPDATE bitcoin_mainnet_withdrawals
    SET status='signed',
        payout_txid=${signed.txid},
        raw_transaction_hash=${signed.rawTransactionHash},
        signed_raw_tx_ciphertext=${encrypted.ciphertext},
        signed_raw_tx_nonce=${encrypted.nonce},
        signed_raw_tx_tag=${encrypted.tag},
        signed_at=now(),updated_at=now()
    WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
      AND status='signing'
    RETURNING id
  `;
  if (!saved.length) throw new Error("withdrawal lease was lost before signed transaction persistence");
  await sql`
    INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
    VALUES (${withdrawal.id},'transaction_signed','system',
      ${sql.json({ txid: signed.txid, rawTransactionHash: signed.rawTransactionHash, inputCount: signed.inputCount })})
  `;
}

async function markCanonicalBroadcasting(sql, withdrawal) {
  const changed = await sql`
    UPDATE multichain_withdrawal_requests
    SET status='broadcasting'
    WHERE id=${withdrawal.unified_request_id} AND status='approved'
    RETURNING id
  `;
  if (changed.length) return;
  const rows = await sql`
    SELECT status FROM multichain_withdrawal_requests WHERE id=${withdrawal.unified_request_id}
  `;
  if (!rows.length || !['broadcasting','broadcast_unknown'].includes(rows[0].status)) {
    throw new Error("canonical withdrawal is not eligible for Bitcoin Mainnet broadcast");
  }
}

async function markCanonicalBroadcastUnknown(sql, withdrawal) {
  await sql`
    UPDATE multichain_withdrawal_requests
    SET status='broadcast_unknown',
        broadcast_resolution='unknown',
        broadcast_resolution_ref=${"bitcoin-core-ambiguous:" + withdrawal.id}
    WHERE id=${withdrawal.unified_request_id} AND status='broadcasting'
  `;
}

export async function settleBitcoinMainnetWithdrawalBroadcast(sql, withdrawal, txid) {
  await sql.begin(async tx => {
    const rows = await tx`
      SELECT id,status,user_id::text,unified_request_id::text,amount_satoshis::text,
        network_fee_satoshis::text,ledger_reservation_journal_id::text
      FROM bitcoin_mainnet_withdrawals
      WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
      FOR UPDATE
    `;
    if (!rows.length) throw new Error("withdrawal lease was lost before broadcast settlement");
    if (rows[0].status === "broadcast" || rows[0].status === "confirmed") return;
    if (rows[0].status !== "signed") throw new Error("withdrawal is not in signed state");

    const canonical = await tx`
      SELECT id::text,status,asset_id,network_id,amount_base_units::text,fee_base_units::text,
        ledger_journal_id::text
      FROM multichain_withdrawal_requests
      WHERE id=${rows[0].unified_request_id} FOR UPDATE
    `;
    if (!canonical.length || !["broadcasting","broadcast_unknown"].includes(canonical[0].status) ||
        canonical[0].asset_id !== "btc-native" || canonical[0].network_id !== "bitcoin-mainnet" ||
        canonical[0].ledger_journal_id !== rows[0].ledger_reservation_journal_id) {
      throw new Error("canonical approved withdrawal or original ledger reservation changed before settlement");
    }

    const locked = await tx`
      SELECT id FROM ledger_accounts
      WHERE owner_user_id=${rows[0].user_id} AND asset_id='btc-native'
        AND account_type='user_locked' FOR UPDATE
    `;
    const available = await tx`
      SELECT id FROM ledger_accounts
      WHERE owner_user_id=${rows[0].user_id} AND asset_id='btc-native'
        AND account_type='user_available' FOR UPDATE
    `;
    if (!locked.length || !available.length) throw new Error("BTC-native user ledger accounts are missing");
    await tx`
      INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
      VALUES (NULL,'btc-native','clearing')
      ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING
    `;
    const clearing = await tx`
      SELECT id FROM ledger_accounts
      WHERE owner_user_id IS NULL AND asset_id='btc-native' AND account_type='clearing' FOR UPDATE
    `;
    if (!clearing.length) throw new Error("BTC-native clearing ledger account is missing");

    const amount = BigInt(rows[0].amount_satoshis);
    const actualFee = BigInt(rows[0].network_fee_satoshis);
    const reservedFee = BigInt(canonical[0].fee_base_units);
    if (actualFee > reservedFee) throw new Error("actual Bitcoin fee exceeds the amount reserved by the canonical request");
    const lockedTotal = amount + reservedFee;
    const actualTotal = amount + actualFee;
    const feeRefund = lockedTotal - actualTotal;
    const journalId = crypto.randomUUID();

    await tx`
      INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES (${journalId},'bitcoin_mainnet_withdrawal_settlement',${withdrawal.id},'pending')
    `;
    await tx`
      INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES
        (${crypto.randomUUID()},${journalId},${locked[0].id},'btc-native',${(-lockedTotal).toString()}),
        (${crypto.randomUUID()},${journalId},${clearing[0].id},'btc-native',${actualTotal.toString()})
    `;
    if (feeRefund > 0n) {
      await tx`
        INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
        VALUES (${crypto.randomUUID()},${journalId},${available[0].id},'btc-native',${feeRefund.toString()})
      `;
    }
    await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
    await tx`
      UPDATE bitcoin_mainnet_withdrawals
      SET status='broadcast',payout_txid=${txid},broadcast_at=now(),updated_at=now()
      WHERE id=${withdrawal.id}
    `;
    await tx`
      UPDATE multichain_withdrawal_requests
      SET status='broadcast',txid=${txid},confirmations=0,
          broadcast_resolution='accepted',
          broadcast_resolution_ref=${"bitcoin-core:" + txid}
      WHERE id=${rows[0].unified_request_id} AND status IN ('broadcasting','broadcast_unknown')
    `;
    await tx`
      INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
      VALUES (${withdrawal.id},'broadcast','system',
        ${tx.json({ txid, settlementJournalId: journalId, reusedReservationJournalId: rows[0].ledger_reservation_journal_id, feeRefundSatoshis: feeRefund.toString() })})
    `;
  });
}

export async function updateBitcoinMainnetWithdrawalConfirmations(sql, rpc, withdrawal) {
  if (!withdrawal.payout_txid) throw new Error("broadcast withdrawal is missing its TXID");
  const tx = await rpc.call("gettransaction", [withdrawal.payout_txid, true], { wallet: true });
  const confirmations = Number(tx?.confirmations);
  if (!Number.isSafeInteger(confirmations)) {
    throw Object.assign(new Error("Bitcoin Core returned invalid withdrawal confirmation data"), { status: 503 });
  }
  await sql.begin(async dbtx => {
    const rows = await dbtx`
      SELECT status,required_confirmations,confirmations,unified_request_id::text FROM bitcoin_mainnet_withdrawals
      WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
      FOR UPDATE
    `;
    if (!rows.length || !['broadcast','confirmed'].includes(rows[0].status)) return;
    if (confirmations < 0) {
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
        SET status='quarantined'
        WHERE withdrawal_id=${withdrawal.id} AND status IN ('reserved','spent')
      `;
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawals
        SET status='manual_review',confirmations=0,updated_at=now(),
            failure_code='bitcoin_transaction_conflicted_or_reorged',
            failure_detail='Bitcoin Core reports the broadcast transaction as conflicted; manual reconciliation is required.'
        WHERE id=${withdrawal.id}
      `;
      await dbtx`
        UPDATE multichain_withdrawal_requests
        SET status='manual_review',confirmations=0,
            review_note='Bitcoin Core reports the payout as conflicted or reorged; manual reconciliation is required.'
        WHERE id=${rows[0].unified_request_id} AND status IN ('broadcast','confirmed')
      `;
      await dbtx`
        INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
        VALUES (${withdrawal.id},'manual_review','system',${dbtx.json({ txid: withdrawal.payout_txid, reason: "conflicted-or-reorged" })})
      `;
      return;
    }
    if (rows[0].status === 'confirmed' && confirmations >= rows[0].required_confirmations) {
      if (confirmations !== rows[0].confirmations) {
        await dbtx`
          UPDATE bitcoin_mainnet_withdrawals
          SET confirmations=${confirmations},updated_at=now()
          WHERE id=${withdrawal.id}
        `;
        await dbtx`
          UPDATE multichain_withdrawal_requests SET confirmations=${confirmations}
          WHERE id=${rows[0].unified_request_id} AND status='confirmed'
        `;
        await dbtx`
          INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
          VALUES (${withdrawal.id},'confirmation_update','system',${dbtx.json({ txid: withdrawal.payout_txid, confirmations, finalityMaintained: true })})
        `;
      }
      return;
    }
    if (rows[0].status === 'confirmed' && confirmations < rows[0].required_confirmations) {
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
        SET status='quarantined'
        WHERE withdrawal_id=${withdrawal.id} AND status='spent'
      `;
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawals
        SET status='manual_review',confirmations=${confirmations},updated_at=now(),
            failure_code='bitcoin_confirmation_reorg',
            failure_detail='Confirmation depth fell below the finality threshold after confirmation.'
        WHERE id=${withdrawal.id}
      `;
      await dbtx`
        UPDATE multichain_withdrawal_requests
        SET status='manual_review',confirmations=${confirmations},
            review_note='Confirmation depth fell below finality after confirmation; manual reconciliation is required.'
        WHERE id=${rows[0].unified_request_id} AND status='confirmed'
      `;
      await dbtx`
        INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
        VALUES (${withdrawal.id},'manual_review','system',${dbtx.json({ txid: withdrawal.payout_txid, confirmations, reason: "confirmation-reorg" })})
      `;
      return;
    }
    if (confirmations >= rows[0].required_confirmations) {
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
        SET status='spent',spent_by_txid=${withdrawal.payout_txid}
        WHERE withdrawal_id=${withdrawal.id} AND status='reserved'
      `;
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawals
        SET status='confirmed',confirmations=${confirmations},confirmed_at=now(),updated_at=now()
        WHERE id=${withdrawal.id}
      `;
      await dbtx`
        UPDATE multichain_withdrawal_requests
        SET status='confirmed',confirmations=${confirmations}
        WHERE id=${rows[0].unified_request_id} AND status='broadcast'
      `;
      await dbtx`
        INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
        VALUES (${withdrawal.id},'confirmed','system',${dbtx.json({ txid: withdrawal.payout_txid, confirmations })})
      `;
    } else if (confirmations !== rows[0].confirmations) {
      await dbtx`
        UPDATE bitcoin_mainnet_withdrawals
        SET confirmations=${confirmations},updated_at=now()
        WHERE id=${withdrawal.id}
      `;
      await dbtx`
        UPDATE multichain_withdrawal_requests
        SET confirmations=${confirmations}
        WHERE id=${rows[0].unified_request_id} AND status='broadcast'
      `;
      await dbtx`
        INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
        VALUES (${withdrawal.id},'confirmation_update','system',${dbtx.json({ txid: withdrawal.payout_txid, confirmations })})
      `;
    }
  });
}

export async function processBitcoinMainnetWithdrawalOnce({ sql = database(), rpc = BitcoinMainnetWalletRpc.fromEnvironment() } = {}) {
  if (Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED !== "true") {
    return { processed: false, reason: "worker-disabled" };
  }
  // Require the encryption key before claiming work; the worker must never
  // sign a transaction it cannot persist for crash-safe rebroadcast.
  encryptionKey();
  const withdrawal = await claimOne(sql);
  if (!withdrawal) return { processed: false, reason: "queue-empty" };
  try {
    if (withdrawal.status === "requested") {
      await renewLease(sql,withdrawal);
      const fee = await rpc.estimateFeeRateSatPerVbyte(6);
      await renewLease(sql,withdrawal);
      const walletRows = await rpc.listSpendableUtxos({ minConfirmations: 6 });
      const verifiedRows = await sql`
        SELECT u.txid,u.output_index,u.amount_satoshis::text,u.script_pub_key
        FROM bitcoin_mainnet_reserve_utxos u
        JOIN bitcoin_mainnet_reserve_addresses a ON a.id=u.reserve_address_id AND a.status='active'
        WHERE u.status='confirmed_unspent' AND u.proof_verified=true
          AND u.confirmations >= 6 AND u.spent_by_txid IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM bitcoin_mainnet_withdrawal_utxo_reservations r
            WHERE r.utxo_txid=u.txid AND r.utxo_output_index=u.output_index
              AND r.status IN ('reserved','quarantined')
          )
      `;
      const chosen = chooseInputs(walletRows,verifiedRows,withdrawal.amount_satoshis,fee.satPerVbyte);
      await renewLease(sql,withdrawal);
      const draft = await rpc.createWithdrawalPsbtDraft({
        inputs: chosen.inputs,
        destinationAddress: withdrawal.destination_address,
        amountSatoshis: Number(withdrawal.amount_satoshis),
        feeRateSatPerVbyte: fee.satPerVbyte
      });
      if (BigInt(chosen.totalSatoshis) < BigInt(withdrawal.amount_satoshis) + BigInt(draft.feeSatoshis)) {
        throw new Error("wallet PSBT fee quote exceeds the selected verified UTXO value");
      }
      await reserveDraft(sql,withdrawal,draft,chosen.inputs);
      await renewLease(sql,withdrawal);
      await rpc.lockReservedUtxos(chosen.inputs);
      withdrawal.status = "reserved";
      withdrawal.unsigned_psbt = draft.psbt;
      withdrawal.draft_inputs = chosen.inputs;
      withdrawal.draft_fee_satoshis = String(draft.feeSatoshis);
      withdrawal.network_fee_satoshis = String(draft.feeSatoshis);
    }
    if (["reserved","signing"].includes(withdrawal.status)) {
      if (!withdrawal.unsigned_psbt) {
        const fresh = await sql`
          SELECT unsigned_psbt,draft_inputs,draft_fee_satoshis::text,network_fee_satoshis::text
          FROM bitcoin_mainnet_withdrawals WHERE id=${withdrawal.id}
        `;
        Object.assign(withdrawal,fresh[0] || {});
      }
      await renewLease(sql,withdrawal);
      await rpc.lockReservedUtxos(withdrawal.draft_inputs);
      await signAndPersist(sql,rpc,withdrawal);
      withdrawal.status = "signed";
      const signedRow = await sql`
        SELECT signed_raw_tx_ciphertext,signed_raw_tx_nonce,signed_raw_tx_tag,payout_txid
        FROM bitcoin_mainnet_withdrawals WHERE id=${withdrawal.id}
      `;
      Object.assign(withdrawal,signedRow[0]);
    }
    if (withdrawal.status === "signed") {
      if (!isBitcoinMainnetBroadcastEnabled()) {
        return { processed: false, reason: "broadcast-disabled", withdrawalId: withdrawal.id };
      }
      await renewLease(sql,withdrawal);
      const raw = await decryptRawTransaction(withdrawal);
      await markCanonicalBroadcasting(sql,withdrawal);
      let broadcast;
      try {
        broadcast = await rpc.broadcastFinalizedTransaction(raw);
      } catch (error) {
        // A timeout or transport error is ambiguous: keep the user's funds locked
        // and require a deterministic retry/lookup of the same signed transaction.
        await markCanonicalBroadcastUnknown(sql,withdrawal);
        throw error;
      }
      if (!broadcast?.txid || broadcast.txid !== withdrawal.payout_txid) {
        await markCanonicalBroadcastUnknown(sql,withdrawal);
        throw new Error("Bitcoin Core broadcast TXID did not match the persisted signed transaction");
      }
      await settleBitcoinMainnetWithdrawalBroadcast(sql,withdrawal,broadcast.txid);
      return { processed: true, withdrawalId: withdrawal.id, status: "broadcast", txid: broadcast.txid };
    }
    if (["broadcast","confirmed"].includes(withdrawal.status)) {
      await renewLease(sql,withdrawal);
      await updateBitcoinMainnetWithdrawalConfirmations(sql,rpc,withdrawal);
      return { processed: true, withdrawalId: withdrawal.id, status: "confirmation-checked" };
    }
    return { processed: true, withdrawalId: withdrawal.id, status: withdrawal.status };
  } finally {
    await sql`
      UPDATE bitcoin_mainnet_withdrawals
      SET worker_lease_token=NULL,worker_lease_until=NULL,updated_at=now()
      WHERE id=${withdrawal.id} AND worker_lease_token=${withdrawal.leaseToken}
    `;
  }
}

export async function startBitcoinMainnetWithdrawalWorker() {
  if (Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED !== "true") return;
  const sql = database();
  const rpc = BitcoinMainnetWalletRpc.fromEnvironment();
  await rpc.readiness();
  // A single in-process loop; database leases coordinate multiple instances.
  while (Bun.env.BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED === "true") {
    try {
      const result = await processBitcoinMainnetWithdrawalOnce({ sql, rpc });
      if (!result.processed) await Bun.sleep(3000);
    } catch (error) {
      console.error("Bitcoin Mainnet withdrawal worker paused:", error?.message || String(error));
      await Bun.sleep(5000);
    }
  }
  await sql.end({ timeout: 5 });
}
