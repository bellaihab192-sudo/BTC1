-- Quote records are separate from the canonical UTXO reservation table.
-- The atomic approval function already owns/locks UTXOs in
-- bitcoin_mainnet_withdrawal_utxo_reservations; never create a shadow table.
BEGIN;
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_quotes (
  id UUID PRIMARY KEY,
  withdrawal_request_id UUID NOT NULL REFERENCES multichain_withdrawal_requests(id),
  destination_address TEXT NOT NULL,
  amount_satoshis NUMERIC(78,0) NOT NULL CHECK (amount_satoshis>0),
  fee_satoshis NUMERIC(78,0) NOT NULL CHECK (fee_satoshis>=0),
  total_input_satoshis NUMERIC(78,0) NOT NULL CHECK (total_input_satoshis>=amount_satoshis+fee_satoshis),
  fee_rate_sat_vbyte NUMERIC(20,6) NOT NULL CHECK (fee_rate_sat_vbyte>0),
  estimated_vbytes INTEGER NOT NULL CHECK (estimated_vbytes>0),
  selected_outpoints JSONB NOT NULL CHECK (jsonb_typeof(selected_outpoints)='array'),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'quoted' CHECK (status IN ('quoted','reserved','expired','released','consumed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reserved_at TIMESTAMPTZ,
  UNIQUE(id,withdrawal_request_id)
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_quotes_request_idx
  ON bitcoin_mainnet_withdrawal_quotes(withdrawal_request_id,created_at DESC);

CREATE OR REPLACE FUNCTION reserve_bitcoin_mainnet_withdrawal_utxos(
  p_request_id UUID,p_quote_id UUID,p_destination TEXT,p_amount_satoshis NUMERIC,
  p_fee_satoshis NUMERIC,p_total_input_satoshis NUMERIC,p_fee_rate_sat_vbyte NUMERIC,
  p_estimated_vbytes INTEGER,p_expires_at TIMESTAMPTZ,p_outpoints JSONB
) RETURNS UUID LANGUAGE plpgsql AS $$
DECLARE
  req multichain_withdrawal_requests%ROWTYPE;
  q bitcoin_mainnet_withdrawal_quotes%ROWTYPE;
  item JSONB;
  matched_count INTEGER:=0;
  sum_inputs NUMERIC(78,0):=0;
  seen_count INTEGER:=0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('bitcoin-mainnet-utxo-reservations'));
  PERFORM expire_bitcoin_mainnet_utxo_quotes();
  SELECT * INTO req FROM multichain_withdrawal_requests WHERE id=p_request_id FOR UPDATE;
  IF NOT FOUND OR req.network_id<>'bitcoin-mainnet' OR req.asset_id<>'btc-native' OR req.status<>'approved' THEN
    RAISE EXCEPTION 'only approved btc-native Bitcoin Mainnet withdrawals may reserve quoted inputs';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bitcoin_mainnet_withdrawal_executions e
     WHERE e.withdrawal_id=req.id AND e.status='approved'
  ) THEN RAISE EXCEPTION 'canonical atomic approval is missing'; END IF;
  IF p_destination IS DISTINCT FROM req.destination_address
     OR p_amount_satoshis<>req.amount_base_units OR p_fee_satoshis<>req.fee_base_units
     OR p_total_input_satoshis<p_amount_satoshis+p_fee_satoshis
     OR p_expires_at<=now() OR p_expires_at>now()+interval '2 minutes'
     OR jsonb_typeof(p_outpoints)<>'array'
     OR jsonb_array_length(p_outpoints)<1 OR jsonb_array_length(p_outpoints)>100 THEN
    RAISE EXCEPTION 'quote does not match approved withdrawal or is invalid';
  END IF;
  SELECT * INTO q FROM bitcoin_mainnet_withdrawal_quotes WHERE id=p_quote_id FOR UPDATE;
  IF NOT FOUND OR q.withdrawal_request_id<>p_request_id
     OR q.destination_address<>p_destination OR q.amount_satoshis<>p_amount_satoshis
     OR q.fee_satoshis<>p_fee_satoshis OR q.total_input_satoshis<>p_total_input_satoshis
     OR q.fee_rate_sat_vbyte<>p_fee_rate_sat_vbyte OR q.estimated_vbytes<>p_estimated_vbytes
     OR q.expires_at<>p_expires_at OR q.selected_outpoints<>p_outpoints THEN
    RAISE EXCEPTION 'quote was not issued by this server or its terms changed';
  END IF;
  IF q.status='reserved' THEN RETURN q.id; END IF;
  IF q.status<>'quoted' OR q.expires_at<=now() THEN RAISE EXCEPTION 'quote is no longer reservable'; END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(p_outpoints) LOOP
    IF COALESCE(item->>'txid','') !~ '^[0-9a-f]{64}$'
       OR COALESCE(item->>'vout','') !~ '^[0-9]{1,10}$'
       OR COALESCE(item->>'satoshis','') !~ '^[1-9][0-9]{0,15}$' THEN
      RAISE EXCEPTION 'invalid selected UTXO in quote';
    END IF;
    seen_count:=seen_count+1;
    IF EXISTS (
      SELECT 1 FROM bitcoin_mainnet_withdrawal_utxo_reservations r
       WHERE r.withdrawal_id=p_request_id AND r.txid=item->>'txid'
         AND r.output_index=(item->>'vout')::bigint
         AND r.amount_satoshis=(item->>'satoshis')::bigint AND r.status='reserved'
    ) THEN
      matched_count:=matched_count+1;
      sum_inputs:=sum_inputs+(item->>'satoshis')::numeric;
    ELSE
      RAISE EXCEPTION 'quoted input is not reserved by canonical atomic approval';
    END IF;
  END LOOP;
  IF matched_count<>seen_count OR sum_inputs<>p_total_input_satoshis THEN
    RAISE EXCEPTION 'quoted inputs do not match canonical reservations or total';
  END IF;
  UPDATE bitcoin_mainnet_withdrawal_quotes SET status='reserved',reserved_at=now() WHERE id=p_quote_id;
  RETURN p_quote_id;
END;
$$;
COMMIT;
