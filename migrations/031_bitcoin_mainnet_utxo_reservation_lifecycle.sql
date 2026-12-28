-- Expire quote metadata only. Canonical UTXO locks are controlled by
-- atomic approval and must not be released independently of the user ledger.
BEGIN;
CREATE OR REPLACE FUNCTION expire_bitcoin_mainnet_utxo_quotes()
RETURNS INTEGER LANGUAGE plpgsql AS $$
DECLARE expired_count INTEGER;
BEGIN
  UPDATE bitcoin_mainnet_withdrawal_quotes
     SET status='expired'
   WHERE status IN ('quoted','reserved') AND expires_at<=now();
  GET DIAGNOSTICS expired_count=ROW_COUNT;
  RETURN expired_count;
END;
$$;
COMMIT;
