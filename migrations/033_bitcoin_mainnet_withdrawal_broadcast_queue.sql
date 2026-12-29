-- Durable, independently leased queue for already-signed Bitcoin Mainnet transactions.
-- A transaction becomes broadcast-eligible only after raw bytes, TXID, and fee are committed.
BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_broadcast_jobs (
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
  CHECK ((status='leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status<>'leased' AND lease_owner IS NULL AND lease_expires_at IS NULL)),
  CHECK ((last_error_code IS NULL AND last_error_at IS NULL)
      OR (last_error_code IS NOT NULL AND last_error_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_broadcast_claim_idx
  ON bitcoin_mainnet_withdrawal_broadcast_jobs(available_at,created_at)
  WHERE status IN ('pending','retry');
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_broadcast_expired_lease_idx
  ON bitcoin_mainnet_withdrawal_broadcast_jobs(lease_expires_at)
  WHERE status='leased';

CREATE OR REPLACE FUNCTION enqueue_bitcoin_mainnet_withdrawal_broadcast_job()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status='signed_persisted' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO bitcoin_mainnet_withdrawal_broadcast_jobs(withdrawal_id,status)
    VALUES(NEW.withdrawal_id,'pending')
    ON CONFLICT(withdrawal_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bitcoin_mainnet_withdrawal_broadcast_enqueue ON bitcoin_mainnet_withdrawal_executions;
CREATE TRIGGER bitcoin_mainnet_withdrawal_broadcast_enqueue
AFTER UPDATE OF status ON bitcoin_mainnet_withdrawal_executions
FOR EACH ROW EXECUTE FUNCTION enqueue_bitcoin_mainnet_withdrawal_broadcast_job();

-- Backfill only fully persisted signed transactions; never infer a TXID.
INSERT INTO bitcoin_mainnet_withdrawal_broadcast_jobs(withdrawal_id,status)
SELECT withdrawal_id,'pending'
FROM bitcoin_mainnet_withdrawal_executions
WHERE status='signed_persisted'
  AND signed_raw_tx_hex IS NOT NULL
  AND expected_txid ~ '^[0-9a-f]{64}$'
ON CONFLICT(withdrawal_id) DO NOTHING;

CREATE OR REPLACE FUNCTION claim_bitcoin_mainnet_withdrawal_broadcast_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 120
) RETURNS TABLE(job_id uuid,withdrawal_id uuid,attempts integer)
LANGUAGE plpgsql
AS $$
DECLARE claimed bitcoin_mainnet_withdrawal_broadcast_jobs%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id))<3 OR length(p_worker_id)>128 THEN
    RAISE EXCEPTION 'valid broadcast worker identity is required';
  END IF;
  IF p_lease_seconds<15 OR p_lease_seconds>600 THEN
    RAISE EXCEPTION 'broadcast lease duration must be between 15 and 600 seconds';
  END IF;

  UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs
     SET status='retry',lease_owner=NULL,lease_expires_at=NULL,
         available_at=now(),updated_at=now(),
         last_error_code=COALESCE(last_error_code,'broadcast_worker_lease_expired'),
         last_error_at=COALESCE(last_error_at,now())
   WHERE status='leased' AND lease_expires_at<=now();

  SELECT * INTO claimed
    FROM bitcoin_mainnet_withdrawal_broadcast_jobs
   WHERE status IN ('pending','retry') AND available_at<=now()
   ORDER BY created_at,id
   FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE bitcoin_mainnet_withdrawal_broadcast_jobs
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
         attempts=attempts+1,updated_at=now()
   WHERE id=claimed.id
   RETURNING * INTO claimed;

  RETURN QUERY SELECT claimed.id,claimed.withdrawal_id,claimed.attempts;
END;
$$;

COMMIT;
