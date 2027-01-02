DO $$
DECLARE
  definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
    FROM pg_constraint
   WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
     AND conname='bnb_to_native_btc_tx_hash_event_index_guard';
  IF definition IS NULL OR definition NOT ILIKE '%source_event_index IS NULL%' THEN
    RAISE EXCEPTION 'BNB transaction hash must be allowed before the transfer log index is resolved';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname='public' AND tablename='bnb_to_native_btc_orders'
       AND indexname='bnb_to_native_btc_pending_tx_hash_uidx'
  ) THEN
    RAISE EXCEPTION 'pending BNB transaction hash uniqueness index is missing';
  END IF;
END;
$$;
