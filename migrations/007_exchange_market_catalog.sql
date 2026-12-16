-- Seed supported native and external assets as disabled catalogue entries.
-- No deposit, withdrawal, bridge, or trading permission is implied.
INSERT INTO exchange_assets (id, name, symbol, network, decimals)
VALUES
  ('btc-native', 'Bitcoin Native', 'BTC', 'btc-native', 8),
  ('bitcoin-mainnet', 'Bitcoin Mainnet', 'BTC-MAINNET', 'bitcoin-mainnet', 8),
  ('ethereum', 'Ether', 'ETH', 'ethereum', 18),
  ('bnb-smart-chain', 'BNB', 'BNB', 'bnb-smart-chain', 18)
ON CONFLICT (id) DO NOTHING;

-- Register both BTC networks before migrations create network-bound reserve
-- and deposit records. Permissions remain disabled until chain verification.
INSERT INTO exchange_networks
  (id,display_name,family,chain_id,native_asset_id,confirmations_required,
   deposit_enabled,withdrawal_enabled,bridge_enabled)
VALUES
  ('bitcoin-mainnet','Bitcoin Mainnet','bitcoin','mainnet','bitcoin-mainnet',6,FALSE,FALSE,FALSE),
  ('btc-native','Bitcoin Native Network','bitcoin','btc-mainnet-v10','btc-native',100,FALSE,FALSE,FALSE)
ON CONFLICT (id) DO NOTHING;

DO $network_seed$
DECLARE
  configured RECORD;
BEGIN
  SELECT family,chain_id,native_asset_id INTO configured
  FROM exchange_networks WHERE id='btc-native';
  IF configured.family IS DISTINCT FROM 'bitcoin'
     OR configured.chain_id IS DISTINCT FROM 'btc-mainnet-v10'
     OR configured.native_asset_id IS DISTINCT FROM 'btc-native' THEN
    RAISE EXCEPTION 'btc-native exchange network identity conflicts with the canonical native chain';
  END IF;
  SELECT family,chain_id,native_asset_id INTO configured
  FROM exchange_networks WHERE id='bitcoin-mainnet';
  IF configured.family IS DISTINCT FROM 'bitcoin'
     OR configured.chain_id IS DISTINCT FROM 'mainnet'
     OR configured.native_asset_id IS DISTINCT FROM 'bitcoin-mainnet' THEN
    RAISE EXCEPTION 'Bitcoin Mainnet exchange network identity conflicts with canonical mainnet';
  END IF;
END;
$network_seed$;

-- Seed the first supported BTC-native quote pairs as disabled catalogue entries.
-- These are market definitions only: no price, liquidity, or trading permission is implied.
INSERT INTO exchange_markets
  (id, base_asset_id, quote_asset_id, price_tick, quantity_step, min_quantity, status)
VALUES
  ('BTC-ETH', 'btc-native', 'ethereum', 0.000000000000000001, 0.00000001, 0.00000001, 'disabled'),
  ('BTC-BNB', 'btc-native', 'bnb-smart-chain', 0.000000000000000001, 0.00000001, 0.00000001, 'disabled')
ON CONFLICT (id) DO NOTHING;
