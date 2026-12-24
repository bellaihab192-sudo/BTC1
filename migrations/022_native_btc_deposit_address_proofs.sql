-- Non-custodial ownership proofs for native BTC Mainnet deposit addresses.
-- A wallet signs a one-time, account-bound challenge; private keys never leave the browser.
BEGIN;

CREATE TABLE IF NOT EXISTS native_btc_deposit_address_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  nonce_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS native_btc_address_challenge_expiry_idx
  ON native_btc_deposit_address_challenges(expires_at)
  WHERE used_at IS NULL;

COMMIT;
