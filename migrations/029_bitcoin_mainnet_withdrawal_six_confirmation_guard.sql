-- Tighten Bitcoin Mainnet reserve UTXO selection to the network's six-confirmation policy.
-- Keep the separate coinbase-maturity trigger in force; this migration only strengthens
-- the atomic approval selector and does not enable signing or broadcasting.
BEGIN;

CREATE OR REPLACE FUNCTION approve_bitcoin_mainnet_withdrawal(
  p_withdrawal_id uuid,
  p_reviewer_id uuid,
  p_review_note text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  available_account uuid;
  locked_account uuid;
  available_balance numeric(78,0);
  required_sats numeric(78,0);
  selected_sats numeric(78,0) := 0;
  u record;
  journal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w
    FROM multichain_withdrawal_requests
   WHERE id = p_withdrawal_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'withdrawal not found'; END IF;
  IF w.network_id <> 'bitcoin-mainnet' OR w.asset_id <> 'btc-native' THEN
    RAISE EXCEPTION 'withdrawal is not a BTC Bitcoin Mainnet request';
  END IF;
  IF w.status NOT IN ('requested','reviewing') THEN
    RAISE EXCEPTION 'withdrawal is not awaiting approval (status=%)', w.status;
  END IF;
  IF w.reviewed_by IS NOT NULL AND w.reviewed_by <> p_reviewer_id THEN
    RAISE EXCEPTION 'withdrawal already has a different reviewer';
  END IF;

  required_sats := w.amount_base_units + w.fee_base_units;
  SELECT id INTO available_account
    FROM ledger_accounts
   WHERE owner_user_id = w.user_id AND asset_id = w.asset_id
     AND account_type = 'user_available'
   FOR UPDATE;
  SELECT id INTO locked_account
    FROM ledger_accounts
   WHERE owner_user_id = w.user_id AND asset_id = w.asset_id
     AND account_type = 'user_locked'
   FOR UPDATE;
  IF available_account IS NULL OR locked_account IS NULL THEN
    RAISE EXCEPTION 'user BTC available/locked ledger accounts are missing';
  END IF;

  SELECT COALESCE(sum(amount_base_units),0) INTO available_balance
    FROM ledger_postings
   WHERE account_id = available_account AND asset_key = w.asset_id;
  IF available_balance < required_sats THEN
    RAISE EXCEPTION 'insufficient available BTC balance: have %, need %', available_balance, required_sats;
  END IF;

  FOR u IN
    SELECT r.txid, r.output_index, r.amount_satoshis
      FROM bitcoin_mainnet_reserve_utxos r
     WHERE r.status = 'confirmed_unspent'
       AND r.proof_verified = true
       AND r.confirmations >= 6
       AND r.spent_by_txid IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM bitcoin_mainnet_withdrawal_utxo_reservations x
          WHERE x.txid = r.txid AND x.output_index = r.output_index
            AND x.status IN ('reserved','spent')
       )
     ORDER BY r.amount_satoshis, r.txid, r.output_index
     FOR UPDATE OF r SKIP LOCKED
  LOOP
    INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
      (withdrawal_id, txid, output_index, amount_satoshis)
    VALUES (w.id, u.txid, u.output_index, u.amount_satoshis);
    selected_sats := selected_sats + u.amount_satoshis;
    EXIT WHEN selected_sats >= required_sats;
  END LOOP;

  IF selected_sats < required_sats THEN
    RAISE EXCEPTION 'insufficient verified unreserved reserve UTXOs: have %, need %', selected_sats, required_sats;
  END IF;

  INSERT INTO ledger_journals(id, reference_type, reference_id, status)
  VALUES (journal_id, 'bitcoin_mainnet_withdrawal_reservation', w.id, 'pending');
  INSERT INTO ledger_postings(id, journal_id, account_id, asset_key, amount_base_units)
  VALUES
    (gen_random_uuid(), journal_id, available_account, w.asset_id, -required_sats),
    (gen_random_uuid(), journal_id, locked_account, w.asset_id, required_sats);
  UPDATE ledger_journals SET status = 'posted' WHERE id = journal_id;

  INSERT INTO bitcoin_mainnet_withdrawal_executions(withdrawal_id, status)
  VALUES (w.id, 'approved')
  ON CONFLICT (withdrawal_id) DO NOTHING;

  UPDATE multichain_withdrawal_requests
     SET status = 'approved',
         reviewed_by = p_reviewer_id,
         review_note = p_review_note,
         ledger_journal_id = journal_id,
         updated_at = now()
   WHERE id = w.id;

  INSERT INTO custody_audit_events(actor_user_id, subject_type, subject_id, action, outcome, details)
  VALUES (p_reviewer_id, 'withdrawal', w.id::text, 'bitcoin_mainnet_atomic_approval',
          'completed',
          jsonb_build_object('asset_id',w.asset_id,'amount_satoshis',w.amount_base_units,
                             'fee_satoshis',w.fee_base_units,'reserved_utxo_satoshis',selected_sats,
                             'ledger_journal_id',journal_id));
  RETURN journal_id;
END;
$$;

COMMIT;
