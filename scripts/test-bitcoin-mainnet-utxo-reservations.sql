-- Schema contract test: quote metadata must use the canonical approval-owned UTXO table.
-- This is a schema smoke test, not a concurrency or signing integration test.
BEGIN;
DO $$
BEGIN
  IF to_regclass('public.bitcoin_mainnet_withdrawal_quotes') IS NULL THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawal quote table is missing';
  END IF;
  IF to_regclass('public.bitcoin_mainnet_withdrawal_utxo_reservations') IS NULL THEN
    RAISE EXCEPTION 'canonical Bitcoin Mainnet UTXO reservation table is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='bitcoin_mainnet_withdrawal_utxo_reservations' AND column_name='withdrawal_id')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='bitcoin_mainnet_withdrawal_utxo_reservations' AND column_name='output_index')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public'
    AND table_name='bitcoin_mainnet_withdrawal_utxo_reservations' AND column_name='amount_satoshis') THEN
    RAISE EXCEPTION 'canonical UTXO reservation columns do not match the worker contract';
  END IF;
  IF to_regclass('public.mainnet_withdrawal_reservations') IS NOT NULL THEN
    RAISE EXCEPTION 'parallel legacy user-balance reservation table must not be installed';
  END IF;
  IF to_regprocedure('public.reserve_bitcoin_mainnet_withdrawal_utxos(uuid,uuid,text,numeric,numeric,numeric,numeric,integer,timestamp with time zone,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'canonical quote validation function is missing';
  END IF;
END;
$$;
ROLLBACK;
