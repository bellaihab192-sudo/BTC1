-- Migration 047: enforce verified BNB asset identity and monotonic reverse-conversion order transitions.
-- This is a database safety boundary; it does not observe chain deposits or release native BTC.
BEGIN;

CREATE OR REPLACE FUNCTION enforce_bnb_to_native_btc_order_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  asset_row bnb_mainnet_assets%ROWTYPE;
  allowed_transition boolean := false;
  event_name text;
BEGIN
  SELECT * INTO asset_row
    FROM bnb_mainnet_assets
   WHERE symbol = NEW.source_asset_symbol
   FOR SHARE;

  IF NOT FOUND
     OR asset_row.chain_id <> 56
     OR lower(asset_row.token_address) <> lower(NEW.source_token_address)
     OR asset_row.decimals <> NEW.source_decimals THEN
    RAISE EXCEPTION 'BNB source asset identity does not match the chain-56 asset registry'
      USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF asset_row.verification_status <> 'verified' THEN
      RAISE EXCEPTION 'BNB source asset must be verified before creating a reverse conversion order'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> 'awaiting_source_deposit'
       OR NEW.source_tx_hash IS NOT NULL
       OR NEW.source_block_number IS NOT NULL
       OR NEW.approved_by IS NOT NULL
       OR NEW.native_withdrawal_id IS NOT NULL THEN
      RAISE EXCEPTION 'reverse conversion orders must start awaiting a source deposit';
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.user_id,NEW.source_chain_id,NEW.source_asset_symbol,NEW.source_token_address,
         NEW.source_decimals,NEW.source_amount_base_units,NEW.min_source_amount_base_units,
         NEW.source_custody_address,NEW.target_network_id,NEW.target_asset_id,NEW.target_address,
         NEW.quote_amount_satoshis,NEW.min_amount_satoshis,NEW.quote_reference,NEW.quote_expires_at)
     IS DISTINCT FROM
     ROW(OLD.user_id,OLD.source_chain_id,OLD.source_asset_symbol,OLD.source_token_address,
         OLD.source_decimals,OLD.source_amount_base_units,OLD.min_source_amount_base_units,
         OLD.source_custody_address,OLD.target_network_id,OLD.target_asset_id,OLD.target_address,
         OLD.quote_amount_satoshis,OLD.min_amount_satoshis,OLD.quote_reference,OLD.quote_expires_at) THEN
    RAISE EXCEPTION 'reverse conversion quote and custody terms are immutable';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    allowed_transition :=
      (OLD.status='awaiting_source_deposit' AND NEW.status IN ('source_detected','source_confirmed','expired','rejected','cancelled'))
      OR (OLD.status='source_detected' AND NEW.status IN ('source_confirmed','reorged','expired','rejected'))
      OR (OLD.status='source_confirmed' AND NEW.status IN ('approval_required','reorged','expired'))
      OR (OLD.status='approval_required' AND NEW.status IN ('approved','reorged','rejected'))
      OR (OLD.status='approved' AND NEW.status IN ('native_withdrawal_created','reorged'))
      OR (OLD.status='native_withdrawal_created' AND NEW.status IN ('completed','reorged'))
      OR (OLD.status='reorged' AND NEW.status IN ('source_detected','source_confirmed','rejected','cancelled'));
    IF NOT allowed_transition THEN
      RAISE EXCEPTION 'invalid reverse conversion order transition: % -> %', OLD.status, NEW.status
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF OLD.source_tx_hash IS NOT NULL AND NEW.source_tx_hash IS DISTINCT FROM OLD.source_tx_hash THEN
    RAISE EXCEPTION 'source transaction identity is immutable once observed';
  END IF;
  IF NEW.source_confirmations < OLD.source_confirmations AND NEW.status <> 'reorged' THEN
    RAISE EXCEPTION 'BNB source confirmations cannot decrease without a recorded reorg state';
  END IF;
  IF NEW.status IN ('source_confirmed','approval_required','approved','native_withdrawal_created','completed')
     AND NEW.source_confirmations < NEW.source_required_confirmations THEN
    RAISE EXCEPTION 'source transaction has not reached required BNB Mainnet confirmations';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    event_name := CASE NEW.status
      WHEN 'source_detected' THEN 'source_detected'
      WHEN 'source_confirmed' THEN 'source_confirmed'
      WHEN 'reorged' THEN 'source_reorged'
      WHEN 'approved' THEN 'approval_recorded'
      WHEN 'native_withdrawal_created' THEN 'native_withdrawal_linked'
      WHEN 'completed' THEN 'native_withdrawal_confirmed'
      WHEN 'expired' THEN 'expired'
      WHEN 'rejected' THEN 'rejected'
      WHEN 'cancelled' THEN 'cancelled'
      ELSE NULL
    END;
    IF event_name IS NOT NULL THEN
      INSERT INTO bnb_to_native_btc_order_events(order_id,event_type,event_data)
        VALUES(NEW.id,event_name,jsonb_build_object(
          'previous_status',OLD.status,'new_status',NEW.status,
          'source_tx_hash',NEW.source_tx_hash,'source_block_number',NEW.source_block_number,
          'source_block_hash',NEW.source_block_hash,'observed_amount_base_units',NEW.source_observed_amount_base_units::text,
          'confirmations',NEW.source_confirmations));
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION record_bnb_to_native_btc_order_created()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO bnb_to_native_btc_order_events(order_id,event_type,event_data)
    VALUES(NEW.id,'quote_created',jsonb_build_object(
      'chain_id',NEW.source_chain_id,'asset',NEW.source_asset_symbol,
      'quote_amount_satoshis',NEW.quote_amount_satoshis::text));
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bnb_to_native_btc_order_guard ON bnb_to_native_btc_orders;
CREATE TRIGGER bnb_to_native_btc_order_guard
BEFORE INSERT OR UPDATE ON bnb_to_native_btc_orders
FOR EACH ROW EXECUTE FUNCTION enforce_bnb_to_native_btc_order_guard();

DROP TRIGGER IF EXISTS bnb_to_native_btc_order_created_event ON bnb_to_native_btc_orders;
CREATE TRIGGER bnb_to_native_btc_order_created_event
AFTER INSERT ON bnb_to_native_btc_orders
FOR EACH ROW EXECUTE FUNCTION record_bnb_to_native_btc_order_created();

COMMIT;
