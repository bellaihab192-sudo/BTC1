-- Migration 037: canonical trusted-asset registry for the exchange.
-- Asset trust is distinct from live network verification and trading readiness.
BEGIN;

CREATE TABLE IF NOT EXISTS trusted_assets (
  asset_id text PRIMARY KEY REFERENCES exchange_assets(id),
  trust_status text NOT NULL DEFAULT 'pending'
    CHECK (trust_status IN ('trusted','pending','suspended','revoked')),
  trust_source text NOT NULL,
  network_id text NOT NULL,
  network_verification_status text NOT NULL DEFAULT 'pending'
    CHECK (network_verification_status IN ('verified','pending','failed')),
  verified_chain_id text,
  verified_genesis_hash text
    CHECK (verified_genesis_hash IS NULL OR verified_genesis_hash ~ '^[0-9a-fA-F]{64}$'),
  decimals smallint NOT NULL CHECK (decimals BETWEEN 0 AND 30),
  logo_url text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  trusted_at timestamptz,
  last_network_verification_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS trusted_assets_status_idx
  ON trusted_assets(trust_status, network_verification_status);

INSERT INTO trusted_assets
  (asset_id, trust_status, trust_source, network_id,
   network_verification_status, decimals, logo_url, metadata, trusted_at)
SELECT
  id, 'trusted', 'official_native_network_asset_registry', network,
  'pending', decimals, logo_url,
  jsonb_build_object(
    'official_name', 'Bitcoin Mainnet',
    'official_symbol', 'BTC',
    'native_asset', true,
    'asset_identity', 'btc:native',
    'note', 'Asset is trusted as the official native coin; V31 runtime identity must be verified independently before deposits, withdrawals, or trading are enabled.'
  ),
  now()
FROM exchange_assets
WHERE id='btc-native' AND symbol='BTC' AND decimals=8 AND is_native=TRUE
ON CONFLICT (asset_id) DO UPDATE SET
  trust_status='trusted',
  trust_source='official_native_network_asset_registry',
  network_id=EXCLUDED.network_id,
  network_verification_status=CASE
    WHEN trusted_assets.network_verification_status='verified'
      THEN trusted_assets.network_verification_status
    ELSE 'pending'
  END,
  decimals=EXCLUDED.decimals,
  logo_url=EXCLUDED.logo_url,
  metadata=EXCLUDED.metadata,
  trusted_at=COALESCE(trusted_assets.trusted_at, now()),
  updated_at=now();

-- Prepare the canonical system ledger accounts at zero. No balance is minted
-- and no reserve amount is posted until the matching native UTXO snapshot verifies.
INSERT INTO ledger_accounts (owner_user_id, asset_id, account_type)
SELECT NULL, 'btc-native', account_type
FROM (VALUES ('custody'), ('clearing')) AS system_accounts(account_type)
WHERE EXISTS (SELECT 1 FROM trusted_assets WHERE asset_id='btc-native' AND trust_status='trusted')
ON CONFLICT DO NOTHING;

COMMIT;
