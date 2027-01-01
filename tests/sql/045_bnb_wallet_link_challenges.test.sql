DO $$
BEGIN
  IF to_regclass('public.bnb_wallet_link_challenges') IS NULL THEN
    RAISE EXCEPTION 'BNB wallet-link challenge table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='bnb_wallet_link_challenges'
      AND column_name='user_id' AND is_nullable='NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='bnb_wallet_link_challenges'
      AND column_name='nonce_hash' AND is_nullable='NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND indexname='wallet_links_bnb_address_ci'
  ) THEN
    RAISE EXCEPTION 'BNB wallet-link challenge constraints or normalized address index are missing';
  END IF;
END;
$$;
