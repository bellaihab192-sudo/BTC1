-- Migration 042: route official BTC withdrawals through the V31 native network only.
-- External Bitcoin Core UTXOs, raw transactions and broadcast queues are not used.
-- This migration creates the database boundary and durable work queue; it does not
-- enable production withdrawals until the V31 signer/executor/observer is deployed.

BEGIN;

-- Ensure the canonical native network exists, but keep public movement disabled
-- until the V31 worker and end-to-end tests are deployed.
INSERT INTO exchange_networks
  (id, display_name, family, chain_id, native_asset_id, confirmations_required,
   deposit_enabled, withdrawal_enabled, bridge_enabled)
VALUES
  ('btc-native', 'Bitcoin Mainnet (V31 Native)', 'bitcoin', NULL, 'btc-native', 100,
   FALSE, FALSE, FALSE)
ON CONFLICT (id) DO UPDATE
  SET display_name = EXCLUDED.display_name,
      family = EXCLUDED.family,
      native_asset_id = EXCLUDED.native_asset_id,
      deposit_enabled = FALSE,
      withdrawal_enabled = FALSE,
      bridge_enabled = FALSE;

-- Separate native-chain reservation records. No FK or lookup into the external
-- bitcoin_mainnet_reserve_utxos table is permitted.
CREATE TABLE IF NOT EXISTS v31_native_withdrawal_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  native_reserve_utxo_id uuid NOT NULL REFERENCES native_network_reserve_utxos(id) ON DELETE RESTRICT,
  txid text NOT NULL CHECK (txid ~ '^[0-9a-fA-F]{64}$'),
  output_index bigint NOT NULL CHECK (output_index >= 0),
  amount_satoshis numeric(78,0) NOT NULL CHECK (amount_satoshis > 0),
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','consumed','released','reorged')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (withdrawal_id, native_reserve_utxo_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS v31_native_one_active_reservation_per_output
  ON v31_native_withdrawal_reservations(native_reserve_utxo_id)
  WHERE status IN ('reserved','consumed');

CREATE INDEX IF NOT EXISTS v31_native_reservations_withdrawal_idx
  ON v31_native_withdrawal_reservations(withdrawal_id,status);

