BEGIN;

-- Internal-chain mining rewards are denominated in atomic units of the user's
-- independent BTC network. They are NOT Bitcoin Mainnet satoshis.
CREATE TABLE IF NOT EXISTS network_mining_rewards (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  network_id TEXT NOT NULL DEFAULT 'btc-independent-mainnet'
    CHECK (network_id = 'btc-independent-mainnet'),
  pool_event_id TEXT NOT NULL UNIQUE,
  reward_atomic NUMERIC(78,0) NOT NULL CHECK (reward_atomic > 0),
  status TEXT NOT NULL DEFAULT 'recorded'
    CHECK (status IN ('recorded','matured','reversed')),
  source_block_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  matured_at TIMESTAMPTZ
);

-- A conversion request is a claim against an independently funded BTC reserve.
-- It cannot be marked paid merely by recording internal mining rewards.
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_mining_payout_requests (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  payout_address TEXT NOT NULL,
  network_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet'
    CHECK (network_id = 'bitcoin-mainnet'),
  source_reward_atomic NUMERIC(78,0) NOT NULL CHECK (source_reward_atomic > 0),
  requested_btc_sats BIGINT NOT NULL CHECK (requested_btc_sats > 0),
  status TEXT NOT NULL DEFAULT 'awaiting_reserve'
    CHECK (status IN ('awaiting_reserve','funded','broadcast','confirmed','failed','cancelled')),
  reserve_proof_txid TEXT CHECK (reserve_proof_txid IS NULL OR reserve_proof_txid ~ '^[0-9a-f]{64}$'),
  payout_txid TEXT CHECK (payout_txid IS NULL OR payout_txid ~ '^[0-9a-f]{64}$'),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS network_mining_rewards_user_status_idx
  ON network_mining_rewards(user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_mining_payout_requests_user_idx
  ON bitcoin_mainnet_mining_payout_requests(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_mining_payout_requests_status_idx
  ON bitcoin_mainnet_mining_payout_requests(status, created_at);

COMMIT;
