-- Finalize the locked user liability only after canonical Mainnet confirmation.
-- Release is allowed only before any signed transaction exists; ambiguous broadcasts
-- must remain locked until the TXID is reconciled with Bitcoin Core.
BEGIN;

CREATE OR REPLACE FUNCTION settle_bitcoin_mainnet_withdrawal(
  p_withdrawal_id uuid
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
  locked_account uuid;
  clearing_account uuid;
  fee_account uuid;
  journal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR w.network_id <> 'bitcoin-mainnet' OR w.asset_id <> 'btc-native'
     OR w.status <> 'confirmed' THEN
    RAISE EXCEPTION 'withdrawal must be canonically confirmed on Bitcoin Mainnet before settlement';
  END IF;

  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE withdrawal_id=w.id FOR UPDATE;
  IF NOT FOUND OR e.status <> 'confirmed' OR e.confirmations < 6
     OR e.observed_txid IS NULL OR e.expected_txid <> e.observed_txid
     OR e.block_hash IS NULL OR e.block_height IS NULL THEN
    RAISE EXCEPTION 'confirmed execution evidence is incomplete or below six confirmations';
  END IF;

  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id=w.asset_id AND account_type='user_locked'
   FOR UPDATE;
  SELECT id INTO clearing_account FROM ledger_accounts
   WHERE owner_user_id IS NULL AND asset_id=w.asset_id AND account_type='clearing'
   FOR UPDATE;
  IF locked_account IS NULL OR clearing_account IS NULL THEN
    RAISE EXCEPTION 'locked BTC or system clearing ledger account is missing';
  END IF;

  SELECT id INTO journal_id FROM ledger_journals
   WHERE reference_type='bitcoin_mainnet_withdrawal_settlement'
     AND reference_id=w.id;
  IF journal_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM ledger_journals WHERE id=journal_id AND status='posted') THEN
      RAISE EXCEPTION 'existing withdrawal settlement journal is not posted';
    END IF;
    RETURN journal_id;
  END IF;
  journal_id := gen_random_uuid();

  IF w.fee_base_units > 0 THEN
    SELECT id INTO fee_account FROM ledger_accounts
     WHERE owner_user_id IS NULL AND asset_id=w.asset_id AND account_type='fee_revenue'
     FOR UPDATE;
    IF fee_account IS NULL THEN RAISE EXCEPTION 'BTC fee revenue ledger account is missing'; END IF;
  END IF;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'bitcoin_mainnet_withdrawal_settlement',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES(gen_random_uuid(),journal_id,locked_account,w.asset_id,-(w.amount_base_units+w.fee_base_units)),
        (gen_random_uuid(),journal_id,clearing_account,w.asset_id,w.amount_base_units);
  IF w.fee_base_units > 0 THEN
    INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
    VALUES(gen_random_uuid(),journal_id,fee_account,w.asset_id,w.fee_base_units);
  END IF;
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_settled','completed',
    jsonb_build_object('txid',e.observed_txid,'confirmations',e.confirmations,
      'amount_satoshis',w.amount_base_units,'fee_satoshis',w.fee_base_units,
      'ledger_journal_id',journal_id));
  RETURN journal_id;
END;
$$;

CREATE OR REPLACE FUNCTION release_bitcoin_mainnet_withdrawal_reservation(
  p_withdrawal_id uuid,
  p_reason text
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
  available_account uuid;
  locked_account uuid;
  journal_id uuid := gen_random_uuid();
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 8 THEN
    RAISE EXCEPTION 'a meaningful release reason is required';
  END IF;
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR w.network_id <> 'bitcoin-mainnet' OR w.asset_id <> 'btc-native'
     OR w.status NOT IN ('rejected','cancelled','failed') THEN
    RAISE EXCEPTION 'only terminal non-broadcast Mainnet withdrawals may release reservations';
  END IF;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE withdrawal_id=w.id FOR UPDATE;
  IF NOT FOUND OR e.status NOT IN ('approved','failed') OR e.signed_raw_tx_hex IS NOT NULL
     OR e.expected_txid IS NOT NULL OR e.observed_txid IS NOT NULL THEN
    RAISE EXCEPTION 'cannot release funds after signing or when broadcast status is ambiguous';
  END IF;

  SELECT id INTO journal_id FROM ledger_journals
   WHERE reference_type='bitcoin_mainnet_withdrawal_release'
     AND reference_id=w.id;
  IF journal_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM ledger_journals WHERE id=journal_id AND status='posted') THEN
      RAISE EXCEPTION 'existing withdrawal release journal is not posted';
    END IF;
    RETURN journal_id;
  END IF;

  SELECT id INTO available_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id=w.asset_id AND account_type='user_available'
   FOR UPDATE;
  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id=w.asset_id AND account_type='user_locked'
   FOR UPDATE;
  IF available_account IS NULL OR locked_account IS NULL THEN
    RAISE EXCEPTION 'user BTC available/locked ledger accounts are missing';
  END IF;
  journal_id := gen_random_uuid();
  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'bitcoin_mainnet_withdrawal_release',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES(gen_random_uuid(),journal_id,locked_account,w.asset_id,-(w.amount_base_units+w.fee_base_units)),
        (gen_random_uuid(),journal_id,available_account,w.asset_id,w.amount_base_units+w.fee_base_units);
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
  UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
   SET status='released',updated_at=now()
   WHERE withdrawal_id=w.id AND status='reserved';
  UPDATE bitcoin_mainnet_withdrawal_executions
   SET status='failed',updated_at=now() WHERE withdrawal_id=w.id AND status IN ('approved','failed');
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_reservation_released','completed',
    jsonb_build_object('reason',trim(p_reason),'ledger_journal_id',journal_id));
  RETURN journal_id;
END;
$$;

COMMIT;
