-- Migration 043: separate durable broadcast queue and reversible V31 settlement.
BEGIN;

-- Reorg is a durable withdrawal-request state; allow it before the observer
-- records the transaction's return to the mempool as broadcast again.
ALTER TABLE multichain_withdrawal_requests
  DROP CONSTRAINT IF EXISTS multichain_withdrawal_requests_status_check;
ALTER TABLE multichain_withdrawal_requests
  ADD CONSTRAINT multichain_withdrawal_requests_status_check
  CHECK (status IN ('requested','reviewing','approved','broadcasting','broadcast','confirmed','rejected','cancelled','failed','reorged'));

CREATE TABLE IF NOT EXISTS native_network_withdrawal_broadcast_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL UNIQUE
    REFERENCES native_network_withdrawal_executions(withdrawal_id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','leased','retry','succeeded','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error_code text,
  last_error_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status='leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status<>'leased' AND lease_owner IS NULL AND lease_expires_at IS NULL))
);
CREATE INDEX IF NOT EXISTS native_network_withdrawal_broadcast_claim_idx
  ON native_network_withdrawal_broadcast_jobs(available_at,created_at)
  WHERE status IN ('pending','retry');

CREATE OR REPLACE FUNCTION enqueue_native_network_withdrawal_broadcast_job()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='signed_persisted' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO native_network_withdrawal_broadcast_jobs(withdrawal_id,status)
    VALUES(NEW.withdrawal_id,'pending')
    ON CONFLICT(withdrawal_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS native_network_withdrawal_broadcast_enqueue ON native_network_withdrawal_executions;
CREATE TRIGGER native_network_withdrawal_broadcast_enqueue
AFTER UPDATE OF status ON native_network_withdrawal_executions
FOR EACH ROW EXECUTE FUNCTION enqueue_native_network_withdrawal_broadcast_job();

CREATE OR REPLACE FUNCTION claim_native_network_withdrawal_broadcast_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 120
) RETURNS TABLE(job_id uuid,withdrawal_id uuid,attempts integer)
LANGUAGE plpgsql AS $$
DECLARE claimed native_network_withdrawal_broadcast_jobs%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id))<3 OR length(p_worker_id)>128 THEN
    RAISE EXCEPTION 'valid native broadcast worker identity is required';
  END IF;
  IF p_lease_seconds<15 OR p_lease_seconds>600 THEN
    RAISE EXCEPTION 'native broadcast lease must be between 15 and 600 seconds';
  END IF;
  UPDATE native_network_withdrawal_broadcast_jobs
     SET status='retry',lease_owner=NULL,lease_expires_at=NULL,available_at=now(),
         last_error_code=COALESCE(last_error_code,'broadcast_lease_expired'),
         last_error_at=COALESCE(last_error_at,now()),updated_at=now()
   WHERE status='leased' AND lease_expires_at<=now();
  SELECT * INTO claimed FROM native_network_withdrawal_broadcast_jobs
   WHERE status IN ('pending','retry') AND available_at<=now()
   ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE native_network_withdrawal_broadcast_jobs
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
         attempts=native_network_withdrawal_broadcast_jobs.attempts+1,updated_at=now()
   WHERE id=claimed.id RETURNING * INTO claimed;
  RETURN QUERY SELECT claimed.id,claimed.withdrawal_id,claimed.attempts;
END;
$$;

CREATE OR REPLACE FUNCTION mark_native_network_withdrawal_broadcast(
  p_withdrawal_id uuid,
  p_txid text
) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE e native_network_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_txid !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid V31 transaction id'; END IF;
  SELECT * INTO e FROM native_network_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status NOT IN ('signed_persisted','broadcast','confirming','reorged')
     OR e.expected_txid<>p_txid THEN
    RAISE EXCEPTION 'broadcast TXID does not match the persisted V31 signed transaction';
  END IF;
  UPDATE native_network_withdrawal_executions
     SET observed_txid=p_txid,status='broadcast',confirmations=0,
         block_hash=NULL,block_height=NULL,last_observed_at=now(),updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status='broadcast',txid=p_txid,updated_at=now()
   WHERE id=p_withdrawal_id AND status IN ('approved','broadcasting','broadcast','reorged');
  UPDATE native_network_withdrawal_utxo_reservations
     SET status='broadcast',updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id AND status IN ('reserved','signed','reorged');
END;
$$;

CREATE OR REPLACE FUNCTION reverse_native_network_withdrawal_settlement(
  p_withdrawal_id uuid
) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  e native_network_withdrawal_executions%ROWTYPE;
  w multichain_withdrawal_requests%ROWTYPE;
  reversal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w FROM multichain_withdrawal_requests WHERE id=p_withdrawal_id FOR UPDATE;
  SELECT * INTO e FROM native_network_withdrawal_executions WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF w.id IS NULL OR e.withdrawal_id IS NULL OR e.status<>'reorged' THEN RETURN false; END IF;
  IF e.settlement_journal_id IS NULL THEN RETURN true; END IF;
  IF e.reversal_journal_id IS NOT NULL THEN RETURN true; END IF;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(reversal_id,'native_network_withdrawal_reorg_reversal:' || e.settlement_journal_id::text,w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  SELECT gen_random_uuid(),reversal_id,account_id,asset_key,-amount_base_units
    FROM ledger_postings WHERE journal_id=e.settlement_journal_id;
  UPDATE ledger_journals SET status='posted' WHERE id=reversal_id;
  UPDATE ledger_journals SET status='reversed' WHERE id=e.settlement_journal_id;
  UPDATE native_network_withdrawal_executions
     SET reversal_journal_id=reversal_id,settlement_journal_id=NULL,
         updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status='reorged',confirmed_at=NULL,updated_at=now()
   WHERE id=p_withdrawal_id;
  UPDATE native_network_withdrawal_utxo_reservations
     SET status='reorged',updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id AND status='spent';
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'v31_native_withdrawal_reorg_reversal','completed',
    jsonb_build_object('prior_settlement_journal_id',e.settlement_journal_id,
      'reversal_journal_id',reversal_id,'txid',e.observed_txid));
  RETURN true;
END;
$$;

COMMIT;
