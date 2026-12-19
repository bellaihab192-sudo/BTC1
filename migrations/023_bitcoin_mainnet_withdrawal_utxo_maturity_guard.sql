BEGIN;

-- Defense in depth: every exact reserve outpoint must be independently
-- verified, active, unspent, and at least six confirmations deep at the
-- database boundary. The worker's RPC-side minconf is not sufficient because
-- callers can invoke the reservation function directly.
CREATE OR REPLACE FUNCTION enforce_bitcoin_mainnet_withdrawal_utxo_maturity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_confirmations INTEGER;
  v_proof_verified BOOLEAN;
  v_utxo_status TEXT;
  v_spent_by_txid TEXT;
  v_address_status TEXT;
BEGIN
  IF NEW.status <> 'reserved' THEN
    RETURN NEW;
  END IF;

  SELECT u.confirmations,u.proof_verified,u.status,u.spent_by_txid,a.status
    INTO v_confirmations,v_proof_verified,v_utxo_status,v_spent_by_txid,v_address_status
  FROM bitcoin_mainnet_reserve_utxos u
  JOIN bitcoin_mainnet_reserve_addresses a ON a.id=u.reserve_address_id
  WHERE u.txid=NEW.utxo_txid
    AND u.output_index=NEW.utxo_output_index
  FOR UPDATE OF u;

  IF NOT FOUND
     OR v_address_status IS DISTINCT FROM 'active'
     OR v_utxo_status IS DISTINCT FROM 'confirmed_unspent'
     OR v_proof_verified IS DISTINCT FROM TRUE
     OR v_spent_by_txid IS NOT NULL
     OR COALESCE(v_confirmations,0) < 6 THEN
    RAISE EXCEPTION
      'Bitcoin Mainnet withdrawal input must be active, proof-verified, unspent, and have at least six confirmations'
      USING ERRCODE='23514';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bitcoin_mainnet_withdrawal_utxo_maturity_guard
  ON bitcoin_mainnet_withdrawal_utxo_reservations;
CREATE TRIGGER bitcoin_mainnet_withdrawal_utxo_maturity_guard
BEFORE INSERT OR UPDATE OF status
ON bitcoin_mainnet_withdrawal_utxo_reservations
FOR EACH ROW
EXECUTE FUNCTION enforce_bitcoin_mainnet_withdrawal_utxo_maturity();

COMMIT;
