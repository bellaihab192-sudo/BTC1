BEGIN;
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_reserve_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  address text NOT NULL UNIQUE,
  address_type text NOT NULL CHECK (address_type IN ('legacy','p2sh','segwit','p2tr')),
  script_pub_key text NOT NULL CHECK (script_pub_key ~ '^([0-9a-f]{2})+$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled','quarantined')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_reserve_utxos (
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index bigint NOT NULL CHECK (output_index >= 0),
  reserve_address_id uuid NOT NULL REFERENCES bitcoin_mainnet_reserve_addresses(id),
  amount_satoshis bigint NOT NULL CHECK (amount_satoshis > 0),
  script_pub_key text NOT NULL CHECK (script_pub_key ~ '^([0-9a-f]{2})+$'),
  block_hash text CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height bigint CHECK (block_height IS NULL OR block_height >= 0),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  status text NOT NULL CHECK (status IN ('confirming','confirmed_unspent','spent','reorged','quarantined')),
  proof_verified boolean NOT NULL DEFAULT false,
  spent_by_txid text CHECK (spent_by_txid IS NULL OR spent_by_txid ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, output_index),
  CHECK (status <> 'confirmed_unspent' OR (block_hash IS NOT NULL AND block_height IS NOT NULL AND confirmations > 0 AND proof_verified AND spent_by_txid IS NULL))
);
CREATE INDEX IF NOT EXISTS bitcoin_reserve_utxos_balance_idx
 ON bitcoin_mainnet_reserve_utxos(status, proof_verified, confirmations);
CREATE INDEX IF NOT EXISTS bitcoin_reserve_utxos_address_idx
 ON bitcoin_mainnet_reserve_utxos(reserve_address_id, status);
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_reserve_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rpc_endpoint_label text NOT NULL DEFAULT 'bitcoin-mainnet',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL CHECK (status IN ('running','succeeded','partial','failed')),
  node_chain text,
  node_height bigint CHECK (node_height IS NULL OR node_height >= 0),
  reserve_address_count integer NOT NULL DEFAULT 0 CHECK (reserve_address_count >= 0),
  utxo_count integer NOT NULL DEFAULT 0 CHECK (utxo_count >= 0),
  verified_satoshis numeric(78,0) NOT NULL DEFAULT 0 CHECK (verified_satoshis >= 0),
  error_code text,
  error_message text
);
CREATE INDEX IF NOT EXISTS bitcoin_reserve_sync_runs_started_idx
 ON bitcoin_mainnet_reserve_sync_runs(started_at DESC);
CREATE OR REPLACE VIEW bitcoin_mainnet_reserve_balance AS
 SELECT a.id AS reserve_address_id, a.address, a.status AS address_status,
        COALESCE(sum(u.amount_satoshis) FILTER (
          WHERE u.status = 'confirmed_unspent' AND u.proof_verified
            AND u.confirmations >= 1 AND a.status = 'active'
        ),0)::numeric(78,0) AS verified_unspent_satoshis,
        count(u.txid) FILTER (
          WHERE u.status = 'confirmed_unspent' AND u.proof_verified
            AND u.confirmations >= 1 AND a.status = 'active'
        )::bigint AS verified_unspent_output_count
 FROM bitcoin_mainnet_reserve_addresses a
 LEFT JOIN bitcoin_mainnet_reserve_utxos u ON u.reserve_address_id = a.id
 GROUP BY a.id, a.address, a.status;
COMMIT;