-- Durable work queue (migration 030) for the Bitcoin Mainnet withdrawal executor.
-- Jobs are enqueued by the approval transaction in the API/worker integration.
-- This migration does not enable broadcasting or create custody keys.

BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL UNIQUE
    REFERENCES bitcoin_mainnet_withdrawal_executions(withdrawal_id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','leased','retry','succeeded','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error_code text,
  last_error_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status <> 'leased' AND lease_owner IS NULL AND lease_expires_at IS NULL)),
  CHECK ((last_error_code IS NULL AND last_error_at IS NULL)
      OR (last_error_code IS NOT NULL AND last_error_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_jobs_claim_idx
  ON bitcoin_mainnet_withdrawal_jobs(available_at, created_at)
  WHERE status IN ('pending','retry');

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_jobs_expired_lease_idx
  ON bitcoin_mainnet_withdrawal_jobs(lease_expires_at)
  WHERE status = 'leased';

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_jobs_status_idx
  ON bitcoin_mainnet_withdrawal_jobs(status, updated_at);

COMMIT;
