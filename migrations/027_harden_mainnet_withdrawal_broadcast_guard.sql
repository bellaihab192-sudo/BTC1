-- Guard Bitcoin Mainnet state transitions against unreserved or wrong-asset requests.
-- Canonical asset is btc-native; network identity remains bitcoin-mainnet.
BEGIN;
CREATE OR REPLACE FUNCTION guard_mainnet_withdrawal_broadcast_transition()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.network_id='bitcoin-mainnet' THEN
    IF NEW.network_id IS DISTINCT FROM OLD.network_id
       OR NEW.asset_id IS DISTINCT FROM OLD.asset_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.amount_base_units IS DISTINCT FROM OLD.amount_base_units
       OR NEW.destination_address IS DISTINCT FROM OLD.destination_address THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal identity and payout terms are immutable'
        USING ERRCODE='23514';
    END IF;
  END IF;
  IF NEW.network_id='bitcoin-mainnet' OR NEW.asset_id='btc-native' THEN
    IF NEW.network_id<>'bitcoin-mainnet' OR NEW.asset_id<>'btc-native' THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal must use btc-native on bitcoin-mainnet'
        USING ERRCODE='23514';
    END IF;
    IF NEW.status IN ('broadcasting','broadcast','confirming','confirmed') AND NOT EXISTS (
      SELECT 1 FROM bitcoin_mainnet_withdrawal_executions e
       WHERE e.withdrawal_id=NEW.id AND e.status IN ('signed_persisted','broadcast','confirming','confirmed','reorged')
    ) THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal has no persisted signed execution'
        USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mainnet_withdrawal_broadcast_reservation_guard ON multichain_withdrawal_requests;
CREATE TRIGGER mainnet_withdrawal_broadcast_reservation_guard
BEFORE INSERT OR UPDATE OF status,network_id,asset_id ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION guard_mainnet_withdrawal_broadcast_transition();
COMMIT;
