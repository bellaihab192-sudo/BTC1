-- Migration 032 assertions: signed jobs are a distinct pre-broadcast state.
DO $$
DECLARE constraint_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO constraint_def
    FROM pg_constraint
   WHERE conrelid='public.bitcoin_mainnet_withdrawal_jobs'::regclass
     AND conname='bitcoin_mainnet_withdrawal_jobs_status_check';
  IF constraint_def IS NULL OR position('signed' IN constraint_def)=0 THEN
    RAISE EXCEPTION 'withdrawal queue does not support the signed pre-broadcast state';
  END IF;
  IF to_regprocedure('public.persist_bitcoin_mainnet_signed_withdrawal(uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'durable signed transaction persistence function is missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM exchange_networks WHERE id='bitcoin-mainnet' AND withdrawal_enabled IS FALSE) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawals must remain disabled';
  END IF;
END;
$$;
