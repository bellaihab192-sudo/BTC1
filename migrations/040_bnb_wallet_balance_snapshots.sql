-- Migration 040: persistent, address-scoped BNB Mainnet on-chain balance snapshots.
BEGIN;
CREATE TABLE IF NOT EXISTS bnb_wallet_balance_snapshots (
  chain_id integer NOT NULL CHECK (chain_id = 56),
  wallet_address text NOT NULL CHECK (wallet_address ~ '^0x[0-9a-f]{40}$'),
  asset_symbol text NOT NULL CHECK (asset_symbol IN ('BNB','BTC','BTCB','USDT','WBNB')),
  token_address text,
  decimals smallint NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  balance_raw numeric(78,0) NOT NULL CHECK (balance_raw >= 0),
  block_number bigint NOT NULL CHECK (block_number >= 0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (chain_id,wallet_address,asset_symbol),
  CHECK (
    (asset_symbol='BNB' AND token_address IS NULL AND decimals=18)
    OR
    (asset_symbol<>'BNB' AND token_address IS NOT NULL AND token_address ~ '^0x[0-9a-f]{40}$')
  )
);
CREATE INDEX IF NOT EXISTS bnb_wallet_balance_snapshots_observed_idx
  ON bnb_wallet_balance_snapshots(observed_at DESC);
COMMIT;
