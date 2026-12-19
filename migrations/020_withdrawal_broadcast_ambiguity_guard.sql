BEGIN;

-- A timed-out broadcast is ambiguous: the node may have accepted the transaction.
-- Keep funds reserved until an independent lookup resolves the outcome.
ALTER TABLE multichain_withdrawal_requests
  DROP CONSTRAINT IF EXISTS multichain_withdrawal_requests_status_check;
ALTER TABLE multichain_withdrawal_requests
  ADD CONSTRAINT multichain_withdrawal_requests_status_check
  CHECK (status IN ('requested','reviewing','approved','broadcasting','broadcast_unknown','broadcast','confirmed','rejected','cancelled','failed'));

ALTER TABLE multichain_withdrawal_requests
  ADD COLUMN IF NOT EXISTS broadcast_resolution text
    CHECK (broadcast_resolution IS NULL OR broadcast_resolution IN ('accepted','not_broadcast','unknown')),
  ADD COLUMN IF NOT EXISTS broadcast_resolution_ref text;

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
    (OLD.status='broadcasting' AND NEW.status IN ('broadcast','broadcast_unknown','failed')) OR
    (OLD.status='broadcast_unknown' AND NEW.status IN ('broadcast','failed')) OR
    (OLD.status='broadcast' AND NEW.status='confirmed')
  ) THEN
    RAISE EXCEPTION 'invalid withdrawal state transition: % -> %', OLD.status, NEW.status
      USING ERRCODE='23514';
  END IF;

  IF NEW.status='broadcast' THEN
    IF NEW.txid IS NULL OR NEW.txid !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'broadcast requires a valid Bitcoin transaction id' USING ERRCODE='23514';
    END IF;
    IF NEW.broadcast_resolution IS DISTINCT FROM 'accepted' OR length(COALESCE(NEW.broadcast_resolution_ref,'')) < 8 THEN
      RAISE EXCEPTION 'broadcast requires accepted outcome evidence' USING ERRCODE='23514';
    END IF;
    NEW.broadcast_at := COALESCE(NEW.broadcast_at, now());
  END IF;

  IF NEW.status='broadcast_unknown' THEN
    IF NEW.broadcast_resolution IS DISTINCT FROM 'unknown' OR length(COALESCE(NEW.broadcast_resolution_ref,'')) < 8 THEN
      RAISE EXCEPTION 'ambiguous broadcast requires a durable observer reference' USING ERRCODE='23514';
    END IF;
  END IF;

  IF NEW.status='failed' THEN
    IF NEW.broadcast_resolution IS DISTINCT FROM 'not_broadcast' OR length(COALESCE(NEW.broadcast_resolution_ref,'')) < 8 THEN
      RAISE EXCEPTION 'failed withdrawal requires evidence that transaction was not broadcast' USING ERRCODE='23514';
    END IF;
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
