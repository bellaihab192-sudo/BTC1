-- Migration 042: V31-native reserve withdrawals.
-- These are internal V31 chain transactions. No Bitcoin Core UTXOs, RPC,
-- PSBTs, raw Bitcoin transactions, or external reserve accounting are used.
BEGIN;

CREATE TABLE IF NOT EXISTS native_network_withdrawal_utxo_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  reserve_address_id uuid NOT NULL REFERENCES native_network_reserve_addresses(id) ON DELETE RESTRICT,
  network_id text NOT NULL CHECK (network_id='btc-native'),
  reserve_address text NOT NULL,
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index bigint NOT NULL CHECK (output_index BETWEEN 0 AND 4294967295),
  amount_satoshis numeric(78,0) NOT NULL CHECK (amount_satoshis > 0),
  coinbase boolean NOT NULL DEFAULT false,
  output_height bigint NOT NULL CHECK (output_height >= 0),
  snapshot_block_height bigint NOT NULL CHECK (snapshot_block_height >= 0),
  snapshot_block_hash text NOT NULL CHECK (snapshot_block_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','signed','broadcast','spent','released','reorged')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (withdrawal_id,txid,output_index)
);
CREATE UNIQUE INDEX IF NOT EXISTS native_network_one_active_reservation_per_outpoint
  ON native_network_withdrawal_utxo_reservations(txid,output_index)
  WHERE status IN ('reserved','signed','broadcast','spent','reorged');

