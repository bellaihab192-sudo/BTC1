BEGIN;

-- Durable, restart-safe withdrawal worker state. Unsigned PSBT material is not
-- spendable; finalized raw transactions are stored only as authenticated
-- ciphertext so a crash after signing can safely rebroadcast the same tx.
ALTER TABLE bitcoin_mainnet_withdrawals
  ADD COLUMN IF NOT EXISTS worker_lease_token UUID,
  ADD COLUMN IF NOT EXISTS worker_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS unsigned_psbt TEXT,
  ADD COLUMN IF NOT EXISTS draft_inputs JSONB,
  ADD COLUMN IF NOT EXISTS draft_fee_satoshis BIGINT,
  ADD COLUMN IF NOT EXISTS signed_raw_tx_ciphertext TEXT,
  ADD COLUMN IF NOT EXISTS signed_raw_tx_nonce TEXT,
  ADD COLUMN IF NOT EXISTS signed_raw_tx_tag TEXT,
  ADD COLUMN IF NOT EXISTS signed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname='bitcoin_mainnet_withdrawal_draft_fee_nonnegative'
      AND conrelid='public.bitcoin_mainnet_withdrawals'::regclass
  ) THEN
    ALTER TABLE bitcoin_mainnet_withdrawals
      ADD CONSTRAINT bitcoin_mainnet_withdrawal_draft_fee_nonnegative
      CHECK (draft_fee_satoshis IS NULL OR draft_fee_satoshis > 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname='bitcoin_mainnet_withdrawal_signed_ciphertext_complete'
      AND conrelid='public.bitcoin_mainnet_withdrawals'::regclass
  ) THEN
    ALTER TABLE bitcoin_mainnet_withdrawals
      ADD CONSTRAINT bitcoin_mainnet_withdrawal_signed_ciphertext_complete
      CHECK (
        (signed_raw_tx_ciphertext IS NULL AND signed_raw_tx_nonce IS NULL AND signed_raw_tx_tag IS NULL)
        OR
        (signed_raw_tx_ciphertext IS NOT NULL AND signed_raw_tx_nonce IS NOT NULL AND signed_raw_tx_tag IS NOT NULL)
      );
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_worker_lease_idx
  ON bitcoin_mainnet_withdrawals(status, worker_lease_until, created_at)
  WHERE status IN ('requested','reserved','signing','signed','broadcast','confirmed');

COMMIT;
