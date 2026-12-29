-- Register Bitcoin Mainnet against the canonical native BTC asset.
-- This migration intentionally runs before migration 025 adds is_native.
-- External movement remains disabled until the audited custody adapter is released.
BEGIN;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM exchange_assets
    WHERE id='btc-native' AND symbol='BTC' AND decimals=8) THEN
    RAISE EXCEPTION 'canonical BTC asset btc-native must exist before network registration';
  END IF;
END;
$$;
INSERT INTO exchange_networks
  (id, display_name, family, chain_id, native_asset_id, confirmations_required,
   deposit_enabled, withdrawal_enabled, bridge_enabled)
VALUES ('bitcoin-mainnet','Bitcoin Mainnet','bitcoin','mainnet','btc-native',6,FALSE,FALSE,FALSE)
ON CONFLICT (id) DO UPDATE SET
  display_name=EXCLUDED.display_name, family=EXCLUDED.family, chain_id=EXCLUDED.chain_id,
  native_asset_id=EXCLUDED.native_asset_id, confirmations_required=6,
  deposit_enabled=FALSE, withdrawal_enabled=FALSE, bridge_enabled=FALSE;
COMMIT;
