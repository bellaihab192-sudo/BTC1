BEGIN;

CREATE TABLE IF NOT EXISTS native_network_reserve_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  address TEXT NOT NULL,
  address_role TEXT NOT NULL DEFAULT 'bridge_reserve'
    CHECK (address_role IN ('bridge_reserve')),
  verification_status TEXT NOT NULL DEFAULT 'pending_onchain_verification'
    CHECK (verification_status IN ('pending_onchain_verification','verified','verification_failed')),
  verified_balance_satoshis NUMERIC(78,0)
    CHECK (verified_balance_satoshis IS NULL OR verified_balance_satoshis >= 0),
  verified_utxo_count BIGINT
    CHECK (verified_utxo_count IS NULL OR verified_utxo_count >= 0),
  last_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (network_id,address)
);

INSERT INTO native_network_reserve_addresses
  (network_id,address,address_role,verification_status)
VALUES
  ('btc-native','btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d',
   'bridge_reserve','pending_onchain_verification')
ON CONFLICT (network_id,address) DO NOTHING;

COMMIT;
