BEGIN;
-- One-time, address-bound challenges for login with an existing native wallet.
CREATE TABLE IF NOT EXISTS wallet_auth_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  address TEXT NOT NULL CHECK (address ~ '^btc[0-9a-f]{64}$'),
  user_id UUID REFERENCES app_users(id),
  nonce_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wallet_auth_challenges_expiry
  ON wallet_auth_challenges(expires_at);
CREATE INDEX IF NOT EXISTS wallet_links_native_address
  ON wallet_links(chain_key,address) WHERE chain_key='btc-native' AND verified_at IS NOT NULL;
COMMIT;
