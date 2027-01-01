-- BNB Mainnet read-only observations for verified connected user wallets.
BEGIN;
CREATE TABLE IF NOT EXISTS bnb_wallet_observer_state (
  chain_id integer PRIMARY KEY CHECK (chain_id = 56),
  last_block bigint NOT NULL CHECK (last_block >= 0),
  last_block_hash text NOT NULL CHECK (last_block_hash ~ '^0x[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_until timestamptz
);
CREATE TABLE IF NOT EXISTS bnb_wallet_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id),
  wallet_link_id uuid NOT NULL REFERENCES wallet_links(id),
  chain_id integer NOT NULL DEFAULT 56 CHECK (chain_id = 56),
  asset_symbol text NOT NULL CHECK (asset_symbol IN ('BNB','BTC','BTCB','USDT','WBNB')),
  token_address text,
  tx_hash text NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  event_index bigint NOT NULL DEFAULT 0 CHECK (event_index >= -1),
  block_number bigint NOT NULL CHECK (block_number >= 0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  from_address text,
  to_address text NOT NULL CHECK (to_address ~ '^0x[0-9a-f]{40}$'),
  amount_base_units numeric(78,0) NOT NULL CHECK (amount_base_units > 0),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  status text NOT NULL DEFAULT 'confirming'
    CHECK (status IN ('confirming','confirmed','reorged')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(chain_id,tx_hash,event_index)
);
CREATE INDEX IF NOT EXISTS bnb_wallet_observations_user_idx
  ON bnb_wallet_observations(user_id,block_number DESC);
CREATE INDEX IF NOT EXISTS bnb_wallet_observations_pending_idx
  ON bnb_wallet_observations(block_number)
  WHERE status='confirming';
COMMIT;
