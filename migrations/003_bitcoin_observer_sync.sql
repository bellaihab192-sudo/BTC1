-- Read-only Bitcoin Mainnet observer event mirror.
-- These rows are evidence records only; they do not create user balances or ledger postings.
BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_observations (
  txid TEXT NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index BIGINT NOT NULL CHECK (output_index >= 0),
  state TEXT NOT NULL CHECK (state IN ('confirming','confirmed_observation','reorged')),
  block_hash TEXT CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height BIGINT CHECK (block_height IS NULL OR block_height >= 0),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  amount_satoshis BIGINT CHECK (amount_satoshis IS NULL OR amount_satoshis > 0),
  script_pub_key TEXT,
  proof_verified BOOLEAN NOT NULL DEFAULT FALSE,
  source_observed_at TIMESTAMPTZ NOT NULL,
  raw_event JSONB NOT NULL,
  mirrored_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, output_index),
  CHECK (state <> 'confirmed_observation' OR (block_hash IS NOT NULL AND block_height IS NOT NULL AND amount_satoshis IS NOT NULL AND script_pub_key IS NOT NULL AND proof_verified))
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_observations_state_idx
  ON bitcoin_mainnet_observations(state, confirmations DESC, source_observed_at DESC);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_observations_block_idx
  ON bitcoin_mainnet_observations(block_height, block_hash);

COMMIT;
