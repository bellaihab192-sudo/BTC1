-- Post-migration assertion for canonical Bitcoin Mainnet asset identity.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_assets
     WHERE id='btc-native' AND symbol='BTC' AND decimals=8 AND is_native=TRUE
  ) THEN
    RAISE EXCEPTION 'btc-native must be the canonical native BTC asset';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='bitcoin-mainnet'
       AND display_name='Bitcoin Mainnet'
       AND native_asset_id='btc-native'
       AND family='bitcoin'
       AND chain_id='mainnet'
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet network identity is not canonical';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM platform_deposit_addresses
     WHERE network_id='bitcoin-mainnet'
       AND asset_id='btc-native'
       AND address='1PN1Wm3WyqBjsfWyMBifVihXWBFSaAeKLJ'
       AND status='active'
  ) THEN
    RAISE EXCEPTION 'shared Bitcoin Mainnet platform address is not registered against btc-native';
  END IF;

  IF EXISTS (
    SELECT 1 FROM platform_deposit_addresses
     WHERE network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet'
  ) OR EXISTS (
    SELECT 1 FROM user_deposit_addresses
     WHERE network_id='bitcoin-mainnet' AND asset_id='bitcoin-mainnet'
  ) THEN
    RAISE EXCEPTION 'legacy Bitcoin Mainnet asset IDs remain on deposit addresses';
  END IF;

  IF EXISTS (
    SELECT 1 FROM platform_deposit_addresses p
    JOIN exchange_networks n ON n.id=p.network_id
    WHERE p.network_id='bitcoin-mainnet' AND p.asset_id<>n.native_asset_id
  ) OR EXISTS (
    SELECT 1 FROM user_deposit_addresses p
    JOIN exchange_networks n ON n.id=p.network_id
    WHERE p.network_id='bitcoin-mainnet' AND p.asset_id<>n.native_asset_id
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet deposit address asset does not match network native asset';
  END IF;

  IF EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='bitcoin-mainnet'
       AND (withdrawal_enabled OR deposit_enabled OR bridge_enabled)
  ) THEN
    RAISE EXCEPTION 'asset normalization must not enable external movement';
  END IF;
END;
$$;
