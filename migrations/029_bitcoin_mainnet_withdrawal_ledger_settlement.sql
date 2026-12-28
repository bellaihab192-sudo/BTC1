-- Finalize and reverse Bitcoin Mainnet withdrawal ledger movements.
-- Uses the existing append-only double-entry ledger. It never mutates postings.
BEGIN;

ALTER TABLE bitcoin_mainnet_withdrawal_executions
  ADD COLUMN IF NOT EXISTS actual_fee_satoshis numeric(78,0)
    CHECK (actual_fee_satoshis IS NULL OR actual_fee_satoshis >= 0),
  ADD COLUMN IF NOT EXISTS settlement_journal_id uuid UNIQUE
    REFERENCES ledger_journals(id),
  ADD COLUMN IF NOT EXISTS reversal_journal_id uuid UNIQUE
    REFERENCES ledger_journals(id);

CREATE OR REPLACE FUNCTION record_bitcoin_mainnet_withdrawal_fee(
  p_withdrawal_id uuid,
  p_actual_fee_satoshis numeric
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_actual_fee_satoshis IS NULL OR p_actual_fee_satoshis < 0
     OR p_actual_fee_satoshis <> trunc(p_actual_fee_satoshis) THEN
    RAISE EXCEPTION 'actual Bitcoin network fee must be a non-negative integer number of satoshis';
  END IF;
  SELECT * INTO w FROM multichain_withdrawal_requests WHERE id=p_withdrawal_id FOR UPDATE;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF w.id IS NULL OR e.withdrawal_id IS NULL OR w.network_id <> 'bitcoin-mainnet' OR w.asset_id <> 'btc-native'
     OR e.status NOT IN ('signed_persisted','broadcast','confirming','confirmed') THEN
    RAISE EXCEPTION 'withdrawal is not in a state that can record a validated transaction fee';
  END IF;
  IF p_actual_fee_satoshis > w.fee_base_units THEN
    RAISE EXCEPTION 'actual network fee exceeds the approved fee cap';
  END IF;
  IF e.actual_fee_satoshis IS NOT NULL AND e.actual_fee_satoshis <> p_actual_fee_satoshis THEN
    RAISE EXCEPTION 'withdrawal actual fee differs from previously recorded transaction fee';
  END IF;
  UPDATE bitcoin_mainnet_withdrawal_executions
     SET actual_fee_satoshis=p_actual_fee_satoshis, updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
END;
$$;

CREATE OR REPLACE FUNCTION settle_bitcoin_mainnet_withdrawal(
  p_withdrawal_id uuid,
  p_actual_fee_satoshis numeric DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
  required_conf integer;
  locked_account uuid;
  available_account uuid;
  clearing_account uuid;
  locked_balance numeric(78,0);
  fee_refund numeric(78,0);
  journal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR w.network_id <> 'bitcoin-mainnet' OR w.asset_id <> 'btc-native' THEN
    RAISE EXCEPTION 'Bitcoin Mainnet native BTC withdrawal not found';
  END IF;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Bitcoin Mainnet withdrawal execution not found'; END IF;
  IF p_actual_fee_satoshis IS NULL THEN
    p_actual_fee_satoshis := e.actual_fee_satoshis;
  END IF;
  IF p_actual_fee_satoshis IS NULL OR p_actual_fee_satoshis < 0
     OR p_actual_fee_satoshis <> trunc(p_actual_fee_satoshis) THEN
    INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
    VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_settlement','deferred',
      jsonb_build_object('reason','validated_actual_fee_missing'));
    RETURN NULL;
  END IF;
  IF NOT FOUND OR e.status <> 'confirmed' OR w.status <> 'confirmed'
     OR e.confirmations < 1 OR e.block_hash IS NULL OR e.block_height IS NULL
     OR e.observed_txid IS NULL OR e.observed_txid <> w.txid THEN
    RAISE EXCEPTION 'withdrawal must have canonical confirmed transaction evidence before settlement';
  END IF;
  SELECT confirmations_required INTO required_conf
    FROM exchange_networks WHERE id='bitcoin-mainnet';
  IF required_conf IS NULL OR e.confirmations < required_conf THEN
    RAISE EXCEPTION 'withdrawal has not reached the Bitcoin Mainnet finality threshold';
  END IF;
  IF p_actual_fee_satoshis > w.fee_base_units THEN
    RAISE EXCEPTION 'actual network fee exceeds the approved fee cap';
  END IF;

  IF e.settlement_journal_id IS NOT NULL THEN
    IF e.actual_fee_satoshis <> p_actual_fee_satoshis THEN
      RAISE EXCEPTION 'withdrawal was already settled with a different actual fee';
    END IF;
    RETURN e.settlement_journal_id;
  END IF;
  IF e.reversal_journal_id IS NOT NULL THEN
    INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
    VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_settlement_after_reorg',
      'deferred',jsonb_build_object('reason','prior_settlement_was_reversed','txid',e.observed_txid));
    RETURN NULL;
  END IF;

  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native'
     AND account_type='user_locked' FOR UPDATE;
  SELECT id INTO available_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native'
     AND account_type='user_available' FOR UPDATE;
  IF locked_account IS NULL OR available_account IS NULL THEN
    INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
    VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_settlement','deferred',
      jsonb_build_object('reason','user_ledger_account_missing'));
    RETURN NULL;
  END IF;

  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES(NULL,'btc-native','clearing')
  ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING;
  SELECT id INTO clearing_account FROM ledger_accounts
   WHERE owner_user_id IS NULL AND asset_id='btc-native'
     AND account_type='clearing' FOR UPDATE;

  SELECT COALESCE(sum(amount_base_units),0) INTO locked_balance
    FROM ledger_postings
   WHERE account_id=locked_account AND asset_key='btc-native';
  IF locked_balance < w.amount_base_units + w.fee_base_units THEN
    INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
    VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_settlement','deferred',
      jsonb_build_object('reason','locked_balance_below_reserved_amount',
        'locked_balance_satoshis',locked_balance,
        'required_satoshis',w.amount_base_units+w.fee_base_units));
    RETURN NULL;
  END IF;

  fee_refund := w.fee_base_units - p_actual_fee_satoshis;
  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'bitcoin_mainnet_withdrawal_settlement',w.id,'pending');

  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),journal_id,locked_account,'btc-native',-(w.amount_base_units+w.fee_base_units)),
    (gen_random_uuid(),journal_id,clearing_account,'btc-native',w.amount_base_units+p_actual_fee_satoshis);
  IF fee_refund > 0 THEN
    INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
    VALUES(gen_random_uuid(),journal_id,available_account,'btc-native',fee_refund);
  END IF;
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;

  UPDATE bitcoin_mainnet_withdrawal_executions
     SET actual_fee_satoshis=p_actual_fee_satoshis,
         settlement_journal_id=journal_id, updated_at=now()
   WHERE withdrawal_id=w.id;
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_settlement','completed',
    jsonb_build_object('txid',e.observed_txid,'amount_satoshis',w.amount_base_units,
      'fee_cap_satoshis',w.fee_base_units,'actual_fee_satoshis',p_actual_fee_satoshis,
      'fee_refund_satoshis',fee_refund,'journal_id',journal_id));
  RETURN journal_id;