CREATE TABLE IF NOT EXISTS native_network_withdrawal_executions (
  withdrawal_id uuid PRIMARY KEY REFERENCES multichain_withdrawal_requests(id) ON DELETE RESTRICT,
  signed_transaction jsonb,
  expected_txid text CHECK (expected_txid IS NULL OR expected_txid ~ '^[0-9a-f]{64}$'),
  observed_txid text CHECK (observed_txid IS NULL OR observed_txid ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'approved'
    CHECK (status IN ('approved','signed_persisted','broadcast','confirming','confirmed','reorged','failed')),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  block_hash text CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$'),
  block_height bigint CHECK (block_height IS NULL OR block_height >= 0),
  settlement_journal_id uuid REFERENCES ledger_journals(id),
  reversal_journal_id uuid REFERENCES ledger_journals(id),
  last_observed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status NOT IN ('signed_persisted','broadcast','confirming','confirmed','reorged')
         OR (signed_transaction IS NOT NULL AND expected_txid IS NOT NULL)),
  CHECK (status NOT IN ('broadcast','confirming','confirmed','reorged')
         OR observed_txid IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS native_network_withdrawal_expected_txid_unique
  ON native_network_withdrawal_executions(expected_txid)
  WHERE expected_txid IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS native_network_withdrawal_observed_txid_unique
  ON native_network_withdrawal_executions(observed_txid)
  WHERE observed_txid IS NOT NULL;

CREATE TABLE IF NOT EXISTS native_network_withdrawal_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id uuid NOT NULL UNIQUE
    REFERENCES native_network_withdrawal_executions(withdrawal_id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','leased','retry','signed','succeeded','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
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
CREATE INDEX IF NOT EXISTS native_network_withdrawal_jobs_claim_idx
  ON native_network_withdrawal_jobs(available_at,created_at)
  WHERE status IN ('pending','retry');

-- Approval reserves canonical V31 UTXOs and locks the customer's ledger balance
-- in one transaction. Snapshot rows are copied into the reservation record so
-- periodic snapshot refreshes cannot erase the execution's audit evidence.
CREATE OR REPLACE FUNCTION approve_native_network_withdrawal(
  p_withdrawal_id uuid,
  p_reviewer_id uuid,
  p_review_note text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  reserve native_network_reserve_addresses%ROWTYPE;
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
  IF NOT FOUND THEN RAISE EXCEPTION 'native withdrawal not found'; END IF;
  IF w.network_id<>'btc-native' OR w.asset_id<>'btc-native' THEN
    RAISE EXCEPTION 'withdrawal must target the V31 native BTC network and asset';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks n
    JOIN exchange_assets a ON a.id=n.native_asset_id
    WHERE n.id='btc-native' AND a.id='btc-native'
      AND n.withdrawal_enabled=true AND a.withdrawal_enabled=true
  ) THEN
    RAISE EXCEPTION 'V31 native withdrawals are disabled by network or asset policy';
  END IF;
  IF w.status NOT IN ('requested','reviewing') THEN
    RAISE EXCEPTION 'native withdrawal is not awaiting approval';
  END IF;
  IF p_reviewer_id IS NULL THEN RAISE EXCEPTION 'reviewer identity is required'; END IF;
  IF w.reviewed_by IS NOT NULL AND w.reviewed_by<>p_reviewer_id THEN
    RAISE EXCEPTION 'native withdrawal already has a different reviewer';
  END IF;
  IF w.amount_base_units<=0 OR w.fee_base_units<0
     OR w.amount_base_units>2100000000000000
     OR w.fee_base_units>2100000000000000 THEN
    RAISE EXCEPTION 'native withdrawal amount or fee is outside the V31 monetary range';
  END IF;
  required_sats := w.amount_base_units+w.fee_base_units;

  SELECT * INTO reserve
    FROM native_network_reserve_addresses
   WHERE network_id='btc-native'
     AND address='btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
     AND verification_status='verified'
     AND last_verified_at>=now()-interval '5 minutes'
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'official V31 reserve snapshot is not freshly verified';
  END IF;

  SELECT id INTO available_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native' AND account_type='user_available'
   FOR UPDATE;
  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native' AND account_type='user_locked'
   FOR UPDATE;
  IF available_account IS NULL OR locked_account IS NULL THEN
    RAISE EXCEPTION 'native BTC user available/locked ledger accounts are missing';
  END IF;
  SELECT COALESCE(sum(amount_base_units),0) INTO available_balance
    FROM ledger_postings WHERE account_id=available_account AND asset_key='btc-native';
  IF available_balance<required_sats THEN
    RAISE EXCEPTION 'insufficient available native BTC balance';
  END IF;

  FOR u IN
    SELECT s.txid,s.output_index,s.value_satoshis,s.coinbase,s.output_height,
           s.snapshot_block_height,s.snapshot_block_hash
      FROM native_network_reserve_utxos s
     WHERE s.reserve_address_id=reserve.id
       AND s.network_id='btc-native'
       AND s.reserve_address=reserve.address
       AND s.output_address=reserve.address
       AND s.asset_id='btc:native'
       AND s.is_spendable=true
       AND s.pool_id IS NULL
       AND s.amm_reserve_pool_id IS NULL
       AND s.lp_token_pool_id IS NULL
       AND s.snapshot_at>=now()-interval '5 minutes'
       AND NOT EXISTS (
         SELECT 1 FROM native_network_withdrawal_utxo_reservations x
          WHERE x.txid=s.txid AND x.output_index=s.output_index
            AND x.status IN ('reserved','signed','broadcast','spent','reorged')
       )
     ORDER BY s.value_satoshis DESC,s.txid,s.output_index
     LIMIT 100
     FOR UPDATE OF s SKIP LOCKED
  LOOP
    INSERT INTO native_network_withdrawal_utxo_reservations
      (withdrawal_id,reserve_address_id,network_id,reserve_address,txid,output_index,
       amount_satoshis,coinbase,output_height,snapshot_block_height,snapshot_block_hash)
    VALUES
      (w.id,reserve.id,'btc-native',reserve.address,u.txid,u.output_index,
       u.value_satoshis,u.coinbase,u.output_height,u.snapshot_block_height,u.snapshot_block_hash);
    selected_sats := selected_sats+u.value_satoshis;
    EXIT WHEN selected_sats>=required_sats;
  END LOOP;
  IF selected_sats<required_sats THEN
    RAISE EXCEPTION 'insufficient fresh, mature, unreserved native reserve UTXOs';
  END IF;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'native_network_withdrawal_reservation',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),journal_id,available_account,'btc-native',-required_sats),
    (gen_random_uuid(),journal_id,locked_account,'btc-native',required_sats);
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;

  INSERT INTO native_network_withdrawal_executions(withdrawal_id,status)
  VALUES(w.id,'approved') ON CONFLICT(withdrawal_id) DO NOTHING;
  INSERT INTO native_network_withdrawal_jobs(withdrawal_id,status)
  VALUES(w.id,'pending') ON CONFLICT(withdrawal_id) DO NOTHING;

  UPDATE multichain_withdrawal_requests
     SET status='approved',reviewed_by=p_reviewer_id,review_note=p_review_note,
         ledger_journal_id=journal_id,updated_at=now()
   WHERE id=w.id;

  INSERT INTO custody_audit_events(actor_user_id,subject_type,subject_id,action,outcome,details)
  VALUES(p_reviewer_id,'withdrawal',w.id::text,'v31_native_withdrawal_atomic_approval','completed',
    jsonb_build_object('network_id','btc-native','asset_id','btc-native',
      'amount_satoshis',w.amount_base_units,'fee_satoshis',w.fee_base_units,
      'reserved_native_utxo_satoshis',selected_sats,'snapshot_height',
      (SELECT max(snapshot_block_height) FROM native_network_withdrawal_utxo_reservations WHERE withdrawal_id=w.id),
      'ledger_journal_id',journal_id));
  RETURN journal_id;
END;
$$;

CREATE OR REPLACE FUNCTION claim_native_network_withdrawal_job(
  p_worker_id text,
  p_lease_seconds integer DEFAULT 120
) RETURNS TABLE(job_id uuid,withdrawal_id uuid,attempts integer)
LANGUAGE plpgsql
AS $$
DECLARE claimed native_network_withdrawal_jobs%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR length(trim(p_worker_id))<3 OR length(p_worker_id)>128 THEN
    RAISE EXCEPTION 'valid native withdrawal worker identity is required';
  END IF;
  IF p_lease_seconds<15 OR p_lease_seconds>600 THEN
    RAISE EXCEPTION 'native withdrawal job lease must be between 15 and 600 seconds';
  END IF;
  UPDATE native_network_withdrawal_jobs
     SET status='retry',lease_owner=NULL,lease_expires_at=NULL,available_at=now(),
         last_error_code=COALESCE(last_error_code,'worker_lease_expired'),
         last_error_at=COALESCE(last_error_at,now()),updated_at=now()
   WHERE status='leased' AND lease_expires_at<=now();
  SELECT * INTO claimed FROM native_network_withdrawal_jobs
   WHERE status IN ('pending','retry') AND available_at<=now()
   ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE native_network_withdrawal_jobs
     SET status='leased',lease_owner=p_worker_id,
         lease_expires_at=now()+make_interval(secs=>p_lease_seconds),
         attempts=attempts+1,updated_at=now()
   WHERE id=claimed.id RETURNING * INTO claimed;
  RETURN QUERY SELECT claimed.id,claimed.withdrawal_id,claimed.attempts;
END;
$$;

-- Confirmation settlement is based solely on canonical V31 inclusion.
CREATE OR REPLACE FUNCTION settle_native_network_withdrawal(
  p_withdrawal_id uuid,
  p_confirmations integer,
  p_block_hash text,
  p_block_height bigint
) RETURNS uuid
LANGUAGE plpgsql
AS $$
DECLARE
  w multichain_withdrawal_requests%ROWTYPE;
  e native_network_withdrawal_executions%ROWTYPE;
  required_conf integer;
  locked_account uuid;
  clearing_account uuid;
  locked_balance numeric(78,0);
  journal_id uuid := gen_random_uuid();
  settled numeric(78,0);
BEGIN
  SELECT * INTO w FROM multichain_withdrawal_requests WHERE id=p_withdrawal_id FOR UPDATE;
  SELECT * INTO e FROM native_network_withdrawal_executions WHERE withdrawal_id=p_withdrawal_id FOR UPDATE;
  IF w.id IS NULL OR e.withdrawal_id IS NULL OR e.status NOT IN ('broadcast','confirming','confirmed') THEN
    RAISE EXCEPTION 'native withdrawal is not in a confirmable state';
  END IF;
  SELECT confirmations_required INTO required_conf FROM exchange_networks WHERE id='btc-native';
  IF required_conf IS NULL OR p_confirmations IS NULL OR p_confirmations<required_conf OR
     p_block_hash IS NULL OR p_block_hash !~ '^[0-9a-f]{64}
    RAISE EXCEPTION 'canonical V31 confirmation threshold or block evidence is not satisfied';
  END IF;
  IF e.settlement_journal_id IS NOT NULL THEN RETURN e.settlement_journal_id; END IF;

  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native' AND account_type='user_locked' FOR UPDATE;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES(NULL,'btc-native','clearing')
  ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING;
  SELECT id INTO clearing_account FROM ledger_accounts
   WHERE owner_user_id IS NULL AND asset_id='btc-native' AND account_type='clearing' FOR UPDATE;
  settled := w.amount_base_units+w.fee_base_units;
  IF locked_account IS NULL OR clearing_account IS NULL THEN RAISE EXCEPTION 'native BTC settlement accounts are missing'; END IF;
  SELECT COALESCE(sum(amount_base_units),0) INTO locked_balance
    FROM ledger_postings WHERE account_id=locked_account AND asset_key='btc-native';
  IF locked_balance<settled THEN
    RAISE EXCEPTION 'locked native BTC ledger balance is below the approved withdrawal amount and fee';
  END IF;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'native_network_withdrawal_settlement',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),journal_id,locked_account,'btc-native',-settled),
    (gen_random_uuid(),journal_id,clearing_account,'btc-native',settled);
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
  UPDATE native_network_withdrawal_executions
     SET status='confirmed',confirmations=p_confirmations,block_hash=p_block_hash,
         block_height=p_block_height,settlement_journal_id=journal_id,reversal_journal_id=NULL,
         last_observed_at=now(),updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status='confirmed',confirmed_at=now(),updated_at=now()
   WHERE id=p_withdrawal_id;
  UPDATE native_network_withdrawal_utxo_reservations
     SET status='spent',updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id AND status IN ('broadcast','signed','reserved','reorged');
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'v31_native_withdrawal_settlement','completed',
    jsonb_build_object('txid',e.observed_txid,'confirmations',p_confirmations,
      'block_hash',p_block_hash,'block_height',p_block_height,'journal_id',journal_id));
  RETURN journal_id;
