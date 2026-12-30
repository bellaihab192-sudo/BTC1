-- Migration 039: permanently disable customer withdrawals to external Bitcoin Core.
-- Native BTC transfers remain available through the V31 network transaction path.
BEGIN;
UPDATE exchange_networks SET withdrawal_enabled = FALSE WHERE id = 'bitcoin-mainnet';
UPDATE exchange_assets SET withdrawal_enabled = FALSE WHERE id = 'bitcoin-mainnet';
CREATE OR REPLACE FUNCTION reject_external_bitcoin_core_withdrawals()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.network_id = 'bitcoin-mainnet' THEN
    RAISE EXCEPTION 'external Bitcoin Core withdrawals are disabled; use native BTC network transfers'
      USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS reject_external_bitcoin_core_withdrawals ON multichain_withdrawal_requests;
CREATE TRIGGER reject_external_bitcoin_core_withdrawals
BEFORE INSERT OR UPDATE OF network_id ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION reject_external_bitcoin_core_withdrawals();
COMMIT;
