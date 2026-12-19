BEGIN;

-- A withdrawal that was broadcast or confirmed but is later conflicted/reorged
-- must no longer appear successful in the canonical customer-facing record.
ALTER TABLE multichain_withdrawal_requests
  DROP CONSTRAINT IF EXISTS multichain_withdrawal_requests_status_check;
ALTER TABLE multichain_withdrawal_requests
  ADD CONSTRAINT multichain_withdrawal_requests_status_check
  CHECK (status IN (
    'requested','reviewing','approved','broadcasting','broadcast',
    'confirmed','rejected','cancelled','failed','broadcast_unknown','manual_review'
  ));

CREATE OR REPLACE FUNCTION enforce_withdrawal_state_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.txid IS DISTINCT FROM OLD.txid AND OLD.txid IS NOT NULL THEN
    RAISE EXCEPTION 'withdrawal txid is immutable once recorded' USING ERRCODE='23514';
  END IF;
  IF NEW.txid IS DISTINCT FROM OLD.txid AND NEW.status <> 'broadcast' THEN
    RAISE EXCEPTION 'txid may only be recorded during the broadcast transition' USING ERRCODE='23514';
  END IF;
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status='requested' AND NEW.status IN ('reviewing','cancelled','rejected')) OR
    (OLD.status='reviewing' AND NEW.status IN ('approved','cancelled','rejected')) OR
    (OLD.status='approved' AND NEW.status IN ('broadcasting','cancelled','rejected')) OR
    (OLD.status='broadcasting' AND NEW.status IN ('broadcast','failed','broadcast_unknown','manual_review')) OR
    (OLD.status='broadcast_unknown' AND NEW.status IN ('broadcast','manual_review')) OR
    (OLD.status='broadcast' AND NEW.status IN ('confirmed','manual_review')) OR
    (OLD.status='confirmed' AND NEW.status='manual_review')
  ) THEN
    RAISE EXCEPTION 'invalid withdrawal state transition: % -> %', OLD.status, NEW.status
      USING ERRCODE='23514';
  END IF;
  IF NEW.status='broadcast' THEN
    IF NEW.txid IS NULL OR NEW.txid !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'broadcast requires a valid Bitcoin transaction id' USING ERRCODE='23514';
    END IF;
    NEW.broadcast_at := COALESCE(NEW.broadcast_at, now());
  END IF;
  IF NEW.status='confirmed' THEN
    IF OLD.status <> 'broadcast' OR NEW.txid IS NULL THEN
      RAISE EXCEPTION 'confirmation requires a previously broadcast transaction' USING ERRCODE='23514';
    END IF;
    NEW.confirmed_at := COALESCE(NEW.confirmed_at, now());
  END IF;
  NEW.updated_at := now();
  INSERT INTO withdrawal_state_events(withdrawal_id,from_status,to_status,txid)
    VALUES (OLD.id,OLD.status,NEW.status,NEW.txid);
  RETURN NEW;
END;
$$;

COMMIT;
