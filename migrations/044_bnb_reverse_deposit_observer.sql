-- BNB Mainnet reverse-deposit observer. Observation only: never credits balances or signs payouts.
BEGIN;
CREATE TABLE IF NOT EXISTS bnb_reverse_observer_state (
  chain_id integer PRIMARY KEY CHECK (chain_id=56),
  next_block bigint NOT NULL CHECK (next_block>=0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bnb_reverse_observer_blocks (
  chain_id integer NOT NULL CHECK (chain_id=56),
  block_number bigint NOT NULL CHECK (block_number>=0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  parent_hash text NOT NULL CHECK (parent_hash ~ '^0x[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(chain_id,block_number)
);
CREATE TABLE IF NOT EXISTS bnb_reverse_deposit_observations (
  chain_id integer NOT NULL CHECK (chain_id=56),
  tx_hash text NOT NULL CHECK (tx_hash ~ '^0x[0-9a-f]{64}$'),
  log_index integer NOT NULL CHECK (log_index>=-1),
  block_number bigint NOT NULL CHECK (block_number>=0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  from_address text NOT NULL CHECK (from_address ~ '^0x[0-9a-f]{40}$'),
  custody_address text NOT NULL CHECK (custody_address ~ '^0x[0-9a-f]{40}$'),
  asset_symbol text NOT NULL CHECK (asset_symbol IN ('BNB','BTC','BTCB','USDT','WBNB')),
  token_address text,
  amount_base_units numeric(78,0) NOT NULL CHECK (amount_base_units>0),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations>=0),
  status text NOT NULL DEFAULT 'observed_unassigned'
    CHECK (status IN ('observed_unassigned','confirmed_unassigned','reorged')),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(chain_id,tx_hash,log_index)
);
CREATE INDEX IF NOT EXISTS bnb_reverse_deposit_status_idx
 ON bnb_reverse_deposit_observations(status,block_number);
CREATE INDEX IF NOT EXISTS bnb_reverse_deposit_sender_idx
 ON bnb_reverse_deposit_observations(from_address,block_number DESC);
COMMIT;
