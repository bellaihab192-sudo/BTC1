-- Close direct-insert and network/asset mutation bypasses in the Mainnet
-- withdrawal broadcast guard. This does not enable signing or broadcasting.
BEGIN;

CREATE OR REPLACE FUNCTION guard_mainnet_withdrawal_broadcast_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.network_id = 'bitcoin-mainnet' OR OLD.asset_id = 'bitcoin-mainnet' THEN
      IF NEW.network_id IS DISTINCT FROM OLD.network_id
         OR NEW.asset_id IS DISTINCT FROM OLD.asset_id THEN
        RAISE EXCEPTION 'Bitcoin Mainnet withdrawal network and asset are immutable'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;

  IF NEW.network_id = 'bitcoin-mainnet' OR NEW.asset_id = 'bitcoin-mainnet' THEN
    IF NEW.network_id <> 'bitcoin-mainnet'
       OR NEW.asset_id <> 'bitcoin-mainnet' THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal network and asset must match'
        USING ERRCODE = '23514';
    END IF;

    IF NEW.status IN ('broadcasting','broadcast','confirmed') THEN
      IF NOT EXISTS (
        SELECT 1
          FROM mainnet_withdrawal_reservations r
         WHERE r.withdrawal_request_id = NEW.id
           AND r.status IN ('held','consumed')
      ) THEN
        RAISE EXCEPTION 'Bitcoin Mainnet withdrawal cannot progress without a ledger reservation'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mainnet_withdrawal_broadcast_reservation_guard
  ON multichain_withdrawal_requests;
CREATE TRIGGER mainnet_withdrawal_broadcast_reservation_guard
BEFORE INSERT OR UPDATE OF status, network_id, asset_id
ON multichain_withdrawal_requests
FOR EACH ROW
EXECUTE FUNCTION guard_mainnet_withdrawal_broadcast_transition();

COMMIT;
