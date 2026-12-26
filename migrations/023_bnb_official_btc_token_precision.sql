-- Align the BNB Mainnet BTC asset catalogue with the live official BEP-20 contract metadata.
-- This changes precision metadata only; it does not move funds or enable payouts.
BEGIN;

UPDATE bnb_mainnet_assets
   SET decimals = 18, updated_at = now()
 WHERE symbol = 'BTC'
   AND chain_id = 56
   AND lower(token_address) = lower('0x5542ba9116f2888615be7be1f082d712896ef047')
   AND payout_mode = 'erc20'
   AND decimals <> 18;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM bnb_mainnet_assets
     WHERE symbol = 'BTC'
       AND chain_id = 56
       AND lower(token_address) = lower('0x5542ba9116f2888615be7be1f082d712896ef047')
       AND payout_mode = 'erc20'
       AND decimals = 18
  ) THEN
    RAISE EXCEPTION 'Official BNB Mainnet BTC token catalogue does not match live 18-decimal contract metadata';
  END IF;
END;
$migration$;

COMMIT;
