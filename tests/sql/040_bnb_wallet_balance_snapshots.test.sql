DO $$
BEGIN
  IF to_regclass('public.bnb_wallet_balance_snapshots') IS NULL THEN
    RAISE EXCEPTION 'bnb_wallet_balance_snapshots missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND tablename='bnb_wallet_balance_snapshots'
      AND indexname='bnb_wallet_balance_snapshots_pkey'
  ) THEN
    RAISE EXCEPTION 'BNB wallet snapshot primary key missing';
  END IF;
END;
$$;
SELECT 'BNB wallet snapshot schema verified' AS result;
