DO $$
DECLARE definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO definition
    FROM pg_constraint
   WHERE conrelid='public.bnb_to_native_btc_order_events'::regclass
     AND conname='bnb_to_native_btc_order_events_event_type_check';
  IF definition IS NULL OR definition NOT ILIKE '%source_tx_submitted%' THEN
    RAISE EXCEPTION 'reverse BNB transaction submission audit event is not enabled';
  END IF;
END;
$$;
