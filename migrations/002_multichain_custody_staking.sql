-- Multi-network custody, deposits/withdrawals, bridge tracking, and staking foundation.
-- This migration defines durable records only. It does NOT enable chain signing,
-- broadcast, bridge mint/release, or staking payouts. Those require audited workers
-- and network-specific adapters before any asset is enabled.
BEGIN;

CREATE TABLE IF NOT EXISTS exchange_networks (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  family TEXT NOT NULL CHECK (family IN ('bitcoin','evm','solana','other')),
  chain_id TEXT,
  native_asset_id TEXT REFERENCES exchange_assets(id),
  confirmations_required INTEGER NOT NULL DEFAULT 1 CHECK (confirmations_required > 0),
  deposit_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  withdrawal_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  bridge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_deposit_addresses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  address TEXT NOT NULL,
  memo_tag TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired','quarantined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, asset_id, network_id, address)
);
CREATE INDEX IF NOT EXISTS user_deposit_addresses_lookup_idx
  ON user_deposit_addresses(network_id, address) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS chain_deposits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  deposit_address_id UUID REFERENCES user_deposit_addresses(id),
  txid TEXT NOT NULL,
  output_index BIGINT NOT NULL DEFAULT 0 CHECK (output_index >= 0),
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  confirmations INTEGER NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  required_confirmations INTEGER NOT NULL CHECK (required_confirmations > 0),
  status TEXT NOT NULL DEFAULT 'detected'
    CHECK (status IN ('detected','confirming','credited','reorged','rejected')),
  ledger_journal_id UUID UNIQUE REFERENCES ledger_journals(id),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finalized_at TIMESTAMPTZ,
  UNIQUE (network_id, txid, output_index),
  CHECK ((status = 'credited' AND ledger_journal_id IS NOT NULL AND finalized_at IS NOT NULL)
      OR status <> 'credited')
);
CREATE INDEX IF NOT EXISTS chain_deposits_user_recent_idx
  ON chain_deposits(user_id, first_seen_at DESC);
CREATE INDEX IF NOT EXISTS chain_deposits_pending_idx
  ON chain_deposits(network_id, status, first_seen_at)
  WHERE status IN ('detected','confirming');

CREATE TABLE IF NOT EXISTS multichain_withdrawal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  destination_address TEXT NOT NULL,
  destination_tag TEXT,
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  fee_base_units NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (fee_base_units >= 0),
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','reviewing','approved','broadcasting','broadcast','confirmed','rejected','cancelled','failed')),
  idempotency_key TEXT NOT NULL,
  txid TEXT,
  ledger_journal_id UUID REFERENCES ledger_journals(id),
  reviewed_by UUID REFERENCES app_users(id),
  review_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  broadcast_at TIMESTAMPTZ,
  confirmed_at TIMESTAMPTZ,
  UNIQUE (user_id, idempotency_key),
  UNIQUE (network_id, txid),
  CHECK (status NOT IN ('broadcast','confirmed') OR txid IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS multichain_withdrawal_requests_queue_idx
  ON multichain_withdrawal_requests(status, created_at)
  WHERE status IN ('requested','reviewing','approved','broadcasting','broadcast');

CREATE TABLE IF NOT EXISTS bridge_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  source_network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  destination_network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  source_txid TEXT,
  destination_txid TEXT,
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  fee_base_units NUMERIC(78,0) NOT NULL DEFAULT 0 CHECK (fee_base_units >= 0),
  status TEXT NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','source_confirming','source_finalized','locked_or_burned','destination_pending','completed','refunded','rejected','manual_review')),
  idempotency_key TEXT NOT NULL,
  source_finalized_at TIMESTAMPTZ,
  destination_finalized_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK (source_network_id <> destination_network_id),
  CHECK (status <> 'completed' OR (source_txid IS NOT NULL AND destination_txid IS NOT NULL AND destination_finalized_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS bridge_source_tx_unique
  ON bridge_transfers(source_network_id, source_txid) WHERE source_txid IS NOT NULL;
CREATE INDEX IF NOT EXISTS bridge_transfers_pending_idx
  ON bridge_transfers(status, created_at)
  WHERE status NOT IN ('completed','refunded','rejected');

CREATE TABLE IF NOT EXISTS staking_programs (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES exchange_assets(id),
  network_id TEXT NOT NULL REFERENCES exchange_networks(id),
  display_name TEXT NOT NULL,
  minimum_base_units NUMERIC(78,0) NOT NULL CHECK (minimum_base_units > 0),
  maximum_base_units NUMERIC(78,0) CHECK (maximum_base_units IS NULL OR maximum_base_units >= minimum_base_units),
  lock_seconds BIGINT NOT NULL DEFAULT 0 CHECK (lock_seconds >= 0),
  reward_rate_bps INTEGER NOT NULL CHECK (reward_rate_bps BETWEEN 0 AND 100000),
  status TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled','active','paused','retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staking_positions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES app_users(id),
  program_id TEXT NOT NULL REFERENCES staking_programs(id),
  principal_base_units NUMERIC(78,0) NOT NULL CHECK (principal_base_units > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','active','unbonding','withdrawn','cancelled')),
  opened_at TIMESTAMPTZ,
  unlock_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ,
  principal_journal_id UUID UNIQUE REFERENCES ledger_journals(id),
  withdrawal_journal_id UUID UNIQUE REFERENCES ledger_journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (status <> 'active' OR opened_at IS NOT NULL),
  CHECK (status <> 'withdrawn' OR (closed_at IS NOT NULL AND withdrawal_journal_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS staking_positions_user_idx
  ON staking_positions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS staking_rewards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  position_id UUID NOT NULL REFERENCES staking_positions(id),
  amount_base_units NUMERIC(78,0) NOT NULL CHECK (amount_base_units > 0),
  period_start TIMESTAMPTZ NOT NULL,
  period_end TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'accrued' CHECK (status IN ('accrued','paid','reversed')),
  ledger_journal_id UUID UNIQUE REFERENCES ledger_journals(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end > period_start),
  CHECK (status <> 'paid' OR ledger_journal_id IS NOT NULL),
  UNIQUE (position_id, period_start, period_end)
);

CREATE TABLE IF NOT EXISTS custody_audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID REFERENCES app_users(id),
  subject_type TEXT NOT NULL CHECK (subject_type IN ('deposit','withdrawal','bridge','staking_position','network_config')),
  subject_id TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted','rejected','deferred','completed')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS custody_audit_subject_idx
  ON custody_audit_events(subject_type, subject_id, created_at);

COMMIT;
