-- Freeze payout-critical request fields once a ledger reservation exists.
-- This prevents changing the amount, fee, destination or owner after approval.
BEGIN;

CREATE OR REPLACE FUNCTION guard_reserved_mainnet_withdrawal_terms()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.network_id = 'bitcoin-mainnet'
     AND OLD.asset_id = 'bitcoin-mainnet'
     AND EXISTS (
       SELECT 1 FROM mainnet_withdrawal_reservations r
        WHERE r.withdrawal_request_id = OLD.id
     ) THEN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
       OR NEW.network_id IS DISTINCT FROM OLD.network_id
       OR NEW.amount_base_units IS DISTINCT FROM OLD.amount_base_units
       OR NEW.fee_base_units IS DISTINCT FROM OLD.fee_base_units
       OR NEW.destination_address IS DISTINCT FROM OLD.destination_address
       OR NEW.destination_tag IS DISTINCT FROM OLD.destination_tag
       OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key THEN
      RAISE EXCEPTION 'reserved Bitcoin Mainnet withdrawal terms are immutable'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mainnet_withdrawal_reserved_terms_guard
  ON multichain_withdrawal_requests;
CREATE TRIGGER mainnet_withdrawal_reserved_terms_guard
BEFORE UPDATE OF user_id, asset_id, network_id, amount_base_units,
  fee_base_units, destination_address, destination_tag, idempotency_key
ON multichain_withdrawal_requests
FOR EACH ROW
EXECUTE FUNCTION guard_reserved_mainnet_withdrawal_terms();

COMMIT;
