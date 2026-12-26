-- Atomic, idempotent ledger reservations for Bitcoin Mainnet withdrawals.
-- This migration does not enable signing, broadcasting, or production payouts.
BEGIN;

CREATE TABLE IF NOT EXISTS mainnet_withdrawal_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_request_id UUID NOT NULL UNIQUE
    REFERENCES multichain_withdrawal_requests(id),
  user_id UUID NOT NULL REFERENCES app_users(id),
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  fee_base_units NUMERIC(78,0) NOT NULL CHECK (fee_base_units >= 0),
  reserved_base_units NUMERIC(78,0) NOT NULL CHECK (reserved_base_units > 0),
  status TEXT NOT NULL DEFAULT 'held'
    CHECK (status IN ('held','released','consumed')),
  reserve_journal_id UUID NOT NULL UNIQUE REFERENCES ledger_journals(id),
  release_journal_id UUID UNIQUE REFERENCES ledger_journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (reserved_base_units = amount_base_units + fee_base_units),
  CHECK ((status = 'released' AND release_journal_id IS NOT NULL)
      OR status <> 'released')
);
CREATE INDEX IF NOT EXISTS mainnet_withdrawal_reservations_user_status_idx
  ON mainnet_withdrawal_reservations(user_id, status, created_at DESC);

-- A request can be reserved only once. Repeated calls return the existing
-- reservation, while conflicting request state/configuration fails closed.
CREATE OR REPLACE FUNCTION reserve_mainnet_withdrawal_balance(p_request_id UUID)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  req multichain_withdrawal_requests%ROWTYPE;
  existing mainnet_withdrawal_reservations%ROWTYPE;
  available_account UUID;
  locked_account UUID;
  journal_id UUID;
  reservation_id UUID;
  available_balance NUMERIC(78,0);
  reserve_amount NUMERIC(78,0);
BEGIN
  SELECT * INTO req
    FROM multichain_withdrawal_requests
   WHERE id = p_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'withdrawal request not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO existing
    FROM mainnet_withdrawal_reservations
   WHERE withdrawal_request_id = p_request_id
   FOR UPDATE;
  IF FOUND THEN
    IF existing.user_id <> req.user_id
       OR existing.asset_id <> req.asset_id
       OR existing.amount_base_units <> req.amount_base_units
       OR existing.fee_base_units <> req.fee_base_units THEN
      RAISE EXCEPTION 'withdrawal reservation does not match request';
    END IF;
    IF existing.status <> 'held' THEN
      RAISE EXCEPTION 'withdrawal reservation is not held';
    END IF;
    RETURN existing.id;
  END IF;

  IF req.network_id <> 'bitcoin-mainnet'
     OR req.asset_id <> 'bitcoin-mainnet'
     OR req.status <> 'approved' THEN
    RAISE EXCEPTION 'only approved Bitcoin Mainnet requests can be reserved';
  END IF;

  reserve_amount := req.amount_base_units + req.fee_base_units;
  IF reserve_amount <= 0 THEN
    RAISE EXCEPTION 'invalid withdrawal reservation amount';
  END IF;

  INSERT INTO ledger_accounts(owner_user_id, asset_id, account_type)
  VALUES (req.user_id, req.asset_id, 'user_available')
  ON CONFLICT (owner_user_id, asset_id, account_type)
    WHERE owner_user_id IS NOT NULL DO NOTHING;
  INSERT INTO ledger_accounts(owner_user_id, asset_id, account_type)
  VALUES (req.user_id, req.asset_id, 'user_locked')
  ON CONFLICT (owner_user_id, asset_id, account_type)
    WHERE owner_user_id IS NOT NULL DO NOTHING;

  SELECT id INTO available_account
    FROM ledger_accounts
   WHERE owner_user_id = req.user_id
     AND asset_id = req.asset_id
     AND account_type = 'user_available'
   FOR UPDATE;
  SELECT id INTO locked_account
    FROM ledger_accounts
   WHERE owner_user_id = req.user_id
     AND asset_id = req.asset_id
     AND account_type = 'user_locked'
   FOR UPDATE;

  SELECT COALESCE(SUM(amount_base_units), 0)
    INTO available_balance
    FROM ledger_postings
   WHERE account_id = available_account
     AND asset_key = req.asset_id;
  IF available_balance < reserve_amount THEN
    RAISE EXCEPTION 'insufficient available balance for withdrawal reservation'
      USING ERRCODE = '23514';
  END IF;

  journal_id := gen_random_uuid();
  INSERT INTO ledger_journals(id, reference_type, reference_id, status)
  VALUES (journal_id, 'mainnet_withdrawal_reserve', req.id, 'pending');
  INSERT INTO ledger_postings(id, journal_id, account_id, asset_key, amount_base_units)
  VALUES
    (gen_random_uuid(), journal_id, available_account, req.asset_id, -reserve_amount),
    (gen_random_uuid(), journal_id, locked_account, req.asset_id, reserve_amount);
  UPDATE ledger_journals SET status = 'posted' WHERE id = journal_id;

  INSERT INTO mainnet_withdrawal_reservations
    (withdrawal_request_id, user_id, asset_id, amount_base_units,
     fee_base_units, reserved_base_units, reserve_journal_id)
  VALUES
    (req.id, req.user_id, req.asset_id, req.amount_base_units,
     req.fee_base_units, reserve_amount, journal_id)
  RETURNING id INTO reservation_id;
  RETURN reservation_id;
