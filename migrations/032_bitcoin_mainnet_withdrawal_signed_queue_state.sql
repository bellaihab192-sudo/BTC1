-- Mark jobs whose signed bytes and locally derived TXID are durably stored.
-- This is a terminal signer-worker state; broadcasting remains a separate, disabled phase.
BEGIN;

ALTER TABLE bitcoin_mainnet_withdrawal_jobs
  DROP CONSTRAINT IF EXISTS bitcoin_mainnet_withdrawal_jobs_status_check;
ALTER TABLE bitcoin_mainnet_withdrawal_jobs
  ADD CONSTRAINT bitcoin_mainnet_withdrawal_jobs_status_check
  CHECK (status IN ('pending','leased','retry','signed','succeeded','blocked'));

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_jobs_signed_idx
  ON bitcoin_mainnet_withdrawal_jobs(updated_at)
  WHERE status='signed';

COMMIT;
