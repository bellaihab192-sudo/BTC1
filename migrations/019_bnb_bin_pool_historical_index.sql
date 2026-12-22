BEGIN;

CREATE TABLE IF NOT EXISTS bnb_bin_pool_scan_checkpoints (
  chain_id integer NOT NULL CHECK (chain_id = 56),
  manager_address text NOT NULL CHECK (manager_address ~ '^0x[0-9a-f]{40}$'),
  next_block bigint NOT NULL CHECK (next_block >= 47214308),
  last_scanned_block bigint,
  last_scanned_block_hash text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, manager_address)
);

CREATE TABLE IF NOT EXISTS bnb_bin_pool_initialize_logs (
  chain_id integer NOT NULL CHECK (chain_id = 56),
  manager_address text NOT NULL CHECK (manager_address ~ '^0x[0-9a-f]{40}$'),
  pool_id text NOT NULL CHECK (pool_id ~ '^0x[0-9a-f]{64}$'),
  currency0 text NOT NULL CHECK (currency0 ~ '^0x[0-9a-f]{40}$'),
  currency1 text NOT NULL CHECK (currency1 ~ '^0x[0-9a-f]{40}$'),
  hooks text NOT NULL CHECK (hooks ~ '^0x[0-9a-f]{40}$'),
  fee bigint NOT NULL CHECK (fee >= 0),
  parameters text NOT NULL CHECK (parameters ~ '^0x[0-9a-f]{64}$'),
  active_id integer NOT NULL CHECK (active_id BETWEEN 0 AND 16777215),
  block_number bigint NOT NULL,
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  transaction_hash text NOT NULL CHECK (transaction_hash ~ '^0x[0-9a-f]{64}$'),
  log_index integer NOT NULL CHECK (log_index >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id, manager_address, transaction_hash, log_index)
);

CREATE INDEX IF NOT EXISTS bnb_bin_pool_initialize_token0_idx
  ON bnb_bin_pool_initialize_logs (chain_id, currency0, block_number);
CREATE INDEX IF NOT EXISTS bnb_bin_pool_initialize_token1_idx
  ON bnb_bin_pool_initialize_logs (chain_id, currency1, block_number);
CREATE INDEX IF NOT EXISTS bnb_bin_pool_initialize_pool_idx
  ON bnb_bin_pool_initialize_logs (chain_id, pool_id);

INSERT INTO bnb_bin_pool_scan_checkpoints
  (chain_id, manager_address, next_block)
VALUES
  (56, '0xc697d2898e0d09264376196696c51d7abbbaa4a9', 47214308)
ON CONFLICT (chain_id, manager_address) DO NOTHING;

COMMIT;
