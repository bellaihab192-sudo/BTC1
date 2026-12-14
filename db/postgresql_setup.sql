-- BTC Exchange PostgreSQL bootstrap
-- Run with: psql "$POSTGRES_ADMIN_URL" -v ON_ERROR_STOP=1 -f db/postgresql_setup.sql
--
-- This file creates the PostgreSQL DATABASE and applies the currently compatible
-- core schema. It does not create a hosted PostgreSQL server or persist data in
-- GitHub. Provision PostgreSQL in Railway first, then run this script against it.
--
-- IMPORTANT: migrations/002_multichain_custody_staking.sql is intentionally NOT
-- included yet: it declares withdrawal_requests with a different shape from
-- db/financial_rails.sql. Applying both as-is would silently retain the first
-- table definition and leave the multi-chain withdrawal schema incomplete.
-- Resolve that migration collision before enabling multi-chain custody/withdrawals.

\set ON_ERROR_STOP on

-- Create the application database if it does not already exist.
SELECT format('CREATE DATABASE %I', 'btc_exchange')
WHERE NOT EXISTS (
  SELECT 1 FROM pg_database WHERE datname = 'btc_exchange'
)\gexec

\connect btc_exchange

-- Base financial records and double-entry ledger.
\ir financial_rails.sql

-- Spot exchange assets, markets, accounts, orders and trades.
\ir ../migrations/001_exchange_schema.sql

-- Post-apply sanity checks.
DO $$
BEGIN
  IF to_regclass('public.app_users') IS NULL
     OR to_regclass('public.ledger_journals') IS NULL
     OR to_regclass('public.exchange_assets') IS NULL
     OR to_regclass('public.exchange_orders') IS NULL
     OR to_regclass('public.exchange_trades') IS NULL THEN
    RAISE EXCEPTION 'BTC Exchange PostgreSQL schema verification failed';
  END IF;
END;
$$;

SELECT 'btc_exchange schema initialized' AS result;
