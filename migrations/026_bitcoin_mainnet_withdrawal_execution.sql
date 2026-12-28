-- Durable Bitcoin Mainnet withdrawal execution, UTXO reservations, audit events, and recovery outbox.
-- Schema only: does not enable withdrawals, mutate balances, sign, or broadcast.
BEGIN;
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_executions (
 request_id uuid PRIMARY KEY REFERENCES multichain_withdrawal_requests(id),
 network_id text NOT NULL DEFAULT 'bitcoin-mainnet' CHECK(network_id='bitcoin-mainnet'),
 idempotency_key text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'created' CHECK(status IN ('created','reserved','psbt_created','signed','broadcast','confirming','confirmed','failed','cancelled','reorged','manual_review')),
 amount_satoshis bigint NOT NULL CHECK(amount_satoshis>0),
 approved_fee_ceiling_satoshis bigint NOT NULL CHECK(approved_fee_ceiling_satoshis>=0),
 actual_fee_satoshis bigint CHECK(actual_fee_satoshis IS NULL OR actual_fee_satoshis>=0),
 psbt_sha256 text CHECK(psbt_sha256 IS NULL OR psbt_sha256 ~ '^[0-9a-f]{64}$'),
 txid text CHECK(txid IS NULL OR txid ~ '^[0-9a-f]{64}$'),
 confirmations integer NOT NULL DEFAULT 0 CHECK(confirmations>=0),
 block_hash text CHECK(block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
 block_height bigint CHECK(block_height IS NULL OR block_height>=0),
 worker_lease_owner text, worker_lease_until timestamptz,
 attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
 last_error_code text, last_error_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 broadcast_at timestamptz, finalized_at timestamptz,
 UNIQUE(network_id,txid),
 CHECK(status NOT IN ('broadcast','confirming','confirmed') OR txid IS NOT NULL),
 CHECK(status <> 'confirmed' OR (confirmations>=6 AND block_hash IS NOT NULL AND finalized_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_execution_queue_idx
 ON bitcoin_mainnet_withdrawal_executions(status,worker_lease_until,created_at)
 WHERE status IN ('created','reserved','psbt_created','signed','broadcast','confirming','reorged');

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 request_id uuid NOT NULL REFERENCES bitcoin_mainnet_withdrawal_executions(request_id),
 txid text NOT NULL, output_index bigint NOT NULL,
 status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','signed','broadcast','released','spent','manual_review')),
 reserved_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz,
 UNIQUE(request_id,txid,output_index),
 FOREIGN KEY(txid,output_index) REFERENCES bitcoin_mainnet_reserve_utxos(txid,output_index),
 CHECK((status='released' AND released_at IS NOT NULL) OR status<>'released')
);
CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_one_active_reservation_per_utxo
 ON bitcoin_mainnet_withdrawal_utxo_reservations(txid,output_index)
 WHERE status IN ('reserved','signed','broadcast','manual_review');
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_reservations_request_idx
 ON bitcoin_mainnet_withdrawal_utxo_reservations(request_id,status);

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 request_id uuid NOT NULL REFERENCES bitcoin_mainnet_withdrawal_executions(request_id),
 event_type text NOT NULL, from_status text, to_status text,
 actor text NOT NULL, details jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_events_request_idx
 ON bitcoin_mainnet_withdrawal_events(request_id,created_at);
CREATE OR REPLACE FUNCTION guard_bitcoin_mainnet_withdrawal_event_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Bitcoin Mainnet withdrawal events are append-only'; END;
$$;
DROP TRIGGER IF EXISTS bitcoin_mainnet_withdrawal_events_append_only ON bitcoin_mainnet_withdrawal_events;
CREATE TRIGGER bitcoin_mainnet_withdrawal_events_append_only
 BEFORE UPDATE OR DELETE ON bitcoin_mainnet_withdrawal_events
 FOR EACH ROW EXECUTE FUNCTION guard_bitcoin_mainnet_withdrawal_event_append_only();

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_outbox (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 request_id uuid NOT NULL REFERENCES bitcoin_mainnet_withdrawal_executions(request_id),
 event_type text NOT NULL CHECK(event_type IN ('prepare','sign','broadcast','track_confirmation','recover')),
 idempotency_key text NOT NULL UNIQUE,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','completed','retry','dead_letter')),
 available_at timestamptz NOT NULL DEFAULT now(), lease_owner text, lease_until timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 last_error text, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_outbox_ready_idx
 ON bitcoin_mainnet_withdrawal_outbox(status,available_at,lease_until)
 WHERE status IN ('pending','retry','processing');

CREATE OR REPLACE FUNCTION guard_bitcoin_mainnet_withdrawal_transition()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.status=NEW.status THEN RETURN NEW; END IF;
 IF NOT (
  (OLD.status='created' AND NEW.status IN ('reserved','cancelled','failed','manual_review')) OR
  (OLD.status='reserved' AND NEW.status IN ('psbt_created','cancelled','failed','manual_review')) OR
  (OLD.status='psbt_created' AND NEW.status IN ('signed','failed','manual_review')) OR
  (OLD.status='signed' AND NEW.status IN ('broadcast','failed','manual_review')) OR
  (OLD.status='broadcast' AND NEW.status IN ('confirming','confirmed','reorged','manual_review')) OR
  (OLD.status='confirming' AND NEW.status IN ('confirmed','reorged','manual_review')) OR
  (OLD.status='reorged' AND NEW.status IN ('confirming','confirmed','manual_review')) OR
  (OLD.status='manual_review' AND NEW.status IN ('reserved','confirming','failed','cancelled'))
 ) THEN RAISE EXCEPTION 'invalid Bitcoin Mainnet withdrawal transition: % -> %',OLD.status,NEW.status USING ERRCODE='23514'; END IF;
 NEW.updated_at:=now(); RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bitcoin_mainnet_withdrawal_transition_guard ON bitcoin_mainnet_withdrawal_executions;
CREATE TRIGGER bitcoin_mainnet_withdrawal_transition_guard
 BEFORE UPDATE OF status ON bitcoin_mainnet_withdrawal_executions
 FOR EACH ROW EXECUTE FUNCTION guard_bitcoin_mainnet_withdrawal_transition();

-- Require an approved Bitcoin Mainnet request and exact satoshi amount.
CREATE OR REPLACE FUNCTION validate_bitcoin_mainnet_withdrawal_request()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r multichain_withdrawal_requests%ROWTYPE;
BEGIN
 SELECT * INTO r FROM multichain_withdrawal_requests
 WHERE id = NEW.request_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'withdrawal request not found'; END IF;
 IF r.network_id <> 'bitcoin-mainnet' OR r.status <> 'approved' THEN
  RAISE EXCEPTION 'withdrawal request must be approved for bitcoin-mainnet';
 END IF;
 IF r.amount_base_units <> NEW.amount_satoshis::numeric THEN
  RAISE EXCEPTION 'withdrawal satoshi amount does not match approved request';
 END IF;
 IF r.fee_base_units > NEW.approved_fee_ceiling_satoshis::numeric THEN
  RAISE EXCEPTION 'approved fee ceiling is below the request fee';
 END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS bitcoin_mainnet_withdrawal_request_guard ON bitcoin_mainnet_withdrawal_executions;
CREATE TRIGGER bitcoin_mainnet_withdrawal_request_guard
 BEFORE INSERT ON bitcoin_mainnet_withdrawal_executions
 FOR EACH ROW EXECUTE FUNCTION validate_bitcoin_mainnet_withdrawal_request();
COMMIT;
