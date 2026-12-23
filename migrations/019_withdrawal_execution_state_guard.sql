BEGIN;

-- Durable execution audit and database-enforced withdrawal state machine.
CREATE TABLE IF NOT EXISTS withdrawal_state_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES multichain_withdrawal_requests(id),
  from_status text NOT NULL,
  to_status text NOT NULL,
  txid text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS withdrawal_state_events_request_idx
  ON withdrawal_state_events(withdrawal_id, created_at);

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
    (OLD.status='broadcasting' AND NEW.status IN ('broadcast','failed')) OR
    (OLD.status='broadcast' AND NEW.status='confirmed')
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

DROP TRIGGER IF EXISTS multichain_withdrawal_state_guard ON multichain_withdrawal_requests;
CREATE TRIGGER multichain_withdrawal_state_guard
BEFORE UPDATE OF status, txid ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION enforce_withdrawal_state_transition();

COMMIT;
