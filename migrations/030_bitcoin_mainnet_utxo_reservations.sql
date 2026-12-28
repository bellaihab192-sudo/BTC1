-- Atomically reserve Bitcoin Mainnet treasury outpoints for an already
-- approved withdrawal whose user balance is held by migration 026/028.
-- This is a reservation layer only: no signing, raw transaction creation or broadcast.
BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_quotes (
  id UUID PRIMARY KEY,
  withdrawal_request_id UUID NOT NULL REFERENCES multichain_withdrawal_requests(id),
  destination_address TEXT NOT NULL,
  amount_satoshis NUMERIC(78,0) NOT NULL CHECK (amount_satoshis > 0),
  fee_satoshis NUMERIC(78,0) NOT NULL CHECK (fee_satoshis >= 0),
  total_input_satoshis NUMERIC(78,0) NOT NULL CHECK (total_input_satoshis >= amount_satoshis + fee_satoshis),
  fee_rate_sat_vbyte NUMERIC(20,6) NOT NULL CHECK (fee_rate_sat_vbyte > 0),
  estimated_vbytes INTEGER NOT NULL CHECK (estimated_vbytes > 0),
  selected_outpoints JSONB NOT NULL CHECK (jsonb_typeof(selected_outpoints) = 'array'),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'quoted'
    CHECK (status IN ('quoted','reserved','expired','released','consumed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reserved_at TIMESTAMPTZ,
  UNIQUE (id, withdrawal_request_id)
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_quotes_request_idx
  ON bitcoin_mainnet_withdrawal_quotes(withdrawal_request_id, created_at DESC);

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations (
  txid TEXT NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index BIGINT NOT NULL CHECK (output_index >= 0),
  quote_id UUID NOT NULL,
  withdrawal_request_id UUID NOT NULL,
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','released','consumed')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, output_index),
  FOREIGN KEY (quote_id, withdrawal_request_id)
    REFERENCES bitcoin_mainnet_withdrawal_quotes(id, withdrawal_request_id),
  UNIQUE (quote_id, txid, output_index)
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations_request_idx
  ON bitcoin_mainnet_withdrawal_utxo_reservations(withdrawal_request_id, status);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations_expiry_idx
  ON bitcoin_mainnet_withdrawal_utxo_reservations(expires_at)
  WHERE status = 'reserved';

CREATE OR REPLACE FUNCTION reserve_bitcoin_mainnet_withdrawal_utxos(
  p_request_id UUID,
  p_quote_id UUID,
  p_destination TEXT,
  p_amount_satoshis NUMERIC,
  p_fee_satoshis NUMERIC,
  p_total_input_satoshis NUMERIC,
  p_fee_rate_sat_vbyte NUMERIC,
  p_estimated_vbytes INTEGER,
  p_expires_at TIMESTAMPTZ,
  p_outpoints JSONB
) RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  req multichain_withdrawal_requests%ROWTYPE;
  existing bitcoin_mainnet_withdrawal_quotes%ROWTYPE;
  item JSONB;
  inserted_count INTEGER := 0;
  outpoint_count INTEGER := 0;
  sum_inputs NUMERIC(78,0) := 0;
  reservation_id UUID;
  claimed_txid TEXT;
BEGIN
  -- Serialize competing quote reservations and expired-slot reclamation.
  PERFORM pg_advisory_xact_lock(hashtext('bitcoin-mainnet-utxo-reservations'));
  PERFORM expire_bitcoin_mainnet_utxo_quotes();

  SELECT * INTO req
    FROM multichain_withdrawal_requests
   WHERE id = p_request_id
   FOR UPDATE;
  IF NOT FOUND OR req.network_id <> 'bitcoin-mainnet'
     OR req.asset_id <> 'bitcoin-mainnet' OR req.status <> 'approved' THEN
    RAISE EXCEPTION 'only approved Bitcoin Mainnet withdrawals may reserve UTXOs'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM mainnet_withdrawal_reservations r
     WHERE r.withdrawal_request_id = req.id AND r.status = 'held'
       AND r.amount_base_units = req.amount_base_units
       AND r.fee_base_units = req.fee_base_units
  ) THEN
    RAISE EXCEPTION 'approved withdrawal has no matching held balance reservation'
      USING ERRCODE = '23514';
  END IF;

  IF p_destination IS DISTINCT FROM req.destination_address
     OR p_amount_satoshis <> req.amount_base_units
     OR p_fee_satoshis <> req.fee_base_units
     OR p_total_input_satoshis < p_amount_satoshis + p_fee_satoshis
     OR p_expires_at <= now() OR p_expires_at > now() + interval '2 minutes'
     OR jsonb_typeof(p_outpoints) <> 'array'
     OR jsonb_array_length(p_outpoints) < 1
     OR jsonb_array_length(p_outpoints) > 100 THEN
    RAISE EXCEPTION 'quote does not match approved withdrawal or is invalid'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO existing FROM bitcoin_mainnet_withdrawal_quotes
   WHERE id = p_quote_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quote was not issued by the server';
  END IF;
  IF existing.withdrawal_request_id <> p_request_id
     OR existing.destination_address <> p_destination
     OR existing.amount_satoshis <> p_amount_satoshis
     OR existing.fee_satoshis <> p_fee_satoshis
     OR existing.total_input_satoshis <> p_total_input_satoshis
     OR existing.fee_rate_sat_vbyte <> p_fee_rate_sat_vbyte
     OR existing.estimated_vbytes <> p_estimated_vbytes
     OR existing.expires_at <> p_expires_at
     OR existing.selected_outpoints <> p_outpoints THEN
    RAISE EXCEPTION 'reservation terms do not match the issued quote';
  END IF;
  IF existing.status = 'reserved' THEN RETURN existing.id; END IF;
  IF existing.status <> 'quoted' OR existing.expires_at <= now() THEN
    RAISE EXCEPTION 'quote is no longer reservable';
  END IF;
  UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
     SET status = 'released', updated_at = now()
   WHERE status = 'reserved' AND expires_at <= now();

  FOR item IN SELECT value FROM jsonb_array_elements(p_outpoints)
  LOOP
    IF COALESCE(item->>'txid','') !~ '^[0-9a-f]{64}$'
       OR COALESCE(item->>'vout','') !~ '^[0-9]{1,10}$'
       OR COALESCE(item->>'satoshis','') !~ '^[1-9][0-9]{0,15}$' THEN
      RAISE EXCEPTION 'invalid selected UTXO in quote' USING ERRCODE = '23514';
    END IF;
    INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
      (txid, output_index, quote_id, withdrawal_request_id,
       amount_satoshis, expires_at)
    VALUES
      (item->>'txid', (item->>'vout')::bigint, p_quote_id, p_request_id,
       (item->>'satoshis')::bigint, p_expires_at)
    ON CONFLICT (txid, output_index) DO UPDATE
       SET quote_id = EXCLUDED.quote_id,
           withdrawal_request_id = EXCLUDED.withdrawal_request_id,
           amount_satoshis = EXCLUDED.amount_satoshis,
           status = 'reserved',
           expires_at = EXCLUDED.expires_at,
           updated_at = now()
     WHERE bitcoin_mainnet_withdrawal_utxo_reservations.status = 'released'
    RETURNING txid INTO claimed_txid;
    IF claimed_txid IS NULL THEN
      RAISE EXCEPTION 'selected Bitcoin Mainnet UTXO is already reserved by another withdrawal'
        USING ERRCODE = '23505';
    END IF;
    inserted_count := inserted_count + 1;
    sum_inputs := sum_inputs + (item->>'satoshis')::numeric;
  END LOOP;

  outpoint_count := jsonb_array_length(p_outpoints);
  IF inserted_count <> outpoint_count OR sum_inputs <> p_total_input_satoshis THEN
    RAISE EXCEPTION 'selected UTXOs do not equal quoted input total'
      USING ERRCODE = '23514';
  END IF;

  UPDATE bitcoin_mainnet_withdrawal_quotes
     SET status = 'reserved', reserved_at = now()
   WHERE id = p_quote_id;
  RETURN p_quote_id;
END;
$$;

COMMIT;
