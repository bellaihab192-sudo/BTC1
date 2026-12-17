BEGIN;

-- Atomically reserve the customer's BTC-native ledger balance and a sufficient
-- set of independently verified Bitcoin Mainnet reserve UTXOs. This function
-- never signs or broadcasts. The global policy remains disabled by default.
CREATE OR REPLACE FUNCTION reserve_bitcoin_mainnet_withdrawal(
  p_withdrawal_id UUID,
  p_network_fee_satoshis BIGINT
) RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  w bitcoin_mainnet_withdrawals%ROWTYPE;
  v_total BIGINT;
  v_available_account UUID;
  v_locked_account UUID;
  v_balance NUMERIC(78,0);
  v_journal UUID;
  v_utxo RECORD;
  v_selected NUMERIC(78,0) := 0;
BEGIN
  IF p_network_fee_satoshis IS NULL OR p_network_fee_satoshis < 0 THEN
    RAISE EXCEPTION 'invalid network fee' USING ERRCODE='22023';
  END IF;

  SELECT * INTO w
  FROM bitcoin_mainnet_withdrawals
  WHERE id=p_withdrawal_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'withdrawal not found' USING ERRCODE='P0002';
  END IF;

  IF w.status IN ('reserved','signing','signed','broadcast','confirmed') THEN
    RETURN w.ledger_reservation_journal_id;
  END IF;
  IF w.status <> 'requested' THEN
    RAISE EXCEPTION 'withdrawal is not reservable' USING ERRCODE='55000';
  END IF;

  PERFORM 1
  FROM bitcoin_mainnet_withdrawal_policy
  WHERE id=1 AND enabled=TRUE
    AND source_asset_id='btc-native'
    AND destination_asset_id='bitcoin-mainnet'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawals are disabled by policy' USING ERRCODE='55000';
  END IF;

  -- Refuse to reserve against stale, failed, or non-mainnet observer snapshots.
  PERFORM 1
  FROM bitcoin_mainnet_reserve_sync_runs
  WHERE status='succeeded' AND node_chain='main'
    AND finished_at > now()-interval '2 minutes'
  ORDER BY finished_at DESC
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'fresh successful Bitcoin Mainnet reserve sync is required' USING ERRCODE='55000';
  END IF;

  IF w.source_asset_id <> 'btc-native' OR w.destination_asset_id <> 'bitcoin-mainnet'
     OR w.amount_satoshis <= 0
     OR w.amount_satoshis > 2100000000000000 - p_network_fee_satoshis THEN
    RAISE EXCEPTION 'invalid withdrawal asset or amount' USING ERRCODE='22023';
  END IF;
  v_total := w.amount_satoshis + p_network_fee_satoshis;

  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (w.user_id,'btc-native','user_available')
  ON CONFLICT (owner_user_id,asset_id,account_type)
    WHERE owner_user_id IS NOT NULL DO NOTHING;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (w.user_id,'btc-native','user_locked')
  ON CONFLICT (owner_user_id,asset_id,account_type)
    WHERE owner_user_id IS NOT NULL DO NOTHING;

  SELECT id INTO STRICT v_available_account
  FROM ledger_accounts
  WHERE owner_user_id=w.user_id AND asset_id='btc-native'
    AND account_type='user_available'
  FOR UPDATE;
  SELECT id INTO STRICT v_locked_account
  FROM ledger_accounts
  WHERE owner_user_id=w.user_id AND asset_id='btc-native'
    AND account_type='user_locked'
  FOR UPDATE;

  SELECT COALESCE(SUM(amount_base_units),0) INTO v_balance
  FROM ledger_postings
  WHERE account_id=v_available_account AND asset_key='btc-native';
  IF v_balance < v_total THEN
    RAISE EXCEPTION 'insufficient BTC-native available balance' USING ERRCODE='23514';
  END IF;

  -- Select only confirmed, proof-verified, active reserve UTXOs. Row locks and
  -- the partial unique reservation index prevent concurrent double allocation.
  FOR v_utxo IN
    SELECT u.txid,u.output_index,u.amount_satoshis
    FROM bitcoin_mainnet_reserve_utxos u
    JOIN bitcoin_mainnet_reserve_addresses a
      ON a.id=u.reserve_address_id AND a.status='active'
    WHERE u.status='confirmed_unspent'
      AND u.proof_verified=TRUE
      AND u.confirmations >= 1
      AND u.spent_by_txid IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM bitcoin_mainnet_withdrawal_utxo_reservations r
        WHERE r.utxo_txid=u.txid AND r.utxo_output_index=u.output_index
          AND r.status IN ('reserved','quarantined')
      )
    ORDER BY u.amount_satoshis ASC,u.txid,u.output_index
    FOR UPDATE OF u SKIP LOCKED
  LOOP
    INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
      (withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status)
    VALUES
      (w.id,v_utxo.txid,v_utxo.output_index,v_utxo.amount_satoshis,'reserved');
    v_selected := v_selected + v_utxo.amount_satoshis;
    EXIT WHEN v_selected >= v_total;
  END LOOP;

  IF v_selected < v_total THEN
    RAISE EXCEPTION 'verified Bitcoin Mainnet reserve UTXOs are insufficient' USING ERRCODE='23514';
  END IF;

  v_journal := gen_random_uuid();
  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES (v_journal,'bitcoin_mainnet_withdrawal_reserve',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),v_journal,v_available_account,'btc-native',-v_total),
    (gen_random_uuid(),v_journal,v_locked_account,'btc-native',v_total);
  UPDATE ledger_journals SET status='posted' WHERE id=v_journal;

  UPDATE bitcoin_mainnet_withdrawals
  SET network_fee_satoshis=p_network_fee_satoshis,
      ledger_reservation_journal_id=v_journal,
      required_confirmations=(SELECT required_confirmations FROM bitcoin_mainnet_withdrawal_policy WHERE id=1),
      status='reserved',reserved_at=now(),updated_at=now()
  WHERE id=w.id;

  INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
  VALUES
    (w.id,'ledger_reserved','system',
      jsonb_build_object('journal_id',v_journal,'amount_satoshis',w.amount_satoshis,
                         'fee_satoshis',p_network_fee_satoshis)),
    (w.id,'utxos_reserved','system',
      jsonb_build_object('selected_satoshis',v_selected));

  RETURN v_journal;
END;
$$;

COMMIT;
