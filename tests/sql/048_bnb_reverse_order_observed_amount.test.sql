DO $$
DECLARE definition text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='bnb_to_native_btc_orders'
       AND column_name='source_observed_amount_base_units'
  ) THEN
    RAISE EXCEPTION 'observed BNB source amount evidence column is missing';
  END IF;
  SELECT pg_get_constraintdef(oid) INTO definition
    FROM pg_constraint
   WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
     AND conname='bnb_to_native_btc_observed_amount_evidence_guard';
  IF definition IS NULL OR definition NOT ILIKE '%min_source_amount_base_units%'
     OR definition NOT ILIKE '%source_amount_base_units%' THEN
    RAISE EXCEPTION 'observed BNB source amount quote-bound guard is missing';
  END IF;
END;
$$;
