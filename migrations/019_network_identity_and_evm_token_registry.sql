-- Network identity and EVM-created token registry.
-- Unknown chain IDs and contract addresses intentionally remain NULL until verified.
CREATE TABLE IF NOT EXISTS network_profiles (
  network_key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  network_type TEXT NOT NULL,
  lifecycle_status TEXT NOT NULL,
  native_symbol TEXT NOT NULL,
  native_asset_name TEXT NOT NULL,
  logo_uri TEXT,
  logo_sha256 TEXT,
  rpc_url TEXT,
  explorer_url TEXT,
  chain_id BIGINT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (network_key = lower(network_key)),
  CHECK (chain_id IS NULL OR chain_id > 0),
  CHECK (logo_sha256 IS NULL OR logo_sha256 ~ '^[0-9a-f]{64}$')
);

INSERT INTO network_profiles
  (network_key,display_name,network_type,lifecycle_status,native_symbol,native_asset_name)
VALUES
  ('bitcoin-mainnet','Bitcoin Mainnet','Mainnet','Production','BTC','Bitcoin')
ON CONFLICT (network_key) DO UPDATE SET
  display_name=EXCLUDED.display_name,
  network_type=EXCLUDED.network_type,
  lifecycle_status=EXCLUDED.lifecycle_status,
  native_symbol=EXCLUDED.native_symbol,
  native_asset_name=EXCLUDED.native_asset_name,
  updated_at=now();

CREATE TABLE IF NOT EXISTS evm_token_registry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  network_key TEXT NOT NULL,
  token_name TEXT NOT NULL,
  token_symbol TEXT NOT NULL,
  decimals SMALLINT,
  logo_uri TEXT,
  logo_sha256 TEXT,
  evm_chain_id BIGINT,
  evm_chain_name TEXT,
  contract_address TEXT,
  deployment_tx_hash TEXT,
  token_standard TEXT NOT NULL DEFAULT 'ERC-20',
  verification_status TEXT NOT NULL DEFAULT 'draft',
  verification_source TEXT,
  verified_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT evm_token_registry_network_fk
    FOREIGN KEY (network_key) REFERENCES network_profiles(network_key),
  CONSTRAINT evm_token_registry_decimals_check
    CHECK (decimals IS NULL OR decimals BETWEEN 0 AND 36),
  CONSTRAINT evm_token_registry_chain_id_check
    CHECK (evm_chain_id IS NULL OR evm_chain_id > 0),
  CONSTRAINT evm_token_registry_address_check
    CHECK (contract_address IS NULL OR contract_address ~ '^0x[0-9a-fA-F]{40}$'),
  CONSTRAINT evm_token_registry_tx_hash_check
    CHECK (deployment_tx_hash IS NULL OR deployment_tx_hash ~ '^0x[0-9a-fA-F]{64}$'),
  CONSTRAINT evm_token_registry_logo_hash_check
    CHECK (logo_sha256 IS NULL OR logo_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT evm_token_registry_status_check
    CHECK (verification_status IN ('draft','pending_deployment','deployed_unverified','verified','disabled'))
);

CREATE UNIQUE INDEX IF NOT EXISTS evm_token_registry_chain_contract_unique
  ON evm_token_registry(evm_chain_id, lower(contract_address))
  WHERE evm_chain_id IS NOT NULL AND contract_address IS NOT NULL;

CREATE INDEX IF NOT EXISTS evm_token_registry_network_status_idx
  ON evm_token_registry(network_key,verification_status,created_at DESC);

CREATE OR REPLACE FUNCTION touch_network_identity_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS network_profiles_touch_updated_at ON network_profiles;
CREATE TRIGGER network_profiles_touch_updated_at
BEFORE UPDATE ON network_profiles
FOR EACH ROW EXECUTE FUNCTION touch_network_identity_updated_at();

DROP TRIGGER IF EXISTS evm_token_registry_touch_updated_at ON evm_token_registry;
CREATE TRIGGER evm_token_registry_touch_updated_at
BEFORE UPDATE ON evm_token_registry
FOR EACH ROW EXECUTE FUNCTION touch_network_identity_updated_at();
