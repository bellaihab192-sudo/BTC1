-- Register the Bitcoin Mainnet native currency as an explicitly identified,
-- branded native asset. This does not enable deposits, withdrawals or trading.
BEGIN;

ALTER TABLE exchange_assets
  ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE exchange_assets
  ADD COLUMN IF NOT EXISTS is_native BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE exchange_assets
   SET name = 'Bitcoin Mainnet',
       symbol = 'BTC',
       decimals = 8,
       logo_url = 'https://cryptologos.cc/logos/bitcoin-btc-logo.png',
       is_native = TRUE
 WHERE id = 'btc-native';

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_assets
     WHERE id = 'btc-native'
       AND symbol = 'BTC'
       AND decimals = 8
       AND is_native = TRUE
       AND logo_url = 'https://cryptologos.cc/logos/bitcoin-btc-logo.png'
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet native BTC asset registration failed';
  END IF;

  IF (SELECT count(*) FROM exchange_assets WHERE is_native = TRUE) <> 1 THEN
    RAISE EXCEPTION 'Expected exactly one native asset in the exchange catalogue';
  END IF;
END;
$migration$;

CREATE UNIQUE INDEX IF NOT EXISTS exchange_assets_single_native
  ON exchange_assets (is_native) WHERE is_native = TRUE;

COMMIT;