CREATE TABLE IF NOT EXISTS v31_native_withdrawal_executions (
  withdrawal_id uuid PRIMARY KEY REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'approved'
    CHECK (status IN ('approved','leased','signed_persisted','submitted','confirming','confirmed','reorged','failed','blocked')),
  signed_payload jsonb,
  expected_transaction_hash text,
  observed_transaction_hash text,
  canonical_block_hash text,
  canonical_block_height bigint CHECK (canonical_block_height IS NULL OR canonical_block_height >= 0),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  last_observed_at timestamptz,
  lease_owner text,
  lease_expires_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('signed_persisted','submitted','confirming','confirmed','reorged')
          AND signed_payload IS NOT NULL AND expected_transaction_hash IS NOT NULL)
      OR status IN ('approved','leased','failed','blocked')),
  CHECK (status NOT IN ('submitted','confirming','confirmed','reorged')
          OR observed_transaction_hash IS NOT NULL),
  CHECK ((status='leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status<>'leased' AND lease_owner IS NULL AND lease_expires_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS v31_native_expected_tx_hash_unique
  ON v31_native_withdrawal_executions(expected_transaction_hash)
  WHERE expected_transaction_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS v31_native_withdrawal_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL UNIQUE
    REFERENCES v31_native_withdrawal_executions(withdrawal_id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','leased','retry','succeeded','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status='leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status<>'leased' AND lease_owner IS NULL AND lease_expires_at IS NULL))
);

CREATE INDEX IF NOT EXISTS v31_native_withdrawal_jobs_claim_idx
  ON v31_native_withdrawal_jobs(available_at,created_at)
  WHERE status IN ('pending','retry');

-- Atomically hold the user's available balance and reserve verified V31-native
-- reserve outputs from the latest successful V31 reserve snapshot.


-- A distinct submission queue prevents a signed transaction from being
-- mistaken for a transaction already accepted by the V31 network.
CREATE TABLE IF NOT EXISTS v31_native_withdrawal_submission_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL UNIQUE
    REFERENCES v31_native_withdrawal_executions(withdrawal_id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','leased','retry','succeeded','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status='leased' AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
      OR (status<>'leased' AND lease_owner IS NULL AND lease_expires_at IS NULL))
);
CREATE INDEX IF NOT EXISTS v31_native_submission_jobs_claim_idx
  ON v31_native_withdrawal_submission_jobs(available_at,created_at)
  WHERE status IN ('pending','retry');

CREATE OR REPLACE FUNCTION approve_v31_native_withdrawal(
  p_withdrawal_id uuid,
  p_reviewer_id uuid,
  p_review_note text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  policy bitcoin_mainnet_unified_reserve_policy%ROWTYPE;
  reserve_addr native_network_reserve_addresses%ROWTYPE;
  latest_sync native_network_reserve_sync_runs%ROWTYPE;
  available_account uuid;
  locked_account uuid;
  available_balance numeric(78,0);
  required_sats numeric(78,0);
  selected_sats numeric(78,0) := 0;
  u record;
  journal_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'withdrawal not found'; END IF;
  IF w.network_id <> 'btc-native' OR w.asset_id <> 'btc-native' THEN
    RAISE EXCEPTION 'withdrawal must use the canonical btc-native network and asset';
  END IF;
  IF w.status NOT IN ('requested','reviewing') THEN
    RAISE EXCEPTION 'withdrawal is not awaiting approval (status=%)',w.status;
  END IF;
  IF p_reviewer_id IS NULL THEN RAISE EXCEPTION 'reviewer identity is required'; END IF;

  SELECT * INTO policy FROM bitcoin_mainnet_unified_reserve_policy
   WHERE policy_key='official-btc-mainnet' FOR SHARE;
  IF NOT FOUND OR policy.native_network_id <> 'btc-native'
     OR policy.external_reserve_address_id IS NOT NULL
     OR policy.accounting_mode <> 'single_non_additive' THEN
    RAISE EXCEPTION 'official V31-only reserve policy is not active';
  END IF;

  SELECT * INTO reserve_addr FROM native_network_reserve_addresses
   WHERE id=policy.native_reserve_address_id FOR SHARE;
  IF NOT FOUND OR reserve_addr.network_id <> 'btc-native'
     OR reserve_addr.verification_status <> 'verified'
     OR reserve_addr.verified_spendable_balance_satoshis IS NULL THEN
    RAISE EXCEPTION 'official V31 reserve wallet has no verified spendable snapshot';
  END IF;

  SELECT * INTO latest_sync FROM native_network_reserve_sync_runs
   WHERE network_id='btc-native' AND reserve_address=reserve_addr.address
     AND status='succeeded'
   ORDER BY started_at DESC LIMIT 1;
  IF NOT FOUND OR latest_sync.node_genesis_hash IS NULL
     OR latest_sync.block_hash IS NULL OR latest_sync.block_height IS NULL
     OR latest_sync.spendable_balance_satoshis IS NULL
     OR latest_sync.finished_at IS NULL
     OR latest_sync.finished_at < now() - interval '5 minutes'
     OR latest_sync.node_network_status <> 'mainnet_active'
     OR latest_sync.spendable_balance_satoshis <> reserve_addr.verified_spendable_balance_satoshis THEN
    RAISE EXCEPTION 'latest successful V31 Mainnet reserve sync is missing or not active';
  END IF;

  required_sats := w.amount_base_units + w.fee_base_units;
  IF required_sats <= 0 THEN RAISE EXCEPTION 'withdrawal amount plus fee must be positive'; END IF;

  SELECT id INTO available_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native' AND account_type='user_available'
   FOR UPDATE;
  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native' AND account_type='user_locked'
   FOR UPDATE;
  IF available_account IS NULL OR locked_account IS NULL THEN
    RAISE EXCEPTION 'user native BTC available/locked ledger accounts are missing';
  END IF;

  SELECT COALESCE(sum(amount_base_units),0) INTO available_balance
    FROM ledger_postings p
    JOIN ledger_journals j ON j.id=p.journal_id AND j.status='posted'
   WHERE p.account_id=available_account AND p.asset_key='btc-native';
  IF available_balance < required_sats THEN
    RAISE EXCEPTION 'insufficient available native BTC balance';
  END IF;

  FOR u IN
    SELECT n.id,n.txid,n.output_index,n.value_satoshis
      FROM native_network_reserve_utxos n
     WHERE n.reserve_address_id=reserve_addr.id
       AND n.network_id='btc-native'
       AND n.reserve_address=reserve_addr.address
       AND n.is_spendable=TRUE
       AND n.snapshot_block_height=latest_sync.block_height
       AND lower(n.snapshot_block_hash)=lower(latest_sync.block_hash)
       AND n.value_satoshis > 0
       AND NOT EXISTS (
         SELECT 1 FROM v31_native_withdrawal_reservations r
          WHERE r.native_reserve_utxo_id=n.id AND r.status IN ('reserved','consumed')
       )
     ORDER BY n.value_satoshis,n.txid,n.output_index
     FOR UPDATE OF n SKIP LOCKED
  LOOP
    INSERT INTO v31_native_withdrawal_reservations
      (withdrawal_id,native_reserve_utxo_id,txid,output_index,amount_satoshis)
    VALUES (w.id,u.id,u.txid,u.output_index,u.value_satoshis);
    selected_sats := selected_sats+u.value_satoshis;
    EXIT WHEN selected_sats>=required_sats;
  END LOOP;

  IF selected_sats<required_sats THEN
    RAISE EXCEPTION 'insufficient unreserved spendable outputs in the latest V31 native reserve snapshot';
  END IF;
  IF selected_sats > latest_sync.spendable_balance_satoshis THEN
    RAISE EXCEPTION 'selected native reserve outputs exceed the verified spendable balance';
  END IF;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'v31_native_withdrawal_reservation',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),journal_id,available_account,'btc-native',-required_sats),
    (gen_random_uuid(),journal_id,locked_account,'btc-native',required_sats);
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;

  INSERT INTO v31_native_withdrawal_executions(withdrawal_id,status)
  VALUES(w.id,'approved') ON CONFLICT(withdrawal_id) DO NOTHING;
  INSERT INTO v31_native_withdrawal_jobs(withdrawal_id,status)
  VALUES(w.id,'pending') ON CONFLICT(withdrawal_id) DO NOTHING;

  UPDATE multichain_withdrawal_requests
     SET status='approved',reviewed_by=p_reviewer_id,review_note=p_review_note,
         ledger_journal_id=journal_id,updated_at=now()
   WHERE id=w.id;

  INSERT INTO custody_audit_events(actor_user_id,subject_type,subject_id,action,outcome,details)
  VALUES(p_reviewer_id,'withdrawal',w.id::text,'v31_native_withdrawal_approved','completed',
    jsonb_build_object('network_id','btc-native','asset_id','btc-native',
      'amount_satoshis',w.amount_base_units,'fee_satoshis',w.fee_base_units,
      'reserved_native_output_satoshis',selected_sats,'ledger_journal_id',journal_id,
      'reserve_snapshot_height',latest_sync.block_height,
      'reserve_snapshot_hash',latest_sync.block_hash));
  RETURN journal_id;
