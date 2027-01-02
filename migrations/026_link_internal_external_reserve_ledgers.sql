-- Link the V31 internal reserve ledger to the external Bitcoin Core Mainnet
-- reserve ledger without merging balances or creating synthetic collateral.
-- Schema only: no funds are moved, credited, signed, or broadcast by this migration.
BEGIN;

CREATE TABLE IF NOT EXISTS reserve_ledger_reconciliations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  internal_sync_run_id uuid NOT NULL
    REFERENCES native_network_reserve_sync_runs(id) ON DELETE RESTRICT,
  external_sync_run_id uuid NOT NULL
    REFERENCES bitcoin_mainnet_reserve_sync_runs(id) ON DELETE RESTRICT,
  internal_network_id text NOT NULL,
  internal_chain_id text NOT NULL,
  internal_genesis_hash text NOT NULL
    CHECK (internal_genesis_hash ~ '^[0-9a-f]{64}$'),
  internal_block_height bigint NOT NULL CHECK (internal_block_height >= 0),
  internal_block_hash text NOT NULL
    CHECK (internal_block_hash ~ '^[0-9a-f]{64}$'),
  internal_total_satoshis numeric(78,0) NOT NULL
    CHECK (internal_total_satoshis >= 0),
  internal_spendable_satoshis numeric(78,0) NOT NULL
    CHECK (internal_spendable_satoshis >= 0
       AND internal_spendable_satoshis <= internal_total_satoshis),
  external_chain text NOT NULL CHECK (external_chain = 'main'),
  external_block_height bigint NOT NULL CHECK (external_block_height >= 0),
  external_total_satoshis numeric(78,0) NOT NULL
    CHECK (external_total_satoshis >= 0),
  external_spendable_satoshis numeric(78,0) NOT NULL
    CHECK (external_spendable_satoshis >= 0
       AND external_spendable_satoshis <= external_total_satoshis),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','verified','discrepant','stale','failed')),
  verification_details jsonb NOT NULL DEFAULT '{}'::jsonb,
  observed_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (internal_sync_run_id, external_sync_run_id),
  CHECK (status <> 'verified' OR verified_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS reserve_ledger_reconciliations_latest_idx
  ON reserve_ledger_reconciliations(created_at DESC);
CREATE INDEX IF NOT EXISTS reserve_ledger_reconciliations_status_idx
  ON reserve_ledger_reconciliations(status, created_at DESC);

-- A settlement row binds one internal double-entry journal to one external
-- Bitcoin transaction. Amounts use integer satoshi/base units; the caller must
-- verify the V31-to-Bitcoin conversion policy before inserting the row.
CREATE TABLE IF NOT EXISTS reserve_ledger_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL UNIQUE
    CHECK (length(idempotency_key) BETWEEN 16 AND 200),
  internal_journal_id uuid NOT NULL UNIQUE
    REFERENCES ledger_journals(id) ON DELETE RESTRICT,
  external_txid text UNIQUE
    CHECK (external_txid IS NULL OR external_txid ~ '^[0-9a-f]{64}$'),
  external_output_index integer
    CHECK (external_output_index IS NULL OR external_output_index >= 0),
  internal_debit_satoshis numeric(78,0) NOT NULL
    CHECK (internal_debit_satoshis > 0),
  external_output_satoshis numeric(78,0) NOT NULL
    CHECK (external_output_satoshis > 0),
  external_fee_satoshis numeric(78,0) NOT NULL
    CHECK (external_fee_satoshis >= 0),
  status text NOT NULL DEFAULT 'prepared'
    CHECK (status IN ('prepared','reserved','signed','broadcast_unknown',
      'broadcast','confirming','settled','failed','reorged','cancelled')),
  confirmations integer NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  external_block_height bigint CHECK (external_block_height IS NULL OR external_block_height >= 0),
  external_block_hash text
    CHECK (external_block_hash IS NULL OR external_block_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CHECK (internal_debit_satoshis =
         external_output_satoshis + external_fee_satoshis),
  CHECK ((external_txid IS NULL) = (external_output_index IS NULL)),
  CHECK (status NOT IN ('broadcast','confirming','settled')
         OR external_txid IS NOT NULL),
  CHECK (status <> 'settled' OR
         (confirmations >= 6 AND external_block_height IS NOT NULL
          AND external_block_hash IS NOT NULL AND settled_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS reserve_ledger_settlements_status_idx
  ON reserve_ledger_settlements(status, created_at);
CREATE INDEX IF NOT EXISTS reserve_ledger_settlements_txid_idx
  ON reserve_ledger_settlements(external_txid)
  WHERE external_txid IS NOT NULL;

-- Read model deliberately exposes two balances, never their sum.
CREATE OR REPLACE VIEW reserve_ledger_link_status AS
SELECT
  r.id AS reconciliation_id,
  r.status AS reconciliation_status,
  r.internal_network_id,
  r.internal_chain_id,
  r.internal_genesis_hash,
  r.internal_block_height,
  r.internal_total_satoshis,
  r.internal_spendable_satoshis,
  r.external_chain,
  r.external_block_height,
  r.external_total_satoshis,
  r.external_spendable_satoshis,
  r.observed_at,
  r.verified_at,
  (r.status = 'verified'
    AND r.observed_at >= now() - interval '2 minutes') AS link_is_fresh,
  'separate_ledgers_not_additive'::text AS accounting_policy
FROM reserve_ledger_reconciliations r;

COMMIT;
