-- Settlement migration 029 assertions: finalized withdrawal settlement and append-only reorg reversal.
DO $$
BEGIN
  IF to_regprocedure('public.record_bitcoin_mainnet_withdrawal_fee(uuid,numeric)') IS NULL
     OR to_regprocedure('public.settle_bitcoin_mainnet_withdrawal(uuid,numeric)') IS NULL
     OR to_regprocedure('public.reverse_bitcoin_mainnet_withdrawal_settlement(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawal settlement/reorg functions are missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='bitcoin_mainnet_withdrawal_executions'
       AND column_name='actual_fee_satoshis'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='bitcoin_mainnet_withdrawal_executions'
       AND column_name='settlement_journal_id'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='bitcoin_mainnet_withdrawal_executions'
       AND column_name='reversal_journal_id'
  ) THEN
    RAISE EXCEPTION 'withdrawal settlement persistence columns are missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='bitcoin-mainnet' AND withdrawal_enabled IS FALSE
  ) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet withdrawals must remain disabled until live custody validation';
  END IF;
END;
$$;