END;
$$;

-- Lease a V31-native execution job. Worker must call the V31 node's native
-- transaction builder/signer; it must never call Bitcoin Core RPC.
CREATE OR REPLACE FUNCTION claim_v31_native_withdrawal_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 90
) RETURNS TABLE(job_id uuid,withdrawal_id uuid,attempts integer)
LANGUAGE plpgsql
AS $$
DECLARE claimed v31_native_withdrawal_jobs%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id))<3 OR length(p_worker_id)>128 THEN
    RAISE EXCEPTION 'valid V31 native worker identity is required';
  END IF;
  IF p_lease_seconds<15 OR p_lease_seconds>600 THEN
    RAISE EXCEPTION 'lease duration must be between 15 and 600 seconds';
  END IF;

  UPDATE v31_native_withdrawal_jobs
     SET status='retry',lease_owner=NULL,lease_expires_at=NULL,
         available_at=now(),updated_at=now(),
         last_error_code=COALESCE(last_error_code,'worker_lease_expired')
   WHERE status='leased' AND lease_expires_at<=now();

  SELECT * INTO claimed FROM v31_native_withdrawal_jobs
   WHERE status IN ('pending','retry') AND available_at<=now()
   ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;

  UPDATE v31_native_withdrawal_jobs
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
         attempts=attempts+1,updated_at=now()
   WHERE id=claimed.id RETURNING * INTO claimed;

  UPDATE v31_native_withdrawal_executions
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=claimed.lease_expires_at,
         attempts=attempts+1,updated_at=now()
   WHERE withdrawal_id=claimed.withdrawal_id AND status IN ('approved','leased');

  RETURN QUERY SELECT claimed.id,claimed.withdrawal_id,claimed.attempts;
END;
$$;

-- Persist opaque V31-native signed payload before submission. Payload format is
-- deliberately opaque here: only the V31 node implementation defines it.
CREATE OR REPLACE FUNCTION persist_v31_native_signed_withdrawal(
  p_withdrawal_id uuid,
  p_worker_id text,
  p_signed_payload jsonb,
  p_transaction_hash text
) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE e v31_native_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_signed_payload IS NULL OR jsonb_typeof(p_signed_payload)<>'object'
     OR p_transaction_hash IS NULL OR p_transaction_hash !~ '^[0-9a-fA-F]{64}
    RAISE EXCEPTION 'valid V31 signed payload and transaction hash are required';
  END IF;
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status<>'leased' OR e.lease_owner<>p_worker_id
     OR e.lease_expires_at<=now() THEN
    RAISE EXCEPTION 'worker does not hold the active V31 withdrawal lease';
  END IF;
  IF e.expected_transaction_hash IS NOT NULL
     AND (e.expected_transaction_hash<>p_transaction_hash OR e.signed_payload<>p_signed_payload) THEN
    RAISE EXCEPTION 'signed V31 transaction conflicts with previously persisted payload';
  END IF;
  UPDATE v31_native_withdrawal_executions
     SET signed_payload=p_signed_payload,expected_transaction_hash=p_transaction_hash,
         status='signed_persisted',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE v31_native_withdrawal_jobs
     SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id AND status='leased' AND lease_owner=p_worker_id;
  INSERT INTO v31_native_withdrawal_submission_jobs(withdrawal_id,status)
  VALUES(p_withdrawal_id,'pending') ON CONFLICT(withdrawal_id) DO NOTHING;
END;
$$;



