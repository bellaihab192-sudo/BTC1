import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
let sql;

function db() {
  if (!DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  if (!sql) sql = postgres(DATABASE_URL, { max: 3, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

function uuid() { return crypto.randomUUID(); }

async function recordPlatformDepositObservation(tx, observation) {
  // Reorg events may omit the output script; reconcile them by the stable
  // outpoint identity if it was already recorded.
  if (observation.state === "reorged") {
    const existing = await tx`
      SELECT id FROM platform_chain_deposits
      WHERE network_id='bitcoin-mainnet' AND txid=${observation.txid}
        AND output_index=${observation.vout}
      FOR UPDATE
    `;
    if (existing[0]) {
      await tx`
        UPDATE platform_chain_deposits
        SET state='reorged', status='reorged', confirmations=0,
            proof_verified=FALSE, last_observed_at=${new Date(observation.observed_at)},
            updated_at=now()
        WHERE id=${existing[0].id}
      `;
      return true;
    }
  }

  if (!observation.script_pub_key) return false;
  const addresses = await tx`
    SELECT p.id, n.confirmations_required
    FROM platform_deposit_addresses p
    JOIN exchange_networks n ON n.id=p.network_id
    JOIN exchange_assets a ON a.id=p.asset_id
    WHERE p.network_id='bitcoin-mainnet' AND p.asset_id='bitcoin-mainnet'
      AND p.status='active' AND n.id='bitcoin-mainnet' AND a.id='bitcoin-mainnet'
      AND lower(p.script_pub_key)=lower(${observation.script_pub_key})
    LIMIT 1
    FOR UPDATE OF p
  `;
  if (!addresses[0]) return false;

  const address = addresses[0];
  const confirmed = observation.state === "confirmed_observation" &&
    observation.proof_verified === true &&
    observation.confirmations >= Number(address.confirmations_required);
  const status = observation.state === "reorged" ? "reorged" :
    confirmed ? "confirmed_unassigned" :
    observation.confirmations > 0 ? "confirming" : "detected";
  const observedAt = new Date(observation.observed_at);

  await tx`
    INSERT INTO platform_chain_deposits
      (network_id, asset_id, platform_deposit_address_id, txid, output_index,
       amount_satoshis, state, confirmations, block_hash, block_height,
       proof_verified, status, first_observed_at, last_observed_at)
    VALUES
      ('bitcoin-mainnet', 'bitcoin-mainnet', ${address.id}, ${observation.txid},
       ${observation.vout}, ${observation.amount_satoshis ?? null},
       ${observation.state}, ${observation.confirmations},
       ${observation.block_hash || null}, ${observation.block_height ?? null},
       ${observation.proof_verified}, ${status}, ${observedAt}, ${observedAt})
    ON CONFLICT (network_id, txid, output_index) DO UPDATE SET
      amount_satoshis=COALESCE(EXCLUDED.amount_satoshis, platform_chain_deposits.amount_satoshis),
      state=EXCLUDED.state,
      confirmations=EXCLUDED.confirmations,
      block_hash=COALESCE(EXCLUDED.block_hash, platform_chain_deposits.block_hash),
      block_height=COALESCE(EXCLUDED.block_height, platform_chain_deposits.block_height),
      proof_verified=EXCLUDED.proof_verified,
      status=EXCLUDED.status,
      last_observed_at=EXCLUDED.last_observed_at,
      updated_at=now()
    WHERE EXCLUDED.last_observed_at >= platform_chain_deposits.last_observed_at
  `;
  return true;
}

async function ensureUserAvailableAccount(tx, userId) {
  await tx`
    INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
    VALUES (${userId}, 'bitcoin-mainnet', 'user_available')
    ON CONFLICT (owner_user_id, asset_id, account_type)
      WHERE owner_user_id IS NOT NULL DO NOTHING
  `;
  const rows = await tx`
    SELECT id FROM ledger_accounts
    WHERE owner_user_id=${userId} AND asset_id='bitcoin-mainnet'
      AND account_type='user_available'
    FOR UPDATE
  `;
  return rows[0].id;
}

async function ensureClearingAccount(tx) {
  await tx`
    INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
    VALUES (NULL, 'bitcoin-mainnet', 'clearing')
    ON CONFLICT (asset_id, account_type)
      WHERE owner_user_id IS NULL DO NOTHING
  `;
  const rows = await tx`
    SELECT id FROM ledger_accounts
    WHERE owner_user_id IS NULL AND asset_id='bitcoin-mainnet'
      AND account_type='clearing'
    FOR UPDATE
  `;
  return rows[0].id;
}

async function postJournal(tx, referenceType, referenceId, postings) {
  const journalId = uuid();
  await tx`
    INSERT INTO ledger_journals (id, reference_type, reference_id, status)
    VALUES (${journalId}, ${referenceType}, ${referenceId}, 'pending')
  `;
  for (const posting of postings) {
    if (BigInt(posting.amount) === 0n) continue;
    await tx`
      INSERT INTO ledger_postings (id, journal_id, account_id, asset_key, amount_base_units)
      VALUES (${uuid()}, ${journalId}, ${posting.accountId},
        'bitcoin-mainnet', ${String(posting.amount)})
    `;
  }
  await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
  return journalId;
}

async function reverseDeposit(tx, deposit) {
  if (deposit.status === "reorged" || deposit.status === "rejected") return false;
  if (deposit.status === "credited") {
    if (!deposit.ledger_journal_id) throw new Error("credited Bitcoin deposit has no ledger journal");
    const original = await tx`
      SELECT account_id::text, asset_key, amount_base_units::text
      FROM ledger_postings WHERE journal_id=${deposit.ledger_journal_id}
      ORDER BY id
    `;
    if (original.length < 2 || original.some(p => p.asset_key !== "bitcoin-mainnet")) {
      throw new Error("credited Bitcoin deposit journal is incomplete or contains an unexpected asset");
    }
    const reversalPostings = original.map(p => ({
      accountId: p.account_id,
      amount: (-BigInt(p.amount_base_units)).toString()
    }));
    await postJournal(tx, "bitcoin_mainnet_deposit_reorg", deposit.id, reversalPostings);
  }
  await tx`
    UPDATE chain_deposits
    SET status='reorged', confirmations=0
    WHERE id=${deposit.id} AND status <> 'reorged'
  `;
  await tx`
    INSERT INTO custody_audit_events
      (subject_type, subject_id, action, outcome, details)
    VALUES ('deposit', ${deposit.id}, 'bitcoin_mainnet_reorg_reconciliation',
      'completed', ${tx.json({txid:deposit.txid, output_index:String(deposit.output_index)})})
  `;
  return true;
}

/**
 * Reconcile mirrored Bitcoin Mainnet observations against customer scripts.
 * The observer must mark a confirmed event proof_verified=true; both the
 * network and asset deposit flags must also be enabled before any ledger credit.
 */
export async function reconcileBitcoinMainnetDepositsOnce() {
  const client = db();
  const candidates = await client`
    SELECT txid, output_index
    FROM bitcoin_mainnet_observations
    WHERE script_pub_key IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM chain_deposits d
         WHERE d.network_id='bitcoin-mainnet'
           AND d.txid=bitcoin_mainnet_observations.txid
           AND d.output_index=bitcoin_mainnet_observations.output_index
       )
    ORDER BY source_observed_at ASC
    LIMIT 1000
  `;
  let examined = 0, discovered = 0, credited = 0, reversed = 0, platformUnassigned = 0, deferred = 0;

  for (const candidate of candidates) {
    const result = await client.begin(async tx => {
      const lockKey = candidate.txid + ":" + candidate.output_index;
      await tx`SELECT pg_advisory_xact_lock(hashtext(${"btc-mainnet-settlement:" + lockKey}))`;
      const observations = await tx`
        SELECT o.*, d.id AS deposit_id, d.user_id AS deposit_user_id,
          d.amount_base_units::text AS deposit_amount,
          d.status AS deposit_status, d.ledger_journal_id,
          d.block_hash AS credited_block_hash
        FROM bitcoin_mainnet_observations o
        LEFT JOIN chain_deposits d
          ON d.network_id='bitcoin-mainnet'
          AND d.txid=o.txid AND d.output_index=o.output_index
        WHERE o.txid=${candidate.txid} AND o.output_index=${candidate.output_index}
        FOR UPDATE OF o
      `;
      const observation = observations[0];
      if (!observation) return "deferred";

      let deposit = observation.deposit_id ? {
        id: observation.deposit_id,
        user_id: observation.deposit_user_id,
        amount_base_units: observation.deposit_amount,
        status: observation.deposit_status,
        ledger_journal_id: observation.ledger_journal_id,
        block_hash: observation.credited_block_hash,
        txid: observation.txid,
        output_index: observation.output_index
      } : null;

      if (observation.state === "reorged") {
        if (!deposit) {
          return await recordPlatformDepositObservation(tx, observation)
            ? "platform_unassigned" : "deferred";
        }
        return await reverseDeposit(tx, deposit) ? "reversed" : "deferred";
      }

      const matches = await tx`
        SELECT a.id AS address_id, a.user_id, a.script_pub_key,
          n.confirmations_required, n.deposit_enabled AS network_deposit_enabled,
          x.deposit_enabled AS asset_deposit_enabled
        FROM user_deposit_addresses a
        JOIN exchange_networks n ON n.id=a.network_id
        JOIN exchange_assets x ON x.id=a.asset_id
        WHERE a.network_id='bitcoin-mainnet' AND a.asset_id='bitcoin-mainnet'
          AND a.status='active' AND lower(a.script_pub_key)=lower(${observation.script_pub_key || ""})
          AND n.id='bitcoin-mainnet' AND x.id='bitcoin-mainnet'
        LIMIT 1
        FOR UPDATE OF a
      `;

      if (!matches[0]) {
        return await recordPlatformDepositObservation(tx, observation)
          ? "platform_unassigned" : "deferred";
      }

      // A temporary observer state (e.g. "confirming" while the next scan
      // refreshes) is not sufficient evidence of a chain reorg. Reverse only
      // on an explicit reorg event, or a newly proof-verified canonical block
      // identity that differs from the block originally credited.
      if (deposit && deposit.status === "credited" &&
          observation.state === "confirmed_observation" &&
          observation.proof_verified === true &&
          deposit.block_hash && observation.block_hash &&
          deposit.block_hash !== observation.block_hash) {
        return await reverseDeposit(tx, deposit) ? "reversed" : "deferred";
      }
      if (deposit && deposit.status === "credited" &&
          (observation.state !== "confirmed_observation" ||
           observation.proof_verified !== true)) {
        return "deferred";
      }

      if (!matches[0] || !observation.amount_satoshis || BigInt(observation.amount_satoshis) <= 0n) {
        return "deferred";
      }
      const match = matches[0];
      const amount = BigInt(observation.amount_satoshis);
      if (deposit && BigInt(deposit.amount_base_units) !== amount) {
        throw new Error("Bitcoin observer amount changed for an existing tx output");
      }

      if (!deposit) {
        const inserted = await tx`
          INSERT INTO chain_deposits
            (user_id, asset_id, network_id, deposit_address_id, txid, output_index,
             amount_base_units, confirmations, required_confirmations, status,
             block_hash, block_height, proof_verified)
          VALUES
            (${match.user_id}, 'bitcoin-mainnet', 'bitcoin-mainnet', ${match.address_id},
             ${observation.txid}, ${observation.output_index}, ${amount.toString()},
             ${observation.confirmations}, ${match.confirmations_required},
             ${observation.state === "confirmed_observation" ? "confirming" : "detected"},
             ${observation.block_hash}, ${observation.block_height}, ${observation.proof_verified})
          ON CONFLICT (network_id, txid, output_index) DO NOTHING
          RETURNING id, user_id, amount_base_units::text, status, ledger_journal_id, block_hash
        `;
        if (!inserted[0]) return "deferred";
        deposit = {
          id: inserted[0].id, user_id: inserted[0].user_id,
          amount_base_units: inserted[0].amount_base_units, status: inserted[0].status,
          ledger_journal_id: inserted[0].ledger_journal_id,
          block_hash: inserted[0].block_hash, txid: observation.txid,
          output_index: observation.output_index
        };
        discovered++;
      }

      if (deposit.status === "reorged" || deposit.status === "rejected") return "deferred";
      if (observation.state !== "confirmed_observation" || observation.proof_verified !== true) {
        await tx`
          UPDATE chain_deposits SET confirmations=${observation.confirmations},
            status=CASE WHEN ${observation.confirmations} > 0 THEN 'confirming' ELSE 'detected' END
          WHERE id=${deposit.id} AND status <> 'credited'
        `;
        return "deferred";
      }

      await tx`
        UPDATE chain_deposits
        SET confirmations=${observation.confirmations}, block_hash=${observation.block_hash},
            block_height=${observation.block_height}, proof_verified=TRUE,
            status=CASE WHEN status='credited' THEN status ELSE 'confirming' END
        WHERE id=${deposit.id}
      `;
      if (deposit.status === "credited") return "deferred";
      if (observation.confirmations < Number(match.confirmations_required) ||
          match.network_deposit_enabled !== true || match.asset_deposit_enabled !== true) {
        return "deferred";
      }

      const availableAccount = await ensureUserAvailableAccount(tx, match.user_id);
      const clearingAccount = await ensureClearingAccount(tx);
      const journalId = await postJournal(tx, "bitcoin_mainnet_deposit_credit", deposit.id, [
        {accountId:availableAccount, amount:amount.toString()},
        {accountId:clearingAccount, amount:(-amount).toString()}
      ]);
      await tx`
        UPDATE chain_deposits
        SET status='credited', ledger_journal_id=${journalId}, finalized_at=now(),
            confirmations=${observation.confirmations}, block_hash=${observation.block_hash},
            block_height=${observation.block_height}, proof_verified=TRUE
        WHERE id=${deposit.id} AND status='confirming' AND ledger_journal_id IS NULL
      `;
      await tx`
        INSERT INTO custody_audit_events
          (subject_type, subject_id, action, outcome, details)
        VALUES ('deposit', ${deposit.id}, 'bitcoin_mainnet_deposit_credit',
          'completed', ${tx.json({txid:observation.txid, output_index:String(observation.output_index),
            amount_satoshis:amount.toString(), block_hash:observation.block_hash,
            block_height:observation.block_height, confirmations:observation.confirmations})})
      `;
      return "credited";
    });

    examined++;
    if (result === "credited") credited++;
    else if (result === "reversed") reversed++;
    else if (result === "platform_unassigned") platformUnassigned++;
    else deferred++;
  }

  return {examined, discovered, credited, reversed, platformUnassigned, deferred};
}
