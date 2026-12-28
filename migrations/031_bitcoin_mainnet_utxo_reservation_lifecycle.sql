-- Release Bitcoin Mainnet UTXO locks when an approved withdrawal is
-- cancelled/rejected/failed, and expire stale quote locks before new claims.
BEGIN;

CREATE OR REPLACE FUNCTION release_bitcoin_mainnet_withdrawal_utxos(p_request_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  released_count INTEGER;
BEGIN
  UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
     SET status = 'released', updated_at = now()
   WHERE withdrawal_request_id = p_request_id
     AND status = 'reserved';
  GET DIAGNOSTICS released_count = ROW_COUNT;

  UPDATE bitcoin_mainnet_withdrawal_quotes
     SET status = 'released'
   WHERE withdrawal_request_id = p_request_id
     AND status = 'reserved';
  RETURN released_count;
END;
$$;

CREATE OR REPLACE FUNCTION apply_bitcoin_mainnet_utxo_reservation_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.network_id = 'bitcoin-mainnet'
     AND NEW.asset_id = 'bitcoin-mainnet'
     AND NEW.status IN ('rejected','cancelled','failed')
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    PERFORM release_bitcoin_mainnet_withdrawal_utxos(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bitcoin_mainnet_utxo_reservation_lifecycle
  ON multichain_withdrawal_requests;
CREATE TRIGGER bitcoin_mainnet_utxo_reservation_lifecycle
AFTER INSERT OR UPDATE OF status
ON multichain_withdrawal_requests
FOR EACH ROW
EXECUTE FUNCTION apply_bitcoin_mainnet_utxo_reservation_lifecycle();

CREATE OR REPLACE FUNCTION expire_bitcoin_mainnet_utxo_quotes()
RETURNS INTEGER
LANGUAGE plpgsql
AS $$
DECLARE
  expired_count INTEGER;
BEGIN
  UPDATE bitcoin_mainnet_withdrawal_utxo_reservations
     SET status = 'released', updated_at = now()
   WHERE status = 'reserved' AND expires_at <= now();
  GET DIAGNOSTICS expired_count = ROW_COUNT;

  UPDATE bitcoin_mainnet_withdrawal_quotes
     SET status = 'expired'
   WHERE status IN ('quoted','reserved') AND expires_at <= now();
  RETURN expired_count;
END;
$$;

COMMIT;
