-- Bitcoin Mainnet customer address derivation from an account-level BIP84 xpub.
-- Only public keys are used here; private keys must remain in offline/hardware custody.
BEGIN;

ALTER TABLE user_deposit_addresses
  ADD COLUMN IF NOT EXISTS derivation_index BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.user_deposit_addresses'::regclass
      AND conname='user_deposit_addresses_derivation_index_nonnegative'
  ) THEN
    ALTER TABLE user_deposit_addresses
      ADD CONSTRAINT user_deposit_addresses_derivation_index_nonnegative
      CHECK (derivation_index IS NULL OR derivation_index >= 0);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS bitcoin_deposit_derivation_counters (
  network_id TEXT PRIMARY KEY REFERENCES exchange_networks(id),
  next_index BIGINT NOT NULL DEFAULT 0 CHECK (next_index >= 0)
);

INSERT INTO bitcoin_deposit_derivation_counters (network_id, next_index)
VALUES ('bitcoin-mainnet', 0)
ON CONFLICT (network_id) DO NOTHING;

CREATE UNIQUE INDEX IF NOT EXISTS user_deposit_addresses_active_user_asset_network_unique
  ON user_deposit_addresses(user_id, asset_id, network_id)
  WHERE status='active';

CREATE UNIQUE INDEX IF NOT EXISTS user_deposit_addresses_derivation_index_unique
  ON user_deposit_addresses(network_id, derivation_index)
  WHERE derivation_index IS NOT NULL;

COMMIT;
