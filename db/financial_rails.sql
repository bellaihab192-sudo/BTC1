-- Financial rails foundation. PostgreSQL 14+.
-- This migration defines durable records only; it does not itself credit funds,
-- sign withdrawals, bridge assets, or execute swaps.
BEGIN;

CREATE TABLE IF NOT EXISTS app_users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','locked','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id),
  token_hash BYTEA NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_expiry ON auth_sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS wallet_links (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id),
  chain_key TEXT NOT NULL CHECK (chain_key IN ('btc-native','bitcoin-mainnet','ethereum','bnb-smart-chain')),
  address TEXT NOT NULL,
  verified_at TIMESTAMPTZ,
  verification_method TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(chain_key, address)
);

-- Deposit addresses must be individually assigned. A shared EVM address cannot
-- safely identify which account owns a deposit unless a chain-specific memo exists.
CREATE TABLE IF NOT EXISTS deposit_addresses (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id),
  chain_key TEXT NOT NULL CHECK (chain_key IN ('btc-native','bitcoin-mainnet','ethereum','bnb-smart-chain')),
  address TEXT NOT NULL,
  derivation_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired','quarantined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(chain_key, address)
);
CREATE INDEX IF NOT EXISTS deposit_addresses_user ON deposit_addresses(user_id, chain_key);

CREATE TABLE IF NOT EXISTS chain_observations (
  id UUID PRIMARY KEY,
  chain_key TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  event_index BIGINT NOT NULL DEFAULT 0,
  block_height BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  from_address TEXT,
  to_address TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  canonical BOOLEAN NOT NULL DEFAULT TRUE,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(chain_key, tx_hash, event_index)
);

CREATE TABLE IF NOT EXISTS deposit_records (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id),
  deposit_address_id UUID NOT NULL REFERENCES deposit_addresses(id),
  observation_id UUID NOT NULL UNIQUE REFERENCES chain_observations(id),
  status TEXT NOT NULL CHECK (status IN ('observed','confirming','finalized','rejected','reorged','manual_review')),
  credited_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deposits_user_created ON deposit_records(user_id, created_at DESC);

-- Double-entry ledger. Every posted journal must balance per asset_key.
CREATE TABLE IF NOT EXISTS ledger_journals (
  id UUID PRIMARY KEY,
  reference_type TEXT NOT NULL,
  reference_id UUID NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','posted','reversed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(reference_type, reference_id)
);
CREATE TABLE IF NOT EXISTS ledger_postings (
  id UUID PRIMARY KEY,
  journal_id UUID NOT NULL REFERENCES ledger_journals(id),
  account_id UUID NOT NULL,
  asset_key TEXT NOT NULL,
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units <> 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ledger_postings_account_asset ON ledger_postings(account_id, asset_key);

CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id),
  chain_key TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  destination TEXT NOT NULL,
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  fee_base_units NUMERIC(78,0) NOT NULL CHECK (fee_base_units >= 0),
  status TEXT NOT NULL CHECK (status IN ('requested','risk_review','approved','signed','broadcast','confirmed','rejected','cancelled','failed')),
  tx_hash TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS swap_orders (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES app_users(id),
  source_chain TEXT NOT NULL,
  source_asset TEXT NOT NULL,
  destination_chain TEXT NOT NULL,
  destination_asset TEXT NOT NULL,
  amount_in_base_units NUMERIC(78,0) NOT NULL CHECK (amount_in_base_units > 0),
  min_amount_out_base_units NUMERIC(78,0) NOT NULL CHECK (min_amount_out_base_units > 0),
  quote_provider TEXT NOT NULL,
  quote_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('quoted','submitted','settling','completed','refunded','failed','expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS liquidity_snapshots (
  id UUID PRIMARY KEY,
  chain_key TEXT NOT NULL,
  venue TEXT NOT NULL,
  pool_address TEXT NOT NULL,
  asset0 TEXT NOT NULL,
  asset1 TEXT NOT NULL,
  reserve0_base_units NUMERIC(78,0) NOT NULL CHECK (reserve0_base_units >= 0),
  reserve1_base_units NUMERIC(78,0) NOT NULL CHECK (reserve1_base_units >= 0),
  block_height BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(chain_key, pool_address, block_hash)
);

-- Enforce the double-entry invariant at transaction commit time. A posted
-- journal must contain at least two postings and balance independently
-- for every asset. Deferred checks allow all postings to be inserted in one
-- transaction before the journal is marked posted.
CREATE OR REPLACE FUNCTION enforce_posted_journal_balance()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  target_journal UUID;
  target_status TEXT;
BEGIN
  IF TG_TABLE_NAME = 'ledger_journals' THEN
    target_journal := COALESCE(NEW.id, OLD.id);
  ELSE
    target_journal := COALESCE(NEW.journal_id, OLD.journal_id);
  END IF;
  SELECT status INTO target_status
  FROM ledger_journals
  WHERE id = target_journal;

  IF target_status = 'posted' THEN
    IF (SELECT COUNT(*) FROM ledger_postings WHERE journal_id = target_journal) < 2
       OR EXISTS (
         SELECT asset_key
         FROM ledger_postings
         WHERE journal_id = target_journal
         GROUP BY asset_key
         HAVING SUM(amount_base_units) <> 0
       ) THEN
      RAISE EXCEPTION 'posted journal % is not balanced per asset', target_journal
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS ledger_journal_balance_on_status ON ledger_journals;
CREATE CONSTRAINT TRIGGER ledger_journal_balance_on_status
AFTER INSERT OR UPDATE ON ledger_journals
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION enforce_posted_journal_balance();

DROP TRIGGER IF EXISTS ledger_posting_balance_on_change ON ledger_postings;
CREATE CONSTRAINT TRIGGER ledger_posting_balance_on_change
AFTER INSERT OR UPDATE OR DELETE ON ledger_postings
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION enforce_posted_journal_balance();

-- Ledger postings are append-only. New postings are accepted only while
-- their journal is pending; posted history is corrected with a new journal.
CREATE OR REPLACE FUNCTION guard_ledger_posting_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  journal_status TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'ledger postings are append-only';
  END IF;

  SELECT status INTO journal_status
  FROM ledger_journals
  WHERE id = NEW.journal_id
  FOR UPDATE;

  IF journal_status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'postings may only be added to a pending journal';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ledger_postings_guard_mutation ON ledger_postings;
CREATE TRIGGER ledger_postings_guard_mutation
BEFORE INSERT OR UPDATE OR DELETE ON ledger_postings
FOR EACH ROW EXECUTE FUNCTION guard_ledger_posting_mutation();

COMMIT;