CREATE OR REPLACE FUNCTION claim_v31_native_withdrawal_submission_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 90
) RETURNS TABLE(job_id uuid,withdrawal_id uuid,attempts integer,signed_payload jsonb,transaction_hash text)
LANGUAGE plpgsql
AS $v31$
DECLARE
  claimed v31_native_withdrawal_submission_jobs%ROWTYPE;
  e v31_native_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id))<3 OR length(p_worker_id)>128 THEN
    RAISE EXCEPTION 'valid V31 submitter identity is required';
  END IF;
  IF p_lease_seconds<15 OR p_lease_seconds>600 THEN
    RAISE EXCEPTION 'lease duration must be between 15 and 600 seconds';
  END IF;
  UPDATE v31_native_withdrawal_submission_jobs
     SET status='retry',lease_owner=NULL,lease_expires_at=NULL,
         available_at=now(),updated_at=now(),
         last_error_code=COALESCE(last_error_code,'submit_lease_expired')
   WHERE status='leased' AND lease_expires_at<=now();
  SELECT * INTO claimed FROM v31_native_withdrawal_submission_jobs
   WHERE status IN ('pending','retry') AND available_at<=now()
   ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE withdrawal_id=claimed.withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status<>'signed_persisted'
     OR e.signed_payload IS NULL OR e.expected_transaction_hash IS NULL THEN
    UPDATE v31_native_withdrawal_submission_jobs
       SET status='blocked',last_error_code='signed_execution_missing',
           updated_at=now()
     WHERE id=claimed.id;
    RETURN;
  END IF;
  UPDATE v31_native_withdrawal_submission_jobs
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
         attempts=attempts+1,updated_at=now()
   WHERE id=claimed.id RETURNING * INTO claimed;
  RETURN QUERY SELECT claimed.id,claimed.withdrawal_id,claimed.attempts,
                      e.signed_payload,e.expected_transaction_hash;
END;
$v31$;

-- Acknowledge submission only after the V31 node accepts the exact persisted
-- transaction hash. The submitter cannot substitute a different transaction.
CREATE OR REPLACE FUNCTION mark_v31_native_withdrawal_submitted(
  p_withdrawal_id uuid,
  p_worker_id text,
  p_accepted_transaction_hash text
) RETURNS void
LANGUAGE plpgsql
AS $v31$
DECLARE
  e v31_native_withdrawal_executions%ROWTYPE;
BEGIN
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status<>'signed_persisted'
     OR e.expected_transaction_hash IS DISTINCT FROM p_accepted_transaction_hash THEN
    RAISE EXCEPTION 'V31 node acknowledgement does not match the persisted signed transaction';
  END IF;
  PERFORM 1 FROM v31_native_withdrawal_submission_jobs
   WHERE withdrawal_id=p_withdrawal_id AND status='leased'
     AND lease_owner=p_worker_id AND lease_expires_at>now()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submitter does not hold the active V31 submission lease';
  END IF;
  UPDATE v31_native_withdrawal_executions
     SET status='submitted',observed_transaction_hash=p_accepted_transaction_hash,
         updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE v31_native_withdrawal_submission_jobs
     SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status='broadcast',txid=p_accepted_transaction_hash,broadcast_at=COALESCE(broadcast_at,now()),
         updated_at=now()
   WHERE id=p_withdrawal_id AND status='approved';
END;
$v31$;



