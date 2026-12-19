BEGIN;
-- Reserve the exact wallet inputs for a previously ledger-reserved canonical
-- exchange request. This function deliberately creates NO ledger journal:
-- multichain_withdrawal_requests.ledger_journal_id is the sole reservation.
CREATE OR REPLACE FUNCTION reserve_unified_bitcoin_mainnet_withdrawal_exact(
  p_withdrawal_id UUID,
  p_network_fee_satoshis BIGINT,
  p_inputs JSONB
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  w bitcoin_mainnet_withdrawals%ROWTYPE;
  r multichain_withdrawal_requests%ROWTYPE;
  v_input_count INTEGER;
  v_matched_count INTEGER;
  v_selected NUMERIC(78,0);
  v_reserved_count INTEGER;
  v_total NUMERIC(78,0);
BEGIN
  IF p_network_fee_satoshis IS NULL OR p_network_fee_satoshis <= 0
     OR jsonb_typeof(p_inputs) <> 'array'
     OR jsonb_array_length(p_inputs) < 1
     OR jsonb_array_length(p_inputs) > 100 THEN
    RAISE EXCEPTION 'invalid fee or exact input set' USING ERRCODE='22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    WHERE i.txid IS NULL OR i.txid !~ '^[0-9a-f]{64}$' OR i.vout IS NULL OR i.vout < 0
  ) OR (
    SELECT count(*) <> count(DISTINCT lower(i.txid)||':'||i.vout::TEXT)
    FROM jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
  ) THEN
    RAISE EXCEPTION 'invalid or duplicate exact outpoint' USING ERRCODE='22023';
  END IF;

  SELECT * INTO w FROM bitcoin_mainnet_withdrawals WHERE id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'worker withdrawal not found' USING ERRCODE='P0002'; END IF;
  IF w.status IN ('reserved','signing','signed','broadcast','confirmed') THEN
    RETURN w.ledger_reservation_journal_id;
  END IF;
  IF w.status <> 'requested' THEN RAISE EXCEPTION 'worker withdrawal is not reservable' USING ERRCODE='55000'; END IF;

  SELECT * INTO r FROM multichain_withdrawal_requests
  WHERE id=w.unified_request_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'approved' OR r.network_id <> 'bitcoin-mainnet'
     OR r.asset_id <> 'btc-native' OR r.user_id <> w.user_id
     OR r.ledger_journal_id <> w.ledger_reservation_journal_id
     OR r.amount_base_units <> w.amount_satoshis THEN
    RAISE EXCEPTION 'canonical approved withdrawal or existing ledger reservation does not match worker request'
      USING ERRCODE='23514';
  END IF;
  IF p_network_fee_satoshis > r.fee_base_units THEN
    RAISE EXCEPTION 'actual Bitcoin fee exceeds the fee amount reserved by the user'
      USING ERRCODE='23514';
  END IF;
  PERFORM 1 FROM bitcoin_mainnet_reserve_sync_runs
  WHERE status='succeeded' AND node_chain='main' AND finished_at > now()-interval '2 minutes'
  ORDER BY finished_at DESC LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'fresh Bitcoin Mainnet reserve sync is required' USING ERRCODE='55000'; END IF;

  SELECT count(*),COALESCE(sum(u.amount_satoshis),0)
  INTO v_matched_count,v_selected
  FROM bitcoin_mainnet_reserve_utxos u
  JOIN bitcoin_mainnet_reserve_addresses a ON a.id=u.reserve_address_id AND a.status='active'
  JOIN jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    ON lower(i.txid)=u.txid AND i.vout=u.output_index
  WHERE u.status='confirmed_unspent' AND u.proof_verified=TRUE
    AND u.confirmations >= 6 AND u.spent_by_txid IS NULL;
  SELECT count(*) INTO v_input_count FROM jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT);
  v_total := w.amount_satoshis::numeric + p_network_fee_satoshis;
  IF v_matched_count <> v_input_count OR v_selected < v_total THEN
    RAISE EXCEPTION 'exact wallet inputs are not all verified, six-confirmation, or sufficient'
      USING ERRCODE='23514';
  END IF;

  PERFORM u.txid FROM bitcoin_mainnet_reserve_utxos u
  JOIN jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    ON lower(i.txid)=u.txid AND i.vout=u.output_index
  WHERE u.status='confirmed_unspent' AND u.proof_verified=TRUE
    AND u.confirmations >= 6 AND u.spent_by_txid IS NULL
  FOR UPDATE OF u;

  INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
    (withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status)
  SELECT w.id,u.txid,u.output_index,u.amount_satoshis,'reserved'
  FROM bitcoin_mainnet_reserve_utxos u
  JOIN jsonb_to_recordset(p_inputs) AS i(txid TEXT,vout BIGINT)
    ON lower(i.txid)=u.txid AND i.vout=u.output_index
  WHERE u.status='confirmed_unspent' AND u.proof_verified=TRUE
    AND u.confirmations >= 6 AND u.spent_by_txid IS NULL;
  GET DIAGNOSTICS v_reserved_count=ROW_COUNT;
  IF v_reserved_count <> v_input_count THEN
    RAISE EXCEPTION 'exact wallet inputs changed before reservation' USING ERRCODE='40001';
  END IF;

  UPDATE bitcoin_mainnet_withdrawals
  SET network_fee_satoshis=p_network_fee_satoshis,
      status='reserved',reserved_at=COALESCE(reserved_at,now()),updated_at=now()
  WHERE id=w.id;
  INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
  VALUES (w.id,'utxos_reserved','system',
    jsonb_build_object('selected_satoshis',v_selected,'input_count',v_input_count,
      'canonical_request_id',r.id,'ledger_reservation_journal_reused',r.ledger_journal_id,
      'ledger_reservation_created',false));
  RETURN w.ledger_reservation_journal_id;
END;
$$;
COMMIT;
