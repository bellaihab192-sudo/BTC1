-- Migration 048: permit a submitted BNB transaction hash before the observer resolves its ERC-20 log index.
-- The order remains unconfirmed until receipt, transfer event, canonical block and finality are verified.
BEGIN;

DO $$
DECLARE
  constraint_row record;
BEGIN
  FOR constraint_row IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
       AND contype='c'
       AND pg_get_constraintdef(oid) ILIKE '%source_tx_hash%'
       AND pg_get_constraintdef(oid) ILIKE '%source_event_index%'
  LOOP
    EXECUTE format('ALTER TABLE public.bnb_to_native_btc_orders DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.bnb_to_native_btc_orders
  ADD CONSTRAINT bnb_to_native_btc_tx_hash_event_index_guard
  CHECK (source_event_index IS NULL OR source_tx_hash IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS bnb_to_native_btc_pending_tx_hash_uidx
  ON public.bnb_to_native_btc_orders(source_chain_id,source_tx_hash)
  WHERE source_tx_hash IS NOT NULL AND source_event_index IS NULL;

COMMIT;
