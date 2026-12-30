-- Migration 036: persist the official native-chain reserve UTXO snapshot.
-- This is intentionally separate from bitcoin_mainnet_reserve_utxos, which is
-- reserved for external Bitcoin Mainnet UTXOs and must never contain native BTC UTXOs.
BEGIN;

CREATE TABLE IF NOT EXISTS native_network_reserve_utxos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reserve_address_id uuid NOT NULL REFERENCES native_network_reserve_addresses(id) ON DELETE CASCADE,
  network_id text NOT NULL,
  reserve_address text NOT NULL,
  txid text NOT NULL CHECK (txid ~ '^[0-9a-fA-F]{64}$'),
  output_index bigint NOT NULL CHECK (output_index >= 0),
  value_satoshis numeric(78,0) NOT NULL CHECK (value_satoshis > 0),
  asset_id text NOT NULL DEFAULT 'btc:native' CHECK (asset_id = 'btc:native'),
  output_address text NOT NULL,
  coinbase boolean NOT NULL DEFAULT false,
  output_height bigint NOT NULL CHECK (output_height >= 0),
  pool_id text,
  amm_reserve_pool_id text,
  lp_token_pool_id text,
  is_spendable boolean NOT NULL DEFAULT false,
  snapshot_block_height bigint NOT NULL CHECK (snapshot_block_height >= 0),
  snapshot_block_hash text NOT NULL CHECK (snapshot_block_hash ~ '^[0-9a-fA-F]{64}$'),
  snapshot_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reserve_address_id, txid, output_index)
);

CREATE INDEX IF NOT EXISTS native_reserve_utxos_available_idx
  ON native_network_reserve_utxos(reserve_address_id, is_spendable)
  WHERE is_spendable = true;
CREATE INDEX IF NOT EXISTS native_reserve_utxos_snapshot_idx
  ON native_network_reserve_utxos(reserve_address_id, snapshot_block_height DESC);

COMMIT;
