BEGIN;

-- Exact-outpoint reservation used by the withdrawal worker. The worker must
-- obtain these outpoints from the configured official reserve wallet, then
-- pass the same set to this function before it signs. No UTXO is selected
-- implicitly here, so the signed PSBT inputs can be tied 1:1 to DB locks.
CREATE OR REPLACE FUNCTION reserve_bitcoin_mainnet_withdrawal_exact(
  p_withdrawal_id UUID,
  p_network_fee_satoshis BIGINT,
  p_inputs JSONB
) RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  w bitcoin_mainnet_withdrawals%ROWTYPE;
  v_available_account UUID;
  v_locked_account UUID;
  v_balance NUMERIC(78,0);
  v_journal UUID;
  v_input_count INTEGER;
  v_matched_count INTEGER;
  v_selected NUMERIC(78,0);
  v_reserved_count INTEGER;
  v_total BIGINT;
BEGIN
  IF p_network_fee_satoshis IS NULL OR p_network_fee_satoshis < 0
     OR jsonb_typeof(p_inputs) <> 'array'
     OR jsonb_array_length(p_inputs) < 1
     OR jsonb_array_length(p_inputs) > 100 THEN
    RAISE EXCEPTION 'invalid fee or exact input set' USING ERRCODE='22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_inputs) AS i(txid TEXT, vout BIGINT)
    WHERE i.txid IS NULL OR i.txid !~ '^[0-9a-f]{64}$'
       OR i.vout IS NULL OR i.vout < 0
  ) OR (
    SELECT count(*) <> count(DISTINCT lower(i.txid) || ':' || i.vout::TEXT)
    FROM jsonb_to_recordset(p_inputs) AS i(txid TEXT, vout BIGINT)
  ) THEN
    RAISE EXCEPTION 'invalid or duplicate outpoint in exact input set' USING ERRCODE='22023';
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

  SELECT count(*),COALESCE(sum(u.amount_satoshis),0)
    INTO v_matched_count,v_selected
  FROM bitcoin_mainnet_reserve_utxos u
  JOIN bitcoin_mainnet_reserve_addresses a
    ON a.id=u.reserve_address_id AND a.status='active'
  JOIN jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    ON lower(i.txid)=u.txid AND i.vout=u.output_index
  WHERE u.status='confirmed_unspent'
    AND u.proof_verified=TRUE
    AND u.confirmations >= 1
    AND u.spent_by_txid IS NULL;

  SELECT count(*) INTO v_input_count
  FROM jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT);
  IF v_matched_count <> v_input_count OR v_selected < v_total THEN
    RAISE EXCEPTION 'exact wallet inputs are not all verified, available, or sufficient' USING ERRCODE='23514';
  END IF;

  -- Lock precisely the rows whose outpoints will be placed in the PSBT.
  PERFORM u.txid
  FROM bitcoin_mainnet_reserve_utxos u
  JOIN jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    ON lower(i.txid)=u.txid AND i.vout=u.output_index
  WHERE u.status='confirmed_unspent' AND u.proof_verified=TRUE
    AND u.confirmations >= 1 AND u.spent_by_txid IS NULL
  FOR UPDATE OF u;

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

  INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
    (withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status)
  SELECT w.id,u.txid,u.output_index,u.amount_satoshis,'reserved'
  FROM bitcoin_mainnet_reserve_utxos u
  JOIN jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    ON lower(i.txid)=u.txid AND i.vout=u.output_index
  WHERE u.status='confirmed_unspent' AND u.proof_verified=TRUE
    AND u.confirmations >= 1 AND u.spent_by_txid IS NULL;
  GET DIAGNOSTICS v_reserved_count = ROW_COUNT;
  IF v_reserved_count <> v_input_count THEN
    RAISE EXCEPTION 'one or more exact wallet UTXOs changed before reservation' USING ERRCODE='40001';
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
      jsonb_build_object('selected_satoshis',v_selected,'input_count',v_input_count,
                         'reservation_mode','exact-wallet-outpoints'));

  RETURN v_journal;
END;
$$;

COMMIT;
