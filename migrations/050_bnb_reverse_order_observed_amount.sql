-- Migration 050: persist the exact BNB source amount proven by the canonical receipt/log.
BEGIN;

ALTER TABLE public.bnb_to_native_btc_orders
  ADD COLUMN IF NOT EXISTS source_observed_amount_base_units numeric(78,0);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
       AND conname='bnb_to_native_btc_observed_amount_evidence_guard'
  ) THEN
    ALTER TABLE public.bnb_to_native_btc_orders
      ADD CONSTRAINT bnb_to_native_btc_observed_amount_evidence_guard
      CHECK (
        source_observed_amount_base_units IS NULL
        OR (source_observed_amount_base_units >= min_source_amount_base_units
            AND source_observed_amount_base_units <= source_amount_base_units)
      );
  END IF;
END;
$$;

COMMIT;
