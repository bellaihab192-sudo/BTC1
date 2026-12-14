-- Seed the first supported BTC-native quote pairs as disabled catalogue entries.
-- These are market definitions only: no price, liquidity, or trading permission is implied.
INSERT INTO exchange_markets
  (id, base_asset_id, quote_asset_id, price_tick, quantity_step, min_quantity, status)
VALUES
  ('BTC-ETH', 'btc-native', 'ethereum', 0.000000000000000001, 0.00000001, 0.00000001, 'disabled'),
  ('BTC-BNB', 'btc-native', 'bnb-smart-chain', 0.000000000000000001, 0.00000001, 0.00000001, 'disabled')
ON CONFLICT (id) DO NOTHING;
