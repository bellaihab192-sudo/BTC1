BEGIN;

ALTER TABLE native_network_reserve_addresses
  ADD COLUMN IF NOT EXISTS verified_spendable_balance_satoshis numeric(78,0);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.native_network_reserve_addresses'::regclass
      AND conname='native_network_reserve_spendable_balance_chk'
  ) THEN
    ALTER TABLE native_network_reserve_addresses
      ADD CONSTRAINT native_network_reserve_spendable_balance_chk
      CHECK (verified_spendable_balance_satoshis IS NULL OR verified_spendable_balance_satoshis >= 0);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS native_network_reserve_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id text NOT NULL REFERENCES exchange_networks(id),
  reserve_address text NOT NULL,
  node_chain_id text,
  node_genesis_hash text CHECK (node_genesis_hash IS NULL OR node_genesis_hash ~ '^[0-9a-f]{64}$'),
  node_network_status text,
  block_height bigint CHECK (block_height IS NULL OR block_height >= 0),
  block_hash text CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  balance_satoshis numeric(78,0) CHECK (balance_satoshis IS NULL OR balance_satoshis >= 0),
  spendable_balance_satoshis numeric(78,0) CHECK (spendable_balance_satoshis IS NULL OR spendable_balance_satoshis >= 0),
  utxo_count bigint CHECK (utxo_count IS NULL OR utxo_count >= 0),
  status text NOT NULL CHECK (status IN ('running','succeeded','failed')),
  error_code text,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS native_network_reserve_sync_runs_started_idx
  ON native_network_reserve_sync_runs(started_at DESC);

CREATE INDEX IF NOT EXISTS native_network_reserve_sync_runs_network_idx
  ON native_network_reserve_sync_runs(network_id, started_at DESC);

COMMIT;
