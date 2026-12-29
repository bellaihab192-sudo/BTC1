-- Post-migration assertions for the durable Bitcoin Mainnet withdrawal executor queue.
DO $$
BEGIN
  IF to_regclass('public.bitcoin_mainnet_withdrawal_jobs') IS NULL THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawal job queue is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname='public'
       AND indexname='bitcoin_mainnet_withdrawal_jobs_claim_idx'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname='public'
       AND indexname='bitcoin_mainnet_withdrawal_jobs_expired_lease_idx'
  ) THEN
    RAISE EXCEPTION 'withdrawal queue claim or lease recovery index is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid='public.bitcoin_mainnet_withdrawal_jobs'::regclass
       AND contype='f'
       AND confrelid='public.bitcoin_mainnet_withdrawal_executions'::regclass
  ) THEN
    RAISE EXCEPTION 'withdrawal queue must reference a persisted execution';
  END IF;

  IF EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='bitcoin-mainnet' AND withdrawal_enabled IS TRUE
  ) THEN
    RAISE EXCEPTION 'migration 029 must not enable Bitcoin Mainnet withdrawals';
  END IF;
END;
$$;
