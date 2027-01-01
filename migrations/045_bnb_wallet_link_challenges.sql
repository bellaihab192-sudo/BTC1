-- EIP-191 ownership challenges for linking a user's own BNB Mainnet address.
BEGIN;
CREATE TABLE IF NOT EXISTS bnb_wallet_link_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  address TEXT NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  nonce_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bnb_wallet_link_challenges_user_expiry
  ON bnb_wallet_link_challenges(user_id,expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_links_bnb_address_ci
  ON wallet_links(lower(address)) WHERE chain_key='bnb-smart-chain';
COMMIT;
