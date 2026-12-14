BEGIN;

CREATE TABLE IF NOT EXISTS dex_reserve_backings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dex_id text NOT NULL,
  reserve_address_id uuid NOT NULL REFERENCES native_network_reserve_addresses(id),
  network_id text NOT NULL REFERENCES exchange_networks(id),
  asset_id text NOT NULL REFERENCES exchange_assets(id),
  backing_type text NOT NULL CHECK (backing_type IN ('native-utxo-reserve')),
  verified_total_satoshis numeric(78,0) NOT NULL DEFAULT 0 CHECK (verified_total_satoshis >= 0),
  verified_available_satoshis numeric(78,0) NOT NULL DEFAULT 0 CHECK (verified_available_satoshis >= 0),
  utxo_count bigint NOT NULL DEFAULT 0 CHECK (utxo_count >= 0),
  block_height bigint CHECK (block_height IS NULL OR block_height >= 0),
  block_hash text CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','verified','stale','failed')),
  last_verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dex_id, reserve_address_id),
  CHECK (verified_available_satoshis <= verified_total_satoshis)
);

CREATE INDEX IF NOT EXISTS dex_reserve_backings_lookup_idx
  ON dex_reserve_backings(dex_id, network_id, status, updated_at DESC);

INSERT INTO dex_reserve_backings
  (dex_id, reserve_address_id, network_id, asset_id, backing_type,
   verified_total_satoshis, verified_available_satoshis, utxo_count,
   status, last_verified_at, updated_at)
SELECT 'bitcoin-mainnet-dex', r.id, r.network_id, 'btc-native', 'native-utxo-reserve',
       coalesce(r.verified_balance_satoshis,0),
       coalesce(r.verified_spendable_balance_satoshis,0),
       coalesce(r.verified_utxo_count,0),
       CASE WHEN r.verification_status='verified' AND r.last_verified_at > now()-interval '2 minutes'
            THEN 'verified' ELSE 'stale' END,
       r.last_verified_at, now()
FROM native_network_reserve_addresses r
WHERE r.network_id='btc-native' AND r.address_role='bridge_reserve'
ON CONFLICT (dex_id, reserve_address_id) DO UPDATE SET
  verified_total_satoshis=EXCLUDED.verified_total_satoshis,
  verified_available_satoshis=EXCLUDED.verified_available_satoshis,
  utxo_count=EXCLUDED.utxo_count,
  status=EXCLUDED.status,
  last_verified_at=EXCLUDED.last_verified_at,
  updated_at=now();

COMMIT;
