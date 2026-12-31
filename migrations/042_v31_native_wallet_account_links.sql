-- Migration 042: persist wallet-to-account links on the canonical V31 network.
-- These rows are identity links only; they do not create deposits or credit balances.
BEGIN;

CREATE TABLE IF NOT EXISTS native_btc_deposit_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL REFERENCES exchange_networks(id) ON DELETE RESTRICT,
  address TEXT NOT NULL CHECK (address ~ '^btc[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','retired','quarantined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (network_id, address),
  UNIQUE (user_id, network_id, address)
);

CREATE INDEX IF NOT EXISTS native_btc_deposit_addresses_user_network_idx
  ON native_btc_deposit_addresses(user_id, network_id, status);

DO $v31_wallet_network$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='btc-native' AND native_asset_id='btc-native'
  ) THEN
    RAISE EXCEPTION 'canonical V31 btc-native network must exist before wallet links are enabled';
  END IF;
END;
$v31_wallet_network$;

COMMIT;
