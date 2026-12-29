-- 035: preserve the same account and ledger balance while switching its active
-- Bitcoin Mainnet address identity. This is NOT a chain transfer and does not
-- mint, credit, or duplicate BTC. Old V31 identities remain historical records.
BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_wallet_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  address TEXT NOT NULL,
  address_type TEXT NOT NULL CHECK (address_type IN ('p2pkh','p2sh','p2wpkh','p2wsh','p2tr')),
  script_pub_key TEXT NOT NULL CHECK (script_pub_key ~ '^[0-9a-f]+$' AND length(script_pub_key) BETWEEN 4 AND 200),
  public_key_hex TEXT NOT NULL CHECK (public_key_hex ~ '^[0-9a-f]+$' AND length(public_key_hex) BETWEEN 64 AND 130),
  proof_method TEXT NOT NULL CHECK (proof_method IN ('bip322','bitcoin-message','psbt-challenge')),
  proof_digest BYTEA NOT NULL CHECK (octet_length(proof_digest) = 32),
  verified_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','verified','active','retired','quarantined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (network_id, address),
  UNIQUE (id, user_id),
  CHECK (status NOT IN ('verified','active','retired') OR verified_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_one_active_identity_per_user
  ON bitcoin_mainnet_wallet_identities(user_id, network_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_wallet_address_migrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  legacy_network_id TEXT NOT NULL DEFAULT 'btc-mainnet-v10'
    CHECK (legacy_network_id = 'btc-mainnet-v10'),
  legacy_address TEXT NOT NULL CHECK (legacy_address ~ '^btc[0-9a-f]{64}$'),
  new_identity_id UUID NOT NULL,
  migration_mode TEXT NOT NULL DEFAULT 'identity_only'
    CHECK (migration_mode IN ('identity_only','onchain_transfer')),
  status TEXT NOT NULL DEFAULT 'proof_verified'
    CHECK (status IN ('proof_verified','approved','identity_switched','onchain_pending','completed','rejected','manual_review')),
  approved_by UUID REFERENCES app_users(id),
  approved_at TIMESTAMPTZ,
  identity_switched_at TIMESTAMPTZ,
  external_txid TEXT CHECK (external_txid IS NULL OR external_txid ~ '^[0-9a-f]{64}$'),
  external_confirmations INTEGER NOT NULL DEFAULT 0 CHECK (external_confirmations >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (new_identity_id, user_id)
    REFERENCES bitcoin_mainnet_wallet_identities(id, user_id),
  UNIQUE (user_id, legacy_address),
  CHECK ((status IN ('approved','identity_switched','onchain_pending','completed') AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
      OR status NOT IN ('approved','identity_switched','onchain_pending','completed')),
  CHECK (status NOT IN ('identity_switched','onchain_pending','completed') OR identity_switched_at IS NOT NULL),
  CHECK (migration_mode <> 'onchain_transfer' OR status NOT IN ('completed') OR (external_txid IS NOT NULL AND external_confirmations >= 6))
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_wallet_migrations_user_idx
  ON bitcoin_mainnet_wallet_address_migrations(user_id, created_at DESC);

-- Atomically switch the user's active external Bitcoin Mainnet receive identity.
-- The stable user_id remains unchanged; ledger_accounts and ledger_postings are
-- intentionally untouched. The old V31 address remains in its own network.
CREATE OR REPLACE FUNCTION complete_bitcoin_mainnet_identity_switch(
  p_migration_id UUID
) RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  m bitcoin_mainnet_wallet_address_migrations%ROWTYPE;
  i bitcoin_mainnet_wallet_identities%ROWTYPE;
  new_address_id UUID;
  linked_user_id UUID;
BEGIN
  SELECT * INTO m
    FROM bitcoin_mainnet_wallet_address_migrations
   WHERE id = p_migration_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet address migration not found';
  END IF;
  IF m.status = 'identity_switched' THEN
    SELECT id INTO new_address_id
      FROM user_deposit_addresses
     WHERE user_id=m.user_id AND network_id='bitcoin-mainnet'
       AND address=(SELECT address FROM bitcoin_mainnet_wallet_identities WHERE id=m.new_identity_id)
       AND status='active';
    IF new_address_id IS NULL THEN
      RAISE EXCEPTION 'migration marked switched but active address record is missing';
    END IF;
    RETURN new_address_id;
  END IF;
  IF m.status <> 'approved' OR m.migration_mode <> 'identity_only'
     OR m.approved_by IS NULL OR m.approved_at IS NULL THEN
    RAISE EXCEPTION 'migration must be explicitly approved for identity-only switch';
  END IF;

  SELECT * INTO i
    FROM bitcoin_mainnet_wallet_identities
   WHERE id=m.new_identity_id AND user_id=m.user_id
   FOR UPDATE;
  IF NOT FOUND OR i.network_id <> 'bitcoin-mainnet' OR i.status <> 'verified'
     OR i.verified_at IS NULL OR octet_length(i.proof_digest) <> 32 THEN
    RAISE EXCEPTION 'new Bitcoin Mainnet identity is not verified for this account';
  END IF;

  SELECT user_id INTO linked_user_id
    FROM wallet_links
   WHERE chain_key='bitcoin-mainnet' AND address=i.address
   FOR UPDATE;
  IF linked_user_id IS NOT NULL AND linked_user_id <> m.user_id THEN
    RAISE EXCEPTION 'Bitcoin Mainnet address is already linked to another account';
  END IF;
  INSERT INTO wallet_links(id,user_id,chain_key,address,verified_at,verification_method)
  VALUES(gen_random_uuid(),m.user_id,'bitcoin-mainnet',i.address,i.verified_at,'bitcoin-mainnet-'||i.proof_method)
  ON CONFLICT (chain_key,address) DO UPDATE
    SET verified_at=EXCLUDED.verified_at,
        verification_method=EXCLUDED.verification_method
    WHERE wallet_links.user_id=EXCLUDED.user_id;
  IF NOT EXISTS (
    SELECT 1 FROM wallet_links
     WHERE user_id=m.user_id AND chain_key='bitcoin-mainnet' AND address=i.address
       AND verified_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'verified Bitcoin Mainnet wallet link could not be persisted';
  END IF;

  UPDATE user_deposit_addresses
     SET status='retired'
   WHERE user_id=m.user_id AND asset_id='btc-native'
     AND network_id='bitcoin-mainnet' AND status='active';

  INSERT INTO user_deposit_addresses
    (user_id, asset_id, network_id, address, script_pub_key, status)
  VALUES (m.user_id, 'btc-native', 'bitcoin-mainnet', i.address, lower(i.script_pub_key), 'active')
  RETURNING id INTO new_address_id;

  UPDATE bitcoin_mainnet_wallet_identities
     SET status='retired', updated_at=now()
   WHERE user_id=m.user_id AND network_id='bitcoin-mainnet'
     AND status='active' AND id<>i.id;
  UPDATE bitcoin_mainnet_wallet_identities
     SET status='active', updated_at=now()
   WHERE id=i.id;

  UPDATE bitcoin_mainnet_wallet_address_migrations
     SET status='identity_switched', identity_switched_at=now(), updated_at=now()
   WHERE id=m.id;

  RETURN new_address_id;
END;
$$;

COMMIT;
