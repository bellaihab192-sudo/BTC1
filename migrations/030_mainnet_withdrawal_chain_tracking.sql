-- Bitcoin Mainnet external transaction tracking metadata.
-- This schema records externally broadcast TXIDs and subsequent chain observations.
-- It does not create, sign, broadcast, debit, credit, or settle transactions.
BEGIN;

CREATE TABLE IF NOT EXISTS mainnet_withdrawal_chain_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_request_id UUID NOT NULL UNIQUE
    REFERENCES multichain_withdrawal_requests(id),
  network_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet'
    CHECK (network_id = 'bitcoin-mainnet'),
  txid CHAR(64) NOT NULL UNIQUE
    CHECK (txid ~ '^[0-9a-f]{64}$'),
  state TEXT NOT NULL DEFAULT 'broadcast'
    CHECK (state IN ('broadcast','confirming','confirmed','reorged','conflicted')),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_observed_at TIMESTAMPTZ,
  block_hash CHAR(64)
    CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height BIGINT
    CHECK (block_height IS NULL OR block_height >= 0),
  confirmations INTEGER NOT NULL DEFAULT 0
    CHECK (confirmations >= 0),
  in_mempool BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (confirmations = 0 AND block_hash IS NULL AND block_height IS NULL)
    OR
    (confirmations > 0 AND block_hash IS NOT NULL AND block_height IS NOT NULL)
  ),
  CHECK (state <> 'confirmed' OR confirmations >= 6)
);

CREATE INDEX IF NOT EXISTS mainnet_withdrawal_chain_state_idx
  ON mainnet_withdrawal_chain_transactions(state, last_observed_at);

CREATE TABLE IF NOT EXISTS mainnet_withdrawal_chain_observations (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chain_transaction_id UUID NOT NULL
    REFERENCES mainnet_withdrawal_chain_transactions(id),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  block_hash CHAR(64)
    CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height BIGINT
    CHECK (block_height IS NULL OR block_height >= 0),
  confirmations INTEGER NOT NULL CHECK (confirmations >= 0),
  in_mempool BOOLEAN NOT NULL,
  chain_tip_height BIGINT NOT NULL CHECK (chain_tip_height >= 0),
  CHECK (
    (confirmations = 0 AND block_hash IS NULL AND block_height IS NULL)
    OR
    (confirmations > 0 AND block_hash IS NOT NULL AND block_height IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS mainnet_withdrawal_chain_observations_tx_time_idx
  ON mainnet_withdrawal_chain_observations(chain_transaction_id, observed_at DESC);

COMMIT;
