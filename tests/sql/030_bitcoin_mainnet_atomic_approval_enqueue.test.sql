-- Migration 030 assertions: approval must atomically enqueue and worker claims must lease safely.
DO $$
DECLARE fn text;
BEGIN
  IF to_regprocedure('public.claim_bitcoin_mainnet_withdrawal_job(text,integer)') IS NULL THEN
    RAISE EXCEPTION 'withdrawal job claim function is missing';
  END IF;
  SELECT pg_get_functiondef('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)'::regprocedure) INTO fn;
  IF position('INSERT INTO bitcoin_mainnet_withdrawal_jobs' IN fn)=0 THEN
    RAISE EXCEPTION 'approval function does not enqueue a durable withdrawal job';
  END IF;
  IF position('FOR UPDATE OF r SKIP LOCKED' IN fn)=0 THEN
    RAISE EXCEPTION 'approval function must lock reserve UTXOs with SKIP LOCKED';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks WHERE id='bitcoin-mainnet' AND withdrawal_enabled IS FALSE
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawals must remain disabled';
  END IF;
END;
$$;