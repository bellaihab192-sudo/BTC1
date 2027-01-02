DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='bnb_to_native_btc_orders'
      AND column_name='source_observed_amount_base_units'
  ) THEN
    RAISE EXCEPTION 'observed source amount must exist before the 047 audit trigger can execute';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid='public.enforce_bnb_to_native_btc_order_guard()'::regprocedure
      AND prosrc LIKE '%source_observed_amount_base_units%'
  ) THEN
    RAISE EXCEPTION 'reverse conversion audit trigger must retain the observed amount field';
  END IF;
  IF to_regprocedure('public.enforce_bnb_to_native_btc_order_guard()') IS NULL THEN
    RAISE EXCEPTION 'reverse BNB-to-native BTC order guard function is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid='public.bnb_to_native_btc_orders'::regclass
      AND tgname='bnb_to_native_btc_order_guard'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'reverse BNB-to-native BTC order guard trigger is missing';
  END IF;
  IF to_regprocedure('public.record_bnb_to_native_btc_order_created()') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_trigger
       WHERE tgrelid='public.bnb_to_native_btc_orders'::regclass
         AND tgname='bnb_to_native_btc_order_created_event' AND NOT tgisinternal
     ) THEN
    RAISE EXCEPTION 'reverse conversion quote-created audit trigger is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid='public.enforce_bnb_to_native_btc_order_guard()'::regprocedure
      AND prosrc LIKE '%source transaction identity is immutable%'
      AND prosrc LIKE '%chain-56 asset registry%'
      AND prosrc LIKE '%invalid reverse conversion order transition%'
  ) THEN
    RAISE EXCEPTION 'reverse conversion guard does not enforce all required safety rules';
  END IF;
END;
$$;
