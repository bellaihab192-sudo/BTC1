-- Automatically reserve user funds when a Bitcoin Mainnet withdrawal is
-- approved, and release the reservation when it is rejected/cancelled/failed.
-- This binds the ledger controls to the request lifecycle without signing or
-- broadcasting any transaction.
BEGIN;

CREATE OR REPLACE FUNCTION apply_mainnet_withdrawal_reservation_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.network_id = 'bitcoin-mainnet'
     AND NEW.asset_id = 'bitcoin-mainnet' THEN
    IF NEW.status = 'approved'
       AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM NEW.status) THEN
      PERFORM reserve_mainnet_withdrawal_balance(NEW.id);
    ELSIF NEW.status IN ('rejected','cancelled','failed')
       AND TG_OP = 'UPDATE'
       AND OLD.status IS DISTINCT FROM NEW.status
       AND EXISTS (
         SELECT 1 FROM mainnet_withdrawal_reservations r
          WHERE r.withdrawal_request_id = NEW.id
            AND r.status = 'held'
       ) THEN
      PERFORM release_mainnet_withdrawal_balance(
        NEW.id,
        'automatic request lifecycle transition: ' || NEW.status
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mainnet_withdrawal_reservation_lifecycle
  ON multichain_withdrawal_requests;
CREATE TRIGGER mainnet_withdrawal_reservation_lifecycle
AFTER INSERT OR UPDATE OF status
ON multichain_withdrawal_requests
FOR EACH ROW
EXECUTE FUNCTION apply_mainnet_withdrawal_reservation_lifecycle();

COMMIT;
