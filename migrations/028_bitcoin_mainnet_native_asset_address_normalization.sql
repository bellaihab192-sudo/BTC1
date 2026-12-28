-- Normalize legacy Bitcoin Mainnet deposit-address rows to the canonical native asset.
-- Network identity remains bitcoin-mainnet; the native BTC asset is btc-native.
-- This is an idempotent data migration and does not enable deposits or withdrawals.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='bitcoin-mainnet'
       AND display_name='Bitcoin Mainnet'
       AND family='bitcoin'
       AND chain_id='mainnet'
       AND native_asset_id='btc-native'
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet registry must use btc-native before address normalization';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM exchange_assets
     WHERE id='btc-native' AND symbol='BTC' AND decimals=8 AND is_native=TRUE
  ) THEN
    RAISE EXCEPTION 'canonical native BTC asset btc-native is missing';
  END IF;
END;
$$;

UPDATE platform_deposit_addresses
   SET asset_id='btc-native'
 WHERE network_id='bitcoin-mainnet'
   AND asset_id='bitcoin-mainnet';

UPDATE user_deposit_addresses
   SET asset_id='btc-native'
 WHERE network_id='bitcoin-mainnet'
   AND asset_id='bitcoin-mainnet';

-- Optional legacy/derived deposit tables differ between schema generations.
-- Normalize them only when present; never make the base migration depend on them.
DO $$
BEGIN
  IF to_regclass('public.platform_chain_deposits') IS NOT NULL THEN
    EXECUTE $sql$
      UPDATE public.platform_chain_deposits
         SET asset_id='btc-native'
       WHERE network_id='bitcoin-mainnet'
         AND asset_id='bitcoin-mainnet'
    $sql$;
  END IF;

  IF to_regclass('public.chain_deposits') IS NOT NULL THEN
    EXECUTE $sql$
      UPDATE public.chain_deposits
         SET asset_id='btc-native'
       WHERE network_id='bitcoin-mainnet'
         AND asset_id='bitcoin-mainnet'
    $sql$;
  END IF;
END;
$$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM platform_deposit_addresses
     WHERE network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet'
  ) OR EXISTS (
    SELECT 1 FROM user_deposit_addresses
     WHERE network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet'
  ) THEN
    RAISE EXCEPTION 'legacy Bitcoin Mainnet asset references remain after normalization';
  END IF;
END;
$$;

COMMIT;