END;
$$;

CREATE OR REPLACE FUNCTION reverse_bitcoin_mainnet_withdrawal_settlement(
  p_withdrawal_id uuid
) RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  e bitcoin_mainnet_withdrawal_executions%ROWTYPE;
  w multichain_withdrawal_requests%ROWTYPE;
  p record;
  available_after numeric(78,0);
  journal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=p_withdrawal_id FOR UPDATE;
  SELECT * INTO e FROM bitcoin_mainnet_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF w.id IS NULL OR e.withdrawal_id IS NULL OR e.status <> 'reorged' OR w.status NOT IN ('broadcast','reorged') THEN
    RETURN false;
  END IF;
  IF e.settlement_journal_id IS NULL THEN
    RETURN true;
  END IF;
  IF e.reversal_journal_id IS NOT NULL THEN
    RETURN true;
  END IF;

  -- Never drive a user's available balance negative while reversing a fee refund.
  -- If the refund was already spent, leave an auditable manual-recovery condition.
  FOR p IN
    SELECT lp.account_id, lp.asset_key, lp.amount_base_units,
           la.account_type, la.owner_user_id
      FROM ledger_postings lp
      JOIN ledger_accounts la ON la.id=lp.account_id
     WHERE lp.journal_id=e.settlement_journal_id
     ORDER BY lp.account_id
  LOOP
    IF p.account_type='user_available' AND p.amount_base_units > 0 THEN
      SELECT COALESCE(sum(amount_base_units),0) - p.amount_base_units
        INTO available_after
        FROM ledger_postings
       WHERE account_id=p.account_id AND asset_key=p.asset_key;
      IF available_after < 0 THEN
        INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
        VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_reorg_reversal',
          'deferred',jsonb_build_object('reason','fee_refund_already_spent',
            'settlement_journal_id',e.settlement_journal_id,
            'required_satoshis',p.amount_base_units));
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'bitcoin_mainnet_withdrawal_reorg_reversal',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  SELECT gen_random_uuid(), p.account_id, p.asset_key, -p.amount_base_units
    FROM ledger_postings AS p
   WHERE p.journal_id=e.settlement_journal_id;
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
  UPDATE ledger_journals SET status='reversed' WHERE id=e.settlement_journal_id;

  UPDATE bitcoin_mainnet_withdrawal_executions
     SET reversal_journal_id=journal_id, updated_at=now()
   WHERE withdrawal_id=w.id;
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'bitcoin_mainnet_withdrawal_reorg_reversal','completed',
    jsonb_build_object('settlement_journal_id',e.settlement_journal_id,
      'reversal_journal_id',journal_id,'txid',e.observed_txid));
  RETURN true;
END;
$$;

COMMIT;