END;
$$;

-- Release is idempotent and returns held funds to the available account.
-- It is limited to rejected/cancelled/failed requests and cannot release a
-- reservation after the request has entered a broadcast/settlement state.
CREATE OR REPLACE FUNCTION release_mainnet_withdrawal_balance(
  p_request_id UUID,
  p_reason TEXT
)
RETURNS UUID
LANGUAGE plpgsql
AS $$
DECLARE
  req multichain_withdrawal_requests%ROWTYPE;
  reservation mainnet_withdrawal_reservations%ROWTYPE;
  available_account UUID;
  locked_account UUID;
  journal_id UUID;
BEGIN
  SELECT * INTO req
    FROM multichain_withdrawal_requests
   WHERE id = p_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'withdrawal request not found' USING ERRCODE = 'P0002';
  END IF;
  IF req.status NOT IN ('rejected','cancelled','failed') THEN
    RAISE EXCEPTION 'only rejected, cancelled, or failed requests may release funds';
  END IF;

  SELECT * INTO reservation
    FROM mainnet_withdrawal_reservations
   WHERE withdrawal_request_id = p_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'withdrawal reservation not found';
  END IF;
  IF reservation.status = 'released' THEN
    RETURN reservation.id;
  END IF;
  IF reservation.status <> 'held' THEN
    RAISE EXCEPTION 'only held reservations may be released';
  END IF;

  SELECT id INTO available_account
    FROM ledger_accounts
   WHERE owner_user_id = reservation.user_id
     AND asset_id = reservation.asset_id
     AND account_type = 'user_available'
   FOR UPDATE;
  SELECT id INTO locked_account
    FROM ledger_accounts
   WHERE owner_user_id = reservation.user_id
     AND asset_id = reservation.asset_id
     AND account_type = 'user_locked'
   FOR UPDATE;

  journal_id := gen_random_uuid();
  INSERT INTO ledger_journals(id, reference_type, reference_id, status)
  VALUES (journal_id, 'mainnet_withdrawal_release', req.id, 'pending');
  INSERT INTO ledger_postings(id, journal_id, account_id, asset_key, amount_base_units)
  VALUES
    (gen_random_uuid(), journal_id, locked_account, reservation.asset_id, -reservation.reserved_base_units),
    (gen_random_uuid(), journal_id, available_account, reservation.asset_id, reservation.reserved_base_units);
  UPDATE ledger_journals SET status = 'posted' WHERE id = journal_id;

  UPDATE mainnet_withdrawal_reservations
     SET status = 'released',
         release_journal_id = journal_id,
         updated_at = now()
   WHERE id = reservation.id;
  INSERT INTO custody_audit_events
    (subject_type, subject_id, action, outcome, details)
  VALUES
    ('withdrawal', req.id::text, 'balance_reservation_released', 'completed',
     jsonb_build_object('reason', left(COALESCE(p_reason, 'unspecified'), 200),
                        'amount_base_units', reservation.reserved_base_units::text));
  RETURN reservation.id;
END;
$$;

-- Database-level guard: requests cannot progress to broadcast states without
-- an outstanding ledger reservation. This is a guard, not a broadcaster.
CREATE OR REPLACE FUNCTION guard_mainnet_withdrawal_broadcast_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.network_id = 'bitcoin-mainnet'
     AND NEW.asset_id = 'bitcoin-mainnet'
     AND NEW.status IN ('broadcasting','broadcast','confirmed') THEN
    IF NOT EXISTS (
      SELECT 1 FROM mainnet_withdrawal_reservations r
       WHERE r.withdrawal_request_id = NEW.id
         AND r.status IN ('held','consumed')
    ) THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal cannot progress without a ledger reservation'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mainnet_withdrawal_broadcast_reservation_guard
  ON multichain_withdrawal_requests;
CREATE TRIGGER mainnet_withdrawal_broadcast_reservation_guard
BEFORE UPDATE OF status ON multichain_withdrawal_requests
FOR EACH ROW
EXECUTE FUNCTION guard_mainnet_withdrawal_broadcast_transition();

COMMIT;
