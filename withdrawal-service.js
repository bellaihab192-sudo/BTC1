import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
let sql;
const MAX_AMOUNT = 10n ** 78n - 1n;
const TERMINAL = new Set(["broadcast","confirmed","rejected","cancelled","failed"]);

function db() {
  if (!DATABASE_URL) throw Object.assign(new Error("DATABASE_URL is not configured"), { status: 503 });
  if (!sql) sql = postgres(DATABASE_URL, { max: 5, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

function integerUnits(value, field, allowZero = false) {
  const s = String(value ?? "");
  if (!/^(?:0|[1-9][0-9]*)$/.test(s)) throw Object.assign(new Error("invalid " + field), { status: 400 });
  const n = BigInt(s);
  if (n > MAX_AMOUNT || (allowZero ? n < 0n : n <= 0n))
    throw Object.assign(new Error("invalid " + field), { status: 400 });
  return n;
}

export function validateWithdrawalRequest(input) {
  if (!input?.userId || !input?.assetId || !input?.networkId)
    throw Object.assign(new Error("authenticated user, asset, and network are required"), { status: 400 });
  if (input.assetId !== "btc-native" || input.networkId !== "btc-native")
    throw Object.assign(new Error("withdrawal adapter is not implemented for this network"), { status: 503 });
  if (typeof input.destinationAddress !== "string" ||
      !/^btc[0-9a-f]{64}$/.test(input.destinationAddress))
    throw Object.assign(new Error("invalid BTC native destination address"), { status: 400 });
  if (input.destinationTag != null && (typeof input.destinationTag !== "string" || input.destinationTag.length > 128))
    throw Object.assign(new Error("invalid destination tag"), { status: 400 });
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length < 8 || input.idempotencyKey.length > 128)
    throw Object.assign(new Error("Idempotency-Key header required"), { status: 400 });
  const amount = integerUnits(input.amountBaseUnits, "amount");
  const fee = integerUnits(input.feeBaseUnits ?? "0", "fee", true);
  if (amount + fee > MAX_AMOUNT) throw Object.assign(new Error("amount plus fee exceeds supported range"), { status: 400 });
  return { amount, fee };
}

async function getAccount(tx, userId, assetId, accountType) {
  await tx`
    INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
    VALUES (${userId},${assetId},${accountType})
    ON CONFLICT (owner_user_id,asset_id,account_type)
      WHERE owner_user_id IS NOT NULL DO NOTHING
  `;
  const rows = await tx`
    SELECT id FROM ledger_accounts
    WHERE owner_user_id=${userId} AND asset_id=${assetId} AND account_type=${accountType}
    FOR UPDATE
  `;
  if (!rows[0]) throw Object.assign(new Error("ledger account unavailable"), { status: 503 });
  return rows[0].id;
}

async function postJournal(tx, referenceType, referenceId, postings) {
  const journalId = crypto.randomUUID();
  await tx`INSERT INTO ledger_journals(id,reference_type,reference_id,status)
    VALUES (${journalId},${referenceType},${referenceId},'pending')`;
  for (const p of postings) {
    if (p.amount === 0n) continue;
    await tx`INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES (${crypto.randomUUID()},${journalId},${p.accountId},${p.assetId},${p.amount.toString()})`;
  }
  await tx`UPDATE ledger_journals SET status='posted' WHERE id=${journalId}`;
  return journalId;
}

async function currentBalance(tx, accountId, assetId) {
  const rows = await tx`SELECT COALESCE(SUM(amount_base_units),0)::text AS balance
    FROM ledger_postings WHERE account_id=${accountId} AND asset_key=${assetId}`;
  return BigInt(rows[0].balance);
}

export async function createWithdrawalRequest(input) {
  const { amount, fee } = validateWithdrawalRequest(input);
  const total = amount + fee;
  const client = db();
  return client.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"withdrawal:" + input.userId + ":" + input.idempotencyKey}))`;
    const prior = await tx`
      SELECT id::text,asset_id,network_id,destination_address,destination_tag,
        amount_base_units::text,fee_base_units::text,status,txid,created_at
      FROM multichain_withdrawal_requests
      WHERE user_id=${input.userId} AND idempotency_key=${input.idempotencyKey}
      FOR UPDATE
    `;
    if (prior[0]) {
      const p = prior[0];
      const same = p.asset_id === input.assetId && p.network_id === input.networkId &&
        p.destination_address === input.destinationAddress && p.destination_tag === (input.destinationTag ?? null) &&
        p.amount_base_units === amount.toString() && p.fee_base_units === fee.toString();
      if (!same) throw Object.assign(new Error("idempotency key reused with different withdrawal details"), { status: 409 });
      return { withdrawal: p, replayed: true };
    }

    const config = await tx`
      SELECT a.id AS asset_id,n.id AS network_id,a.withdrawal_enabled AS asset_enabled,
        n.withdrawal_enabled AS network_enabled,n.family,n.chain_id
      FROM exchange_assets a JOIN exchange_networks n ON n.native_asset_id=a.id
      WHERE a.id=${input.assetId} AND n.id=${input.networkId}
      FOR UPDATE OF a,n
    `;
    if (!config[0] || config[0].family !== "bitcoin" || config[0].asset_id !== "btc-native" ||
        config[0].network_id !== "btc-native" || !config[0].asset_enabled || !config[0].network_enabled)
      throw Object.assign(new Error("BTC native withdrawals are disabled until network and custody release checks pass"), { status: 503 });

    const availableId = await getAccount(tx,input.userId,input.assetId,"user_available");
    const lockedId = await getAccount(tx,input.userId,input.assetId,"user_locked");
    const balance = await currentBalance(tx,availableId,input.assetId);
    if (balance < total) throw Object.assign(new Error("insufficient available balance"), { status: 409 });

    const rows = await tx`
      INSERT INTO multichain_withdrawal_requests
        (user_id,asset_id,network_id,destination_address,destination_tag,
         amount_base_units,fee_base_units,status,idempotency_key)
      VALUES (${input.userId},${input.assetId},${input.networkId},${input.destinationAddress},
        ${input.destinationTag ?? null},${amount.toString()},${fee.toString()},'requested',${input.idempotencyKey})
      RETURNING id::text,asset_id,network_id,destination_address,destination_tag,
        amount_base_units::text,fee_base_units::text,status,txid,created_at
    `;
    const withdrawal = rows[0];
    const journalId = await postJournal(tx,"multichain_withdrawal_reserve",withdrawal.id,[
      { accountId: availableId, assetId: input.assetId, amount: -total },
      { accountId: lockedId, assetId: input.assetId, amount: total }
    ]);
    await tx`UPDATE multichain_withdrawal_requests SET ledger_journal_id=${journalId},updated_at=now()
      WHERE id=${withdrawal.id}`;
    await tx`INSERT INTO custody_audit_events(actor_user_id,subject_type,subject_id,action,outcome,details)
      VALUES (${input.userId},'withdrawal',${withdrawal.id},'reserve', 'accepted',
        ${tx.json({ assetId:input.assetId,networkId:input.networkId,amountBaseUnits:amount.toString(),feeBaseUnits:fee.toString() })})`;
    return { withdrawal: { ...withdrawal, ledger_journal_id: journalId }, replayed: false };
  });
}

/**
 * Release only a request that is provably not in the signing/broadcast path.
 * Broadcasting and broadcast requests require chain reconciliation; never auto-refund them.
 */
export async function releaseWithdrawalReservation({ userId, withdrawalId, reason = "cancelled" }) {
  if (!userId || !withdrawalId || !["cancelled","rejected","failed"].includes(reason))
    throw Object.assign(new Error("invalid withdrawal release request"), { status: 400 });
  const client = db();
  return client.begin(async tx => {
    const rows = await tx`
      SELECT id::text,user_id::text,asset_id,network_id,amount_base_units::text,fee_base_units::text,
        status,ledger_journal_id::text
      FROM multichain_withdrawal_requests
      WHERE id=${withdrawalId} AND user_id=${userId}
      FOR UPDATE
    `;
    const w = rows[0];
    if (!w) throw Object.assign(new Error("withdrawal not found"), { status: 404 });
    if (TERMINAL.has(w.status)) return { withdrawalId, status: w.status, released: false };
    if (!["requested","reviewing","approved"].includes(w.status))
      throw Object.assign(new Error("withdrawal is in or beyond signing/broadcast; reconcile chain state before release"), { status: 409 });
    if (!w.ledger_journal_id)
      throw Object.assign(new Error("withdrawal has no reservation journal; manual review required"), { status: 409 });

    const availableId = await getAccount(tx,userId,w.asset_id,"user_available");
    const lockedId = await getAccount(tx,userId,w.asset_id,"user_locked");
    const total = BigInt(w.amount_base_units) + BigInt(w.fee_base_units);
    const reservation = await tx`
      SELECT j.status, count(p.id)::int AS posting_count,
        coalesce(sum(p.amount_base_units) FILTER (
          WHERE p.account_id=${lockedId} AND p.asset_key=${w.asset_id}),0)::text AS locked_delta,
        coalesce(sum(p.amount_base_units) FILTER (
          WHERE p.account_id=${availableId} AND p.asset_key=${w.asset_id}),0)::text AS available_delta,
        count(*) FILTER (WHERE p.asset_key<>${w.asset_id})::int AS other_asset_postings
      FROM ledger_journals j LEFT JOIN ledger_postings p ON p.journal_id=j.id
      WHERE j.id=${w.ledger_journal_id}
      GROUP BY j.id
    `;
    if (!reservation[0] || reservation[0].status !== "posted" ||
        reservation[0].posting_count !== 2 ||
        BigInt(reservation[0].locked_delta) !== total ||
        BigInt(reservation[0].available_delta) !== -total ||
        reservation[0].other_asset_postings !== 0)
      throw Object.assign(new Error("reservation journal does not match this withdrawal; manual reconciliation required"), { status: 409 });
    const lockedBalance = await currentBalance(tx,lockedId,w.asset_id);
    if (lockedBalance < total)
      throw Object.assign(new Error("locked balance does not cover reservation; manual reconciliation required"), { status: 409 });

    await postJournal(tx,"multichain_withdrawal_release",withdrawalId,[
      { accountId: lockedId, assetId: w.asset_id, amount: -total },
      { accountId: availableId, assetId: w.asset_id, amount: total }
    ]);
    await tx`UPDATE multichain_withdrawal_requests SET status=${reason},updated_at=now()
      WHERE id=${withdrawalId}`;
    await tx`INSERT INTO custody_audit_events(actor_user_id,subject_type,subject_id,action,outcome,details)
      VALUES (${userId},'withdrawal',${withdrawalId},'release_reservation','completed',${tx.json({reason})})`;
    return { withdrawalId, status: reason, released: true, amountBaseUnits: total.toString() };
  });
}
