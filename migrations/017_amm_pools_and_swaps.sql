BEGIN;

CREATE TABLE IF NOT EXISTS amm_pools (
  id TEXT PRIMARY KEY,
  asset0_id TEXT NOT NULL REFERENCES exchange_assets(id),
  asset1_id TEXT NOT NULL REFERENCES exchange_assets(id),
  reserve0_base_units NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (reserve0_base_units >= 0),
  reserve1_base_units NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (reserve1_base_units >= 0),
  fee_bps SMALLINT NOT NULL DEFAULT 30 CHECK (fee_bps BETWEEN 0 AND 1000),
  status TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled','active','halted')),
  last_backing_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (asset0_id <> asset1_id),
  UNIQUE (asset0_id, asset1_id)
);

CREATE TABLE IF NOT EXISTS amm_swaps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id TEXT NOT NULL REFERENCES amm_pools(id),
  user_id UUID NOT NULL REFERENCES app_users(id),
  asset_in_id TEXT NOT NULL REFERENCES exchange_assets(id),
  asset_out_id TEXT NOT NULL REFERENCES exchange_assets(id),
  amount_in_base_units NUMERIC(78,0) NOT NULL CHECK (amount_in_base_units > 0),
  amount_out_base_units NUMERIC(78,0) NOT NULL CHECK (amount_out_base_units > 0),
  fee_base_units NUMERIC(78,0) NOT NULL CHECK (fee_base_units >= 0),
  fee_bps SMALLINT NOT NULL CHECK (fee_bps BETWEEN 0 AND 1000),
  request_hash TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  ledger_journal_id UUID NOT NULL UNIQUE REFERENCES ledger_journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK (asset_in_id <> asset_out_id)
);

CREATE INDEX IF NOT EXISTS amm_swaps_pool_created_idx ON amm_swaps(pool_id, created_at DESC);
CREATE INDEX IF NOT EXISTS amm_swaps_user_created_idx ON amm_swaps(user_id, created_at DESC);

COMMIT;