-- Canonical observation and balanced ledger settlement/reversal records.
CREATE UNIQUE INDEX IF NOT EXISTS v31_native_observed_tx_hash_unique
  ON v31_native_withdrawal_executions(observed_transaction_hash)
  WHERE observed_transaction_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS v31_native_withdrawal_settlement_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN ('confirmed','reorg_reversal')),
  transaction_hash text NOT NULL,
  block_hash text,
  block_height bigint,
  journal_id uuid NOT NULL UNIQUE REFERENCES ledger_journals(id),
  reverses_event_id uuid REFERENCES v31_native_withdrawal_settlement_events(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((event_type='confirmed' AND block_hash IS NOT NULL AND block_height IS NOT NULL
          AND reverses_event_id IS NULL)
      OR (event_type='reorg_reversal' AND reverses_event_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS v31_native_settlement_events_withdrawal_idx
  ON v31_native_withdrawal_settlement_events(withdrawal_id,created_at DESC);

CREATE OR REPLACE FUNCTION observe_v31_native_withdrawal(
  p_transaction_hash text,
  p_confirmations integer,
  p_block_hash text,
  p_block_height bigint,
  p_canonical boolean
) RETURNS text
LANGUAGE plpgsql
AS $v31$
DECLARE
  e v31_native_withdrawal_executions%ROWTYPE;
  w multichain_withdrawal_requests%ROWTYPE;
  required_confirmations integer;
  new_status text;
  locked_account uuid;
  custody_account uuid;
  required_sats numeric(78,0);
  prior_confirmation v31_native_withdrawal_settlement_events%ROWTYPE;
  journal_id uuid;
  event_id uuid;
BEGIN
  IF p_transaction_hash IS NULL OR length(p_transaction_hash)<8
     OR length(p_transaction_hash)>128 OR p_confirmations<0 THEN
    RAISE EXCEPTION 'invalid V31 transaction observation';
  END IF;
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE observed_transaction_hash=p_transaction_hash FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown V31 native withdrawal transaction'; END IF;
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=e.withdrawal_id FOR UPDATE;
  SELECT confirmations_required INTO required_confirmations
    FROM exchange_networks WHERE id='btc-native';
  IF required_confirmations IS NULL OR required_confirmations<1 THEN
    RAISE EXCEPTION 'V31 native confirmation policy is missing';
  END IF;

  IF p_canonical THEN
    IF e.status='confirmed' AND p_confirmations<required_confirmations THEN
      RAISE EXCEPTION 'a previously finalized withdrawal must be reported as non-canonical before finality can be reversed';
    END IF;
    IF p_confirmations>0 AND
       (p_block_hash IS NULL OR p_block_hash !~ '^[0-9a-fA-F]{64} for requests
-- on bitcoin-mainnet. The new V31 route must be explicitly btc-native.
CREATE OR REPLACE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.network_id='bitcoin-mainnet' THEN
    RAISE EXCEPTION 'legacy external Bitcoin Core withdrawals are disabled; use the V31 btc-native route'
      USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS reject_external_bitcoin_core_withdrawals ON multichain_withdrawal_requests;
CREATE TRIGGER reject_external_bitcoin_core_withdrawals
BEFORE INSERT OR UPDATE OF network_id ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals();

COMMIT;

        OR p_block_height IS NULL OR p_block_height<0) THEN
      RAISE EXCEPTION 'canonical V31 observation requires a valid block hash and height';
    END IF;
    new_status := CASE
      WHEN p_confirmations>=required_confirmations THEN 'confirmed'
      WHEN p_confirmations>0 THEN 'confirming'
      ELSE 'submitted'
    END;

    IF new_status='confirmed' AND e.status<>'confirmed' THEN
      SELECT id INTO locked_account FROM ledger_accounts
       WHERE owner_user_id=w.user_id AND asset_id='btc-native'
         AND account_type='user_locked' FOR UPDATE;
      IF locked_account IS NULL THEN RAISE EXCEPTION 'locked native BTC ledger account is missing'; END IF;
      INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
      VALUES(NULL,'btc-native','custody') ON CONFLICT DO NOTHING;
      SELECT id INTO custody_account FROM ledger_accounts
       WHERE owner_user_id IS NULL AND asset_id='btc-native'
         AND account_type='custody' FOR UPDATE;
      IF custody_account IS NULL THEN RAISE EXCEPTION 'native BTC custody settlement account is missing'; END IF;

      required_sats := w.amount_base_units+w.fee_base_units;
      journal_id := gen_random_uuid();
      event_id := gen_random_uuid();
      INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES(journal_id,'v31_native_withdrawal_settlement',event_id,'pending');
      INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES
        (gen_random_uuid(),journal_id,locked_account,'btc-native',-required_sats),
        (gen_random_uuid(),journal_id,custody_account,'btc-native',required_sats);
      UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
      INSERT INTO v31_native_withdrawal_settlement_events
        (id,withdrawal_id,event_type,transaction_hash,block_hash,block_height,journal_id)
      VALUES(event_id,w.id,'confirmed',p_transaction_hash,p_block_hash,p_block_height,journal_id);
      UPDATE v31_native_withdrawal_reservations
         SET status='consumed',updated_at=now()
       WHERE withdrawal_id=w.id AND status='reserved';
    END IF;

    UPDATE v31_native_withdrawal_executions
       SET status=new_status,confirmations=p_confirmations,
           canonical_block_hash=p_block_hash,canonical_block_height=p_block_height,
           last_observed_at=now(),updated_at=now()
     WHERE withdrawal_id=w.id;
    UPDATE multichain_withdrawal_requests
       SET status=CASE WHEN new_status='submitted' THEN 'broadcast' ELSE new_status END,
           confirmed_at=CASE WHEN new_status='confirmed' THEN now() ELSE NULL END,
           updated_at=now()
     WHERE id=w.id;
  ELSE
    IF e.status='confirmed' THEN
      SELECT ev.* INTO prior_confirmation
        FROM v31_native_withdrawal_settlement_events ev
       WHERE ev.withdrawal_id=w.id AND ev.event_type='confirmed'
         AND NOT EXISTS (
           SELECT 1 FROM v31_native_withdrawal_settlement_events rev
            WHERE rev.event_type='reorg_reversal'
              AND rev.reverses_event_id=ev.id
         )
       ORDER BY ev.created_at DESC LIMIT 1 FOR UPDATE;
      IF FOUND THEN
        SELECT id INTO locked_account FROM ledger_accounts
         WHERE owner_user_id=w.user_id AND asset_id='btc-native'
           AND account_type='user_locked' FOR UPDATE;
        SELECT id INTO custody_account FROM ledger_accounts
         WHERE owner_user_id IS NULL AND asset_id='btc-native'
           AND account_type='custody' FOR UPDATE;
        IF locked_account IS NULL OR custody_account IS NULL THEN
          RAISE EXCEPTION 'native BTC settlement accounts are missing for reorg reversal';
        END IF;
        required_sats := w.amount_base_units+w.fee_base_units;
        journal_id := gen_random_uuid();
        event_id := gen_random_uuid();
        INSERT INTO ledger_journals(id,reference_type,reference_id,status)
        VALUES(journal_id,'v31_native_withdrawal_reorg_reversal',event_id,'pending');
        INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
        VALUES
          (gen_random_uuid(),journal_id,custody_account,'btc-native',-required_sats),
          (gen_random_uuid(),journal_id,locked_account,'btc-native',required_sats);
        UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
        INSERT INTO v31_native_withdrawal_settlement_events
          (id,withdrawal_id,event_type,transaction_hash,journal_id,reverses_event_id)
        VALUES(event_id,w.id,'reorg_reversal',p_transaction_hash,journal_id,prior_confirmation.id);
        UPDATE v31_native_withdrawal_reservations
           SET status='reserved',updated_at=now()
         WHERE withdrawal_id=w.id AND status='consumed';
      END IF;
    END IF;
    new_status := 'reorged';
    UPDATE v31_native_withdrawal_executions
       SET status='reorged',confirmations=0,canonical_block_hash=NULL,
           canonical_block_height=NULL,last_observed_at=now(),updated_at=now()
     WHERE withdrawal_id=w.id;
    UPDATE multichain_withdrawal_requests
       SET status='reorged',confirmed_at=NULL,updated_at=now()
     WHERE id=w.id;
  END IF;
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'v31_native_confirmation_observation',
         CASE WHEN new_status='confirmed' THEN 'completed' ELSE 'deferred' END,
         jsonb_build_object('tx_hash',p_transaction_hash,'confirmations',p_confirmations,
           'canonical',p_canonical,'status',new_status,'block_hash',p_block_hash,
           'block_height',p_block_height));
  RETURN new_status;
END;
$v31$;

-- Block the legacy external Bitcoin Core approval/broadcast route for requests
-- on bitcoin-mainnet. The new V31 route must be explicitly btc-native.
CREATE OR REPLACE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.network_id='bitcoin-mainnet' THEN
    RAISE EXCEPTION 'legacy external Bitcoin Core withdrawals are disabled; use the V31 btc-native route'
      USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS reject_external_bitcoin_core_withdrawals ON multichain_withdrawal_requests;
CREATE TRIGGER reject_external_bitcoin_core_withdrawals
BEFORE INSERT OR UPDATE OF network_id ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals();

COMMIT;
 THEN
    RAISE EXCEPTION 'valid V31 signed payload and transaction hash are required';
  END IF;
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status<>'leased' OR e.lease_owner<>p_worker_id
     OR e.lease_expires_at<=now() THEN
    RAISE EXCEPTION 'worker does not hold the active V31 withdrawal lease';
  END IF;
  IF e.expected_transaction_hash IS NOT NULL
     AND (e.expected_transaction_hash<>p_transaction_hash OR e.signed_payload<>p_signed_payload) THEN
    RAISE EXCEPTION 'signed V31 transaction conflicts with previously persisted payload';
  END IF;
  UPDATE v31_native_withdrawal_executions
     SET signed_payload=p_signed_payload,expected_transaction_hash=p_transaction_hash,
         status='signed_persisted',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE v31_native_withdrawal_jobs
     SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id AND status='leased' AND lease_owner=p_worker_id;
  INSERT INTO v31_native_withdrawal_submission_jobs(withdrawal_id,status)
  VALUES(p_withdrawal_id,'pending') ON CONFLICT(withdrawal_id) DO NOTHING;
END;
$$;



CREATE OR REPLACE FUNCTION claim_v31_native_withdrawal_submission_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 90
) RETURNS TABLE(job_id uuid,withdrawal_id uuid,attempts integer,signed_payload jsonb,transaction_hash text)
LANGUAGE plpgsql
AS $v31$
DECLARE
  claimed v31_native_withdrawal_submission_jobs%ROWTYPE;
  e v31_native_withdrawal_executions%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id))<3 OR length(p_worker_id)>128 THEN
    RAISE EXCEPTION 'valid V31 submitter identity is required';
  END IF;
  IF p_lease_seconds<15 OR p_lease_seconds>600 THEN
    RAISE EXCEPTION 'lease duration must be between 15 and 600 seconds';
  END IF;
  UPDATE v31_native_withdrawal_submission_jobs
     SET status='retry',lease_owner=NULL,lease_expires_at=NULL,
         available_at=now(),updated_at=now(),
         last_error_code=COALESCE(last_error_code,'submit_lease_expired')
   WHERE status='leased' AND lease_expires_at<=now();
  SELECT * INTO claimed FROM v31_native_withdrawal_submission_jobs
   WHERE status IN ('pending','retry') AND available_at<=now()
   ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE withdrawal_id=claimed.withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status<>'signed_persisted'
     OR e.signed_payload IS NULL OR e.expected_transaction_hash IS NULL THEN
    UPDATE v31_native_withdrawal_submission_jobs
       SET status='blocked',last_error_code='signed_execution_missing',
           updated_at=now()
     WHERE id=claimed.id;
    RETURN;
  END IF;
  UPDATE v31_native_withdrawal_submission_jobs
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
         attempts=attempts+1,updated_at=now()
   WHERE id=claimed.id RETURNING * INTO claimed;
  RETURN QUERY SELECT claimed.id,claimed.withdrawal_id,claimed.attempts,
                      e.signed_payload,e.expected_transaction_hash;
