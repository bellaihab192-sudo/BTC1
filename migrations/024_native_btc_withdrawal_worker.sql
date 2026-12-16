BEGIN;

ALTER TABLE multichain_withdrawal_requests
  ADD COLUMN IF NOT EXISTS signed_transaction JSONB,
  ADD COLUMN IF NOT EXISTS worker_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS worker_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS worker_lease_token UUID,
  ADD COLUMN IF NOT EXISTS worker_last_error TEXT,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS last_broadcast_attempt_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.multichain_withdrawal_requests'::regclass
      AND conname='native_withdrawal_signed_transaction_object_chk'
  ) THEN
    ALTER TABLE multichain_withdrawal_requests
      ADD CONSTRAINT native_withdrawal_signed_transaction_object_chk
      CHECK (signed_transaction IS NULL OR jsonb_typeof(signed_transaction)='object');
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS native_btc_withdrawal_worker_queue_idx
  ON multichain_withdrawal_requests(status,next_attempt_at,created_at)
  WHERE network_id='btc-native' AND status IN ('approved','broadcasting');

COMMIT;