END;
$$;

COMMIT;
 OR p_block_height IS NULL OR p_block_height<0 THEN
    RAISE EXCEPTION 'canonical V31 confirmation threshold or block evidence is not satisfied';
  END IF;
  IF e.settlement_journal_id IS NOT NULL THEN RETURN e.settlement_journal_id; END IF;

  SELECT id INTO locked_account FROM ledger_accounts
   WHERE owner_user_id=w.user_id AND asset_id='btc-native' AND account_type='user_locked' FOR UPDATE;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES(NULL,'btc-native','clearing')
  ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING;
  SELECT id INTO clearing_account FROM ledger_accounts
   WHERE owner_user_id IS NULL AND asset_id='btc-native' AND account_type='clearing' FOR UPDATE;
  settled := w.amount_base_units+w.fee_base_units;
  IF locked_account IS NULL OR clearing_account IS NULL THEN RAISE EXCEPTION 'native BTC settlement accounts are missing'; END IF;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(journal_id,'native_network_withdrawal_settlement',w.id,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),journal_id,locked_account,'btc-native',-settled),
    (gen_random_uuid(),journal_id,clearing_account,'btc-native',settled);
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;
  UPDATE native_network_withdrawal_executions
     SET status='confirmed',confirmations=p_confirmations,block_hash=p_block_hash,
         block_height=p_block_height,settlement_journal_id=journal_id,reversal_journal_id=NULL,
         last_observed_at=now(),updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id;
  UPDATE multichain_withdrawal_requests
     SET status='confirmed',confirmed_at=now(),updated_at=now()
   WHERE id=p_withdrawal_id;
  UPDATE native_network_withdrawal_utxo_reservations
     SET status='spent',updated_at=now()
   WHERE withdrawal_id=p_withdrawal_id AND status IN ('broadcast','signed','reserved','reorged');
  INSERT INTO custody_audit_events(subject_type,subject_id,action,outcome,details)
  VALUES('withdrawal',w.id::text,'v31_native_withdrawal_settlement','completed',
    jsonb_build_object('txid',e.observed_txid,'confirmations',p_confirmations,
      'block_hash',p_block_hash,'block_height',p_block_height,'journal_id',journal_id));
  RETURN journal_id;
END;
$$;

COMMIT;