END;
$v31$;

-- Acknowledge submission only after the V31 node accepts the exact persisted
-- transaction hash. The submitter cannot substitute a different transaction.
CREATE OR REPLACE FUNCTION mark_v31_native_withdrawal_submitted(
  p_withdrawal_id uuid,
  p_worker_id text,
  p_accepted_transaction_hash text
) RETURNS void
LANGUAGE plpgsql
AS $v31$
DECLARE
  e v31_native_withdrawal_executions%ROWTYPE;
BEGIN
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF NOT FOUND OR e.status<>'signed_persisted'
     OR e.expected_transaction_hash IS DISTINCT FROM p_accepted_transaction_hash THEN
    RAISE EXCEPTION 'V31 node acknowledgement does not match the persisted signed transaction';
  END IF;
  PERFORM 1 FROM v31_native_withdrawal_submission_jobs
   WHERE withdrawal_id=p_withdrawal_id AND status='leased'
     AND lease_owner=p_worker_id AND lease_expires_at>now()
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submitter does not hold the active V31 submission lease';
  END IF;
  UPDATE v31_native_withdrawal_executions
     SET status='submitted',observed_transaction_hash=p_accepted_transaction_hash,
         updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE v31_native_withdrawal_submission_jobs
     SET status='succeeded',lease_owner=NULL,lease_expires_at=NULL,updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status='broadcast',txid=p_accepted_transaction_hash,broadcast_at=COALESCE(broadcast_at,now()),
         updated_at=now()
   WHERE id=p_withdrawal_id AND status='approved';
