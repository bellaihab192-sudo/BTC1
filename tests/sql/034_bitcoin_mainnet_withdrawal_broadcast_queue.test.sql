-- Broadcast queue is created only for durably signed executions and can be leased independently.
DO $$
BEGIN
  IF to_regclass('public.bitcoin_mainnet_withdrawal_broadcast_jobs') IS NULL THEN
    RAISE EXCEPTION 'Bitcoin Mainnet broadcast job queue is missing';
  END IF;
  IF to_regprocedure('public.claim_bitcoin_mainnet_withdrawal_broadcast_job(text,integer)') IS NULL THEN
    RAISE EXCEPTION 'Bitcoin Mainnet broadcast lease function is missing';
  END IF;
  IF to_regprocedure('public.enqueue_bitcoin_mainnet_withdrawal_broadcast_job()') IS NULL THEN
    RAISE EXCEPTION 'Bitcoin Mainnet signed-to-broadcast enqueue trigger function is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.bitcoin_mainnet_withdrawal_executions'::regclass
      AND tgname='bitcoin_mainnet_withdrawal_broadcast_enqueue'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet signed-to-broadcast trigger is missing';
  END IF;
END;
$$;
