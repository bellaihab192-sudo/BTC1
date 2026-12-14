-- Track outputs sent to the shared platform Bitcoin Mainnet address without
-- assigning them to a customer or crediting any customer ledger account.
BEGIN;
CREATE TABLE IF NOT EXISTS platform_chain_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id text NOT NULL REFERENCES exchange_networks(id),
  asset_id text NOT NULL REFERENCES exchange_assets(id),
  platform_deposit_address_id uuid NOT NULL REFERENCES platform_deposit_addresses(id),
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index integer NOT NULL CHECK (output_index >= 0),
  amount_satoshis bigint CHECK (amount_satoshis IS NULL OR amount_satoshis > 0),
  state text NOT NULL CHECK (state IN ('confirming','confirmed_observation','reorged')),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  block_hash text CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height bigint CHECK (block_height IS NULL OR block_height >= 0),
  proof_verified boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (status IN ('detected','confirming','confirmed_unassigned','reorged')),
  first_observed_at timestamptz NOT NULL,
  last_observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, txid, output_index),
  CHECK (status <> 'confirmed_unassigned' OR
    (proof_verified = TRUE AND block_hash IS NOT NULL AND block_height IS NOT NULL AND amount_satoshis IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS platform_chain_deposits_status_idx
  ON platform_chain_deposits(network_id, status, last_observed_at DESC);
COMMIT;