END;
$v31$;



-- Canonical observation and balanced ledger settlement/reversal records.
CREATE UNIQUE INDEX IF NOT EXISTS v31_native_observed_tx_hash_unique
  ON v31_native_withdrawal_executions(observed_transaction_hash)
  WHERE observed_transaction_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS v31_native_withdrawal_settlement_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  event_type text NOT NULL CHECK (event_type IN ('confirmed','reorg_reversal')),
  transaction_hash text NOT NULL,
  block_hash text,
  block_height bigint,
  journal_id uuid NOT NULL UNIQUE REFERENCES ledger_journals(id),
  reverses_event_id uuid REFERENCES v31_native_withdrawal_settlement_events(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((event_type='confirmed' AND block_hash IS NOT NULL AND block_height IS NOT NULL
          AND reverses_event_id IS NULL)
      OR (event_type='reorg_reversal' AND reverses_event_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS v31_native_settlement_events_withdrawal_idx
  ON v31_native_withdrawal_settlement_events(withdrawal_id,created_at DESC);

CREATE OR REPLACE FUNCTION observe_v31_native_withdrawal(
  p_transaction_hash text,
  p_confirmations integer,
  p_block_hash text,
  p_block_height bigint,
  p_canonical boolean
) RETURNS text
LANGUAGE plpgsql
AS $v31$
DECLARE
  e v31_native_withdrawal_executions%ROWTYPE;
  w multichain_withdrawal_requests%ROWTYPE;
  required_confirmations integer;
  new_status text;
  locked_account uuid;
  custody_account uuid;
  required_sats numeric(78,0);
  prior_confirmation v31_native_withdrawal_settlement_events%ROWTYPE;
  journal_id uuid;
  event_id uuid;
BEGIN
  IF p_transaction_hash IS NULL OR length(p_transaction_hash)<8
     OR length(p_transaction_hash)>128 OR p_confirmations<0 THEN
    RAISE EXCEPTION 'invalid V31 transaction observation';
  END IF;
  SELECT * INTO e FROM v31_native_withdrawal_executions
   WHERE observed_transaction_hash=p_transaction_hash FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown V31 native withdrawal transaction'; END IF;
  SELECT * INTO w FROM multichain_withdrawal_requests
   WHERE id=e.withdrawal_id FOR UPDATE;
  SELECT confirmations_required INTO required_confirmations
    FROM exchange_networks WHERE id='btc-native';
  IF required_confirmations IS NULL OR required_confirmations<1 THEN
    RAISE EXCEPTION 'V31 native confirmation policy is missing';
  END IF;

  IF p_canonical THEN
    IF p_confirmations>0 AND
       (p_block_hash IS NULL OR p_block_hash !~ '^[0-9a-fA-F]{64} for requests
-- on bitcoin-mainnet. The new V31 route must be explicitly btc-native.
CREATE OR REPLACE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.network_id='bitcoin-mainnet' THEN
    RAISE EXCEPTION 'legacy external Bitcoin Core withdrawals are disabled; use the V31 btc-native route'
      USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS reject_external_bitcoin_core_withdrawals ON multichain_withdrawal_requests;
CREATE TRIGGER reject_external_bitcoin_core_withdrawals
BEFORE INSERT OR UPDATE OF network_id ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals();

COMMIT;

        OR p_block_height IS NULL OR p_block_height<0) THEN
      RAISE EXCEPTION 'canonical V31 observation requires a valid block hash and height';
    END IF;
    new_status := CASE
      WHEN p_confirmations>=required_confirmations THEN 'confirmed'
      WHEN p_confirmations>0 THEN 'confirming'
      ELSE 'submitted'
    END;

    IF new_status='confirmed' AND e.status<>'confirmed' THEN
      SELECT id INTO locked_account FROM ledger_accounts
       WHERE owner_user_id=w.user_id AND asset_id='btc-native'
         AND account_type='user_locked' FOR UPDATE;
      IF locked_account IS NULL THEN RAISE EXCEPTION 'locked native BTC ledger account is missing'; END IF;
      INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
      VALUES(NULL,'btc-native','custody') ON CONFLICT DO NOTHING;
      SELECT id INTO custody_account FROM ledger_accounts
       WHERE owner_user_id IS NULL AND asset_id='btc-native'
         AND account_type='custody' FOR UPDATE;
      IF custody_account IS NULL THEN RAISE EXCEPTION 'native BTC custody settlement account is missing'; END IF;

      required_sats := w.amount_base_units+w.fee_base_units;
      journal_id := gen_random_uuid();
      event_id := gen_random_uuid();
      INSERT INTO ledger_journals(id,reference_type,reference_id,status)
      VALUES(journal_id,'v31_native_withdrawal_settlement',event_id,'pending');
      INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
      VALUES
        (gen_random_uuid(),journal_id,locked_account,'btc-native',-required_sats),
        (gen_random_uuid(),journal_id,custody_account,'btc-native',required_sats);
      UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
      INSERT INTO v31_native_withdrawal_settlement_events
        (id,withdrawal_id,event_type,transaction_hash,block_hash,block_height,journal_id)
      VALUES(event_id,w.id,'confirmed',p_transaction_hash,p_block_hash,p_block_height,journal_id);
      UPDATE v31_native_withdrawal_reservations
         SET status='consumed',updated_at=now()
       WHERE withdrawal_id=w.id AND status='reserved';
    END IF;

    UPDATE v31_native_withdrawal_executions
       SET status=new_status,confirmations=p_confirmations,
           canonical_block_hash=p_block_hash,canonical_block_height=p_block_height,
           last_observed_at=now(),updated_at=now()
     WHERE withdrawal_id=w.id;
    UPDATE multichain_withdrawal_requests
       SET status=CASE WHEN new_status='submitted' THEN 'broadcast' ELSE new_status END,
           confirmed_at=CASE WHEN new_status='confirmed' THEN now() ELSE NULL END,
           updated_at=now()
     WHERE id=w.id;
  ELSE
    IF e.status='confirmed' THEN
      SELECT ev.* INTO prior_confirmation
        FROM v31_native_withdrawal_settlement_events ev
       WHERE ev.withdrawal_id=w.id AND ev.event_type='confirmed'
         AND NOT EXISTS (
           SELECT 1 FROM v31_native_withdrawal_settlement_events rev
            WHERE rev.event_type='reorg_reversal'
              AND rev.reverses_event_id=ev.id
         )
       ORDER BY ev.created_at DESC LIMIT 1 FOR UPDATE;
      IF FOUND THEN
        SELECT id INTO locked_account FROM ledger_accounts
         WHERE owner_user_id=w.user_id AND asset_id='btc-native'
           AND account_type='user_locked' FOR UPDATE;
        SELECT id INTO custody_account FROM ledger_accounts
         WHERE owner_user_id IS NULL AND asset_id='btc-native'
           AND account_type='custody' FOR UPDATE;
        IF locked_account IS NULL OR custody_account IS NULL THEN
          RAISE EXCEPTION 'native BTC settlement accounts are missing for reorg reversal';
        END IF;
        required_sats := w.amount_base_units+w.fee_base_units;
        journal_id := gen_random_uuid();
        event_id := gen_random_uuid();
        INSERT INTO ledger_journals(id,reference_type,reference_id,status)
        VALUES(journal_id,'v31_native_withdrawal_reorg_reversal',event_id,'pending');
        INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
        VALUES
          (gen_random_uuid(),journal_id,custody_account,'btc-native',-required_sats),
          (gen_random_uuid(),journal_id,locked_account,'btc-native',required_sats);
        UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
        INSERT INTO v31_native_withdrawal_settlement_events
          (id,withdrawal_id,event_type,transaction_hash,journal_id,reverses_event_id)
        VALUES(event_id,w.id,'reorg_reversal',p_transaction_hash,journal_id,prior_confirmation.id);
        UPDATE v31_native_withdrawal_reservations
           SET status='reserved',updated_at=now()
         WHERE withdrawal_id=w.id AND status='consumed';
      END IF;
    END IF;
    new_status := 'reorged';
    UPDATE v31_native_withdrawal_executions
       SET status='reorged',confirmations=0,canonical_block_hash=NULL,
           canonical_block_height=NULL,last_observed_at=now(),updated_at=now()
     WHERE withdrawal_id=w.id;
    UPDATE multichain_withdrawal_requests
       SET status='reorged',confirmed_at=NULL,updated_at=now()
     WHERE id=w.id;
  END IF;
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'v31_native_confirmation_observation',
         CASE WHEN new_status='confirmed' THEN 'completed' ELSE 'deferred' END,
         jsonb_build_object('tx_hash',p_transaction_hash,'confirmations',p_confirmations,
           'canonical',p_canonical,'status',new_status,'block_hash',p_block_hash,
           'block_height',p_block_height));
  RETURN new_status;
END;
$v31$;

-- Block the legacy external Bitcoin Core approval/broadcast route for requests
-- on bitcoin-mainnet. The new V31 route must be explicitly btc-native.
CREATE OR REPLACE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.network_id='bitcoin-mainnet' THEN
    RAISE EXCEPTION 'legacy external Bitcoin Core withdrawals are disabled; use the V31 btc-native route'
      USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS reject_external_bitcoin_core_withdrawals ON multichain_withdrawal_requests;
CREATE TRIGGER reject_external_bitcoin_core_withdrawals
BEFORE INSERT OR UPDATE OF network_id ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION reject_legacy_external_bitcoin_mainnet_withdrawals();

COMMIT;
