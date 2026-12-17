BEGIN;

-- User-initiated withdrawals from the independent BTC ledger to real Bitcoin
-- Mainnet. This schema is intentionally fail-closed: it does not enable
-- withdrawals, signing, or broadcasting by itself.
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_policy (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  source_asset_id TEXT NOT NULL DEFAULT 'btc-native'
    REFERENCES exchange_assets(id),
  destination_asset_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet'
    REFERENCES exchange_assets(id),
  required_confirmations INTEGER NOT NULL DEFAULT 6
    CHECK (required_confirmations BETWEEN 1 AND 100),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_asset_id <> destination_asset_id)
);

INSERT INTO bitcoin_mainnet_withdrawal_policy
  (id, enabled, source_asset_id, destination_asset_id, required_confirmations)
VALUES (1, FALSE, 'btc-native', 'bitcoin-mainnet', 6)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  source_asset_id TEXT NOT NULL DEFAULT 'btc-native'
    REFERENCES exchange_assets(id),
  destination_asset_id TEXT NOT NULL DEFAULT 'bitcoin-mainnet'
    REFERENCES exchange_assets(id),
  destination_address TEXT NOT NULL,
  destination_script_pub_key TEXT NOT NULL
    CHECK (destination_script_pub_key ~ '^([0-9a-f]{2})+$'),
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  network_fee_satoshis BIGINT NOT NULL DEFAULT 0
    CHECK (network_fee_satoshis >= 0),
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN (
      'requested','reserved','signing','signed','broadcast','confirmed',
      'failed','cancelled','manual_review'
    )),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 128),
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  ledger_reservation_journal_id UUID UNIQUE REFERENCES ledger_journals(id),
  payout_txid TEXT CHECK (payout_txid IS NULL OR payout_txid ~ '^[0-9a-f]{64}$'),
  raw_transaction_hash TEXT CHECK (
    raw_transaction_hash IS NULL OR raw_transaction_hash ~ '^[0-9a-f]{64}$'
  ),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  required_confirmations INTEGER NOT NULL DEFAULT 6
    CHECK (required_confirmations BETWEEN 1 AND 100),
  failure_code TEXT,
  failure_detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reserved_at TIMESTAMPTZ,
  broadcast_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  UNIQUE (user_id, idempotency_key),
  UNIQUE (payout_txid),
  CHECK (source_asset_id = 'btc-native'),
  CHECK (destination_asset_id = 'bitcoin-mainnet'),
  CHECK (status NOT IN ('reserved','signing','signed','broadcast','confirmed')
    OR (ledger_reservation_journal_id IS NOT NULL AND reserved_at IS NOT NULL)),
  CHECK (status NOT IN ('signed','broadcast','confirmed')
    OR raw_transaction_hash IS NOT NULL),
  CHECK (status NOT IN ('broadcast','confirmed')
    OR (payout_txid IS NOT NULL AND broadcast_at IS NOT NULL)),
  CHECK (status <> 'confirmed'
    OR (confirmations >= required_confirmations AND confirmed_at IS NOT NULL)),
  CHECK (status NOT IN ('failed','cancelled') OR failure_code IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawals_user_recent_idx
  ON bitcoin_mainnet_withdrawals(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawals_queue_idx
  ON bitcoin_mainnet_withdrawals(status, created_at)
  WHERE status IN ('requested','reserved','signing','signed','broadcast','manual_review');

-- A UTXO can be reserved by at most one withdrawal at a time. The FK ensures
-- that every selected input exists in the independently observed Mainnet set.
CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_utxo_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id UUID NOT NULL REFERENCES bitcoin_mainnet_withdrawals(id),
  utxo_txid TEXT NOT NULL,
  utxo_output_index BIGINT NOT NULL,
  amount_satoshis BIGINT NOT NULL CHECK (amount_satoshis > 0),
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','spent','released','quarantined')),
  reserved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at TIMESTAMPTZ,
  spent_by_txid TEXT CHECK (spent_by_txid IS NULL OR spent_by_txid ~ '^[0-9a-f]{64}$'),
  FOREIGN KEY (utxo_txid, utxo_output_index)
    REFERENCES bitcoin_mainnet_reserve_utxos(txid, output_index),
  CHECK (status <> 'spent' OR spent_by_txid IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_utxo_single_active_reservation
  ON bitcoin_mainnet_withdrawal_utxo_reservations(utxo_txid, utxo_output_index)
  WHERE status IN ('reserved','quarantined');
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_reservations_by_request
  ON bitcoin_mainnet_withdrawal_utxo_reservations(withdrawal_id, status);

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_withdrawal_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_id UUID NOT NULL REFERENCES bitcoin_mainnet_withdrawals(id),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'requested','ledger_reserved','utxos_reserved','signing_started',
    'transaction_signed','broadcast','confirmation_update',
    'confirmed','failed','cancelled','manual_review'
  )),
  actor TEXT NOT NULL CHECK (actor IN ('user','system','operator')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bitcoin_mainnet_withdrawal_events_timeline_idx
  ON bitcoin_mainnet_withdrawal_events(withdrawal_id, created_at);

COMMIT;
