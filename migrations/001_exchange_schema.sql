-- BTC Exchange foundation: append-only double-entry ledger and spot order book.
-- Apply only after a persistent PostgreSQL service is provisioned.
BEGIN;

CREATE TABLE IF NOT EXISTS exchange_assets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  symbol TEXT NOT NULL UNIQUE,
  network TEXT NOT NULL,
  decimals SMALLINT NOT NULL CHECK (decimals BETWEEN 0 AND 30),
  deposit_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  withdrawal_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  trading_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS exchange_markets (
  id TEXT PRIMARY KEY,
  base_asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  quote_asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  price_tick NUMERIC(38,18) NOT NULL CHECK (price_tick > 0),
  quantity_step NUMERIC(38,18) NOT NULL CHECK (quantity_step > 0),
  min_quantity NUMERIC(38,18) NOT NULL CHECK (min_quantity > 0),
  status TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled','active','halted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (base_asset_id <> quote_asset_id)
);

CREATE TABLE IF NOT EXISTS ledger_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID REFERENCES app_users(id),
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  account_type TEXT NOT NULL CHECK (account_type IN ('user_available','user_locked','custody','fee_revenue','clearing')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_user_account_unique
  ON ledger_accounts(owner_user_id, asset_id, account_type)
  WHERE owner_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ledger_system_account_unique
  ON ledger_accounts(asset_id, account_type)
  WHERE owner_user_id IS NULL;

-- Enforce both account existence and asset ownership at the database layer.
-- A posting for BTC cannot be attached to a user's ETH ledger account.
CREATE UNIQUE INDEX IF NOT EXISTS ledger_accounts_id_asset_unique
  ON ledger_accounts(id, asset_id);

DO $$
BEGIN
  ALTER TABLE ledger_postings
    DROP CONSTRAINT IF EXISTS ledger_postings_account_fk;
  ALTER TABLE ledger_postings
    DROP CONSTRAINT IF EXISTS ledger_postings_account_asset_fk;
  ALTER TABLE ledger_postings
    ADD CONSTRAINT ledger_postings_account_asset_fk
    FOREIGN KEY (account_id, asset_key)
    REFERENCES ledger_accounts(id, asset_id);
END;
$$;

-- Reuse the canonical double-entry ledger from db/financial_rails.sql.
-- Apply that migration first; exchange trades reference ledger_journals.

CREATE TABLE IF NOT EXISTS exchange_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  market_id TEXT NOT NULL REFERENCES exchange_markets(id),
  client_order_id TEXT,
  side TEXT NOT NULL CHECK (side IN ('buy','sell')),
  order_type TEXT NOT NULL CHECK (order_type IN ('limit','market')),
  time_in_force TEXT NOT NULL DEFAULT 'GTC' CHECK (time_in_force IN ('GTC','IOC','FOK')),
  price NUMERIC(38,18) CHECK (price IS NULL OR price > 0),
  quantity NUMERIC(38,18) NOT NULL CHECK (quantity > 0),
  filled_quantity NUMERIC(38,18) NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','partially_filled','filled','cancelled','rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (filled_quantity <= quantity),
  CHECK ((order_type = 'market' AND price IS NULL) OR (order_type = 'limit' AND price IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS exchange_orders_client_id_unique
  ON exchange_orders(user_id, client_order_id) WHERE client_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS exchange_orders_book_idx
  ON exchange_orders(market_id, side, price, created_at)
  WHERE status IN ('open','partially_filled');

CREATE TABLE IF NOT EXISTS exchange_trades (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  market_id TEXT NOT NULL REFERENCES exchange_markets(id),
  maker_order_id UUID NOT NULL REFERENCES exchange_orders(id),
  taker_order_id UUID NOT NULL REFERENCES exchange_orders(id),
  price NUMERIC(38,18) NOT NULL CHECK (price > 0),
  quantity NUMERIC(38,18) NOT NULL CHECK (quantity > 0),
  buyer_fee NUMERIC(38,18) NOT NULL DEFAULT 0 CHECK (buyer_fee >= 0),
  seller_fee NUMERIC(38,18) NOT NULL DEFAULT 0 CHECK (seller_fee >= 0),
  ledger_journal_id UUID NOT NULL UNIQUE REFERENCES ledger_journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (maker_order_id <> taker_order_id)
);
CREATE INDEX IF NOT EXISTS exchange_trades_market_created_idx
  ON exchange_trades(market_id, created_at DESC);

CREATE TABLE IF NOT EXISTS exchange_idempotency_keys (
  user_id UUID NOT NULL REFERENCES app_users(id),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, idempotency_key)
);

COMMIT;
