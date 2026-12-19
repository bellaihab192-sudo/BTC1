BEGIN;

-- Link the canonical exchange withdrawal to a durable Bitcoin Mainnet worker
-- row. The exchange request owns the only initial ledger reservation.
ALTER TABLE multichain_withdrawal_requests
  ADD COLUMN IF NOT EXISTS destination_script_pub_key TEXT
    CHECK (destination_script_pub_key IS NULL OR destination_script_pub_key ~ '^([0-9a-f]{2})+$'),
  ADD COLUMN IF NOT EXISTS confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  ADD COLUMN IF NOT EXISTS required_confirmations INTEGER NOT NULL DEFAULT 6 CHECK (required_confirmations >= 1);
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  unified_request_id UUID NOT NULL UNIQUE REFERENCES multichain_withdrawal_requests(id),
  user_id UUID NOT NULL REFERENCES app_users(id),
  source_asset_id TEXT NOT NULL DEFAULT 'btc-native' REFERENCES exchange_assets(id),
  destination_asset_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet' REFERENCES exchange_assets(id),
  destination_address TEXT NOT NULL,
  destination_script_pub_key TEXT NOT NULL CHECK (destination_script_pub_key ~ '^([0-9a-f]{2})+$'),
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  network_fee_satoshis BIGINT NOT NULL DEFAULT 0 CHECK (network_fee_satoshis >= 0),
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','reserved','signing','signed','broadcast','confirmed','failed','cancelled','manual_review')),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ledger_reservation_journal_id UUID NOT NULL REFERENCES ledger_journals(id),
  payout_txid TEXT CHECK (payout_txid IS NULL OR payout_txid ~ '^[0-9a-f]{64}$'),
  raw_transaction_hash TEXT CHECK (raw_transaction_hash IS NULL OR raw_transaction_hash ~ '^[0-9a-f]{64}$'),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  required_confirmations INTEGER NOT NULL DEFAULT 6 CHECK (required_confirmations BETWEEN 6 AND 100),
  failure_code TEXT,
  failure_detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reserved_at TIMESTAMPTZ,
  broadcast_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  UNIQUE (payout_txid),
  CHECK (source_asset_id='btc-native' AND destination_asset_id='bitcoin-mainnet'),
  CHECK (status NOT IN ('reserved','signing','signed','broadcast','confirmed') OR reserved_at IS NOT NULL),
  CHECK (status NOT IN ('signed','broadcast','confirmed') OR raw_transaction_hash IS NOT NULL),
  CHECK (status NOT IN ('broadcast','confirmed') OR (payout_txid IS NOT NULL AND broadcast_at IS NOT NULL)),
  CHECK (status <> 'confirmed' OR (confirmations >= required_confirmations AND confirmed_at IS NOT NULL)),
  CHECK (status NOT IN ('failed','cancelled') OR failure_code IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawals_user_recent_idx
  ON bitcoin_mainnet_withdrawals(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawals_queue_idx
  ON bitcoin_mainnet_withdrawals(status,created_at)
  WHERE status IN ('requested','reserved','signing','signed','broadcast','manual_review');

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id UUID NOT NULL REFERENCES bitcoin_mainnet_withdrawals(id),
  utxo_txid TEXT NOT NULL,
  utxo_output_index BIGINT NOT NULL,
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','spent','released','quarantined')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  spent_by_txid TEXT CHECK (spent_by_txid IS NULL OR spent_by_txid ~ '^[0-9a-f]{64}$'),
  FOREIGN KEY (utxo_txid,utxo_output_index) REFERENCES bitcoin_mainnet_reserve_utxos(txid,output_index),
  CHECK (status <> 'spent' OR spent_by_txid IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_utxo_single_active_reservation
  ON bitcoin_mainnet_withdrawal_utxo_reservations(utxo_txid,utxo_output_index)
  WHERE status IN ('reserved','quarantined');
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_reservations_by_request
  ON bitcoin_mainnet_withdrawal_utxo_reservations(withdrawal_id,status);

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id UUID NOT NULL REFERENCES bitcoin_mainnet_withdrawals(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'requested','ledger_reserved','utxos_reserved','signing_started','transaction_signed',
    'broadcast','confirmation_update','confirmed','failed','cancelled','manual_review'
  )),
  actor TEXT NOT NULL CHECK (actor IN ('user','system','operator')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_events_timeline_idx
  ON bitcoin_mainnet_withdrawal_events(withdrawal_id,created_at);

-- Only an approved canonical request can enter the worker queue. Its existing
-- ledger_journal_id is reused; this trigger does not create a second reservation.
CREATE OR REPLACE FUNCTION enqueue_approved_bitcoin_mainnet_withdrawal()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_script TEXT;
  v_hash TEXT;
BEGIN
  IF NEW.status='approved' AND OLD.status IS DISTINCT FROM 'approved'
     AND NEW.network_id='bitcoin-mainnet' THEN
    IF NEW.asset_id <> 'btc-native' OR NEW.ledger_journal_id IS NULL
       OR NEW.destination_script_pub_key IS NULL
       OR NEW.amount_base_units > 2100000000000000
       OR NEW.fee_base_units > 2100000000000000 THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal is missing valid BTC-native reservation or destination binding'
        USING ERRCODE='23514';
    END IF;
    v_script := NEW.destination_script_pub_key;
    v_hash := md5(NEW.id::text || ':' || NEW.user_id::text || ':' || NEW.destination_address || ':' ||
      NEW.amount_base_units::text || ':' || NEW.fee_base_units::text || ':' || NEW.idempotency_key) ||
      md5('worker:' || NEW.idempotency_key || ':' || NEW.id::text);
    INSERT INTO bitcoin_mainnet_withdrawals(
      unified_request_id,user_id,destination_address,destination_script_pub_key,
      amount_satoshis,network_fee_satoshis,idempotency_key,request_hash,
      ledger_reservation_journal_id,required_confirmations
    ) VALUES (
      NEW.id,NEW.user_id,NEW.destination_address,v_script,
      NEW.amount_base_units::bigint,0,NEW.idempotency_key,v_hash,
      NEW.ledger_journal_id,6
    )
    ON CONFLICT (unified_request_id) DO NOTHING;
    INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
    SELECT id,'requested','system',jsonb_build_object('unified_request_id',NEW.id,'ledger_journal_reused',NEW.ledger_journal_id)
    FROM bitcoin_mainnet_withdrawals WHERE unified_request_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS enqueue_approved_bitcoin_mainnet_withdrawal ON multichain_withdrawal_requests;
CREATE TRIGGER enqueue_approved_bitcoin_mainnet_withdrawal
AFTER UPDATE OF status ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION enqueue_approved_bitcoin_mainnet_withdrawal();

COMMIT;
),
  ADD COLUMN IF NOT EXISTS confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  ADD COLUMN IF NOT EXISTS required_confirmations INTEGER NOT NULL DEFAULT 6 CHECK (required_confirmations >= 1);

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  unified_request_id UUID NOT NULL UNIQUE REFERENCES multichain_withdrawal_requests(id),
  user_id UUID NOT NULL REFERENCES app_users(id),
  source_asset_id TEXT NOT NULL DEFAULT 'btc-native' REFERENCES exchange_assets(id),
  destination_asset_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet' REFERENCES exchange_assets(id),
  destination_address TEXT NOT NULL,
  destination_script_pub_key TEXT NOT NULL CHECK (destination_script_pub_key ~ '^([0-9a-f]{2})+$'),
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  network_fee_satoshis BIGINT NOT NULL DEFAULT 0 CHECK (network_fee_satoshis >= 0),
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','reserved','signing','signed','broadcast','confirmed','failed','cancelled','manual_review')),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ledger_reservation_journal_id UUID NOT NULL REFERENCES ledger_journals(id),
  payout_txid TEXT CHECK (payout_txid IS NULL OR payout_txid ~ '^[0-9a-f]{64}$'),
  raw_transaction_hash TEXT CHECK (raw_transaction_hash IS NULL OR raw_transaction_hash ~ '^[0-9a-f]{64}$'),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  required_confirmations INTEGER NOT NULL DEFAULT 6 CHECK (required_confirmations BETWEEN 6 AND 100),
  failure_code TEXT,
  failure_detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reserved_at TIMESTAMPTZ,
  broadcast_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  UNIQUE (payout_txid),
  CHECK (source_asset_id='btc-native' AND destination_asset_id='bitcoin-mainnet'),
  CHECK (status NOT IN ('reserved','signing','signed','broadcast','confirmed') OR reserved_at IS NOT NULL),
  CHECK (status NOT IN ('signed','broadcast','confirmed') OR raw_transaction_hash IS NOT NULL),
  CHECK (status NOT IN ('broadcast','confirmed') OR (payout_txid IS NOT NULL AND broadcast_at IS NOT NULL)),
  CHECK (status <> 'confirmed' OR (confirmations >= required_confirmations AND confirmed_at IS NOT NULL)),
  CHECK (status NOT IN ('failed','cancelled') OR failure_code IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawals_user_recent_idx
  ON bitcoin_mainnet_withdrawals(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawals_queue_idx
  ON bitcoin_mainnet_withdrawals(status,created_at)
  WHERE status IN ('requested','reserved','signing','signed','broadcast','manual_review');

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id UUID NOT NULL REFERENCES bitcoin_mainnet_withdrawals(id),
  utxo_txid TEXT NOT NULL,
  utxo_output_index BIGINT NOT NULL,
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','spent','released','quarantined')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  spent_by_txid TEXT CHECK (spent_by_txid IS NULL OR spent_by_txid ~ '^[0-9a-f]{64}$'),
  FOREIGN KEY (utxo_txid,utxo_output_index) REFERENCES bitcoin_mainnet_reserve_utxos(txid,output_index),
  CHECK (status <> 'spent' OR spent_by_txid IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_utxo_single_active_reservation
  ON bitcoin_mainnet_withdrawal_utxo_reservations(utxo_txid,utxo_output_index)
  WHERE status IN ('reserved','quarantined');
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_reservations_by_request
  ON bitcoin_mainnet_withdrawal_utxo_reservations(withdrawal_id,status);

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id UUID NOT NULL REFERENCES bitcoin_mainnet_withdrawals(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'requested','ledger_reserved','utxos_reserved','signing_started','transaction_signed',
    'broadcast','confirmation_update','confirmed','failed','cancelled','manual_review'
  )),
  actor TEXT NOT NULL CHECK (actor IN ('user','system','operator')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_events_timeline_idx
  ON bitcoin_mainnet_withdrawal_events(withdrawal_id,created_at);

-- Only an approved canonical request can enter the worker queue. Its existing
-- ledger_journal_id is reused; this trigger does not create a second reservation.
CREATE OR REPLACE FUNCTION enqueue_approved_bitcoin_mainnet_withdrawal()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_script TEXT;
  v_hash TEXT;
BEGIN
  IF NEW.status='approved' AND OLD.status IS DISTINCT FROM 'approved'
     AND NEW.network_id='bitcoin-mainnet' THEN
    IF NEW.asset_id <> 'btc-native' OR NEW.ledger_journal_id IS NULL
       OR NEW.destination_script_pub_key IS NULL
       OR NEW.amount_base_units > 2100000000000000
       OR NEW.fee_base_units > 2100000000000000 THEN
      RAISE EXCEPTION 'Bitcoin Mainnet withdrawal is missing valid BTC-native reservation or destination binding'
        USING ERRCODE='23514';
    END IF;
    v_script := NEW.destination_script_pub_key;
    v_hash := md5(NEW.id::text || ':' || NEW.user_id::text || ':' || NEW.destination_address || ':' ||
      NEW.amount_base_units::text || ':' || NEW.fee_base_units::text || ':' || NEW.idempotency_key) ||
      md5('worker:' || NEW.idempotency_key || ':' || NEW.id::text);
    INSERT INTO bitcoin_mainnet_withdrawals(
      unified_request_id,user_id,destination_address,destination_script_pub_key,
      amount_satoshis,network_fee_satoshis,idempotency_key,request_hash,
      ledger_reservation_journal_id,required_confirmations
    ) VALUES (
      NEW.id,NEW.user_id,NEW.destination_address,v_script,
      NEW.amount_base_units::bigint,0,NEW.idempotency_key,v_hash,
      NEW.ledger_journal_id,6
    )
    ON CONFLICT (unified_request_id) DO NOTHING;
    INSERT INTO bitcoin_mainnet_withdrawal_events(withdrawal_id,event_type,actor,details)
    SELECT id,'requested','system',jsonb_build_object('unified_request_id',NEW.id,'ledger_journal_reused',NEW.ledger_journal_id)
    FROM bitcoin_mainnet_withdrawals WHERE unified_request_id=NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS enqueue_approved_bitcoin_mainnet_withdrawal ON multichain_withdrawal_requests;
CREATE TRIGGER enqueue_approved_bitcoin_mainnet_withdrawal
AFTER UPDATE OF status ON multichain_withdrawal_requests
FOR EACH ROW EXECUTE FUNCTION enqueue_approved_bitcoin_mainnet_withdrawal();

COMMIT;
