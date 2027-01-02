-- Migration 049: record user-submitted BNB transaction hashes in the reverse-conversion audit trail.
BEGIN;

ALTER TABLE public.bnb_to_native_btc_order_events
  DROP CONSTRAINT IF EXISTS bnb_to_native_btc_order_events_event_type_check;

ALTER TABLE public.bnb_to_native_btc_order_events
  ADD CONSTRAINT bnb_to_native_btc_order_events_event_type_check
  CHECK (event_type IN (
    'quote_created','source_tx_submitted','source_detected','source_confirmed','source_reorged',
    'approval_recorded','native_withdrawal_linked','native_withdrawal_confirmed',
    'expired','rejected','cancelled'
  ));

COMMIT;
