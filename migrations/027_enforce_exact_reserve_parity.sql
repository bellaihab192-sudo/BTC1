-- Exact reserve parity: V31 is a mirror of the external Bitcoin Core Mainnet reserve.
-- Schema/read-model only. No funds are moved, minted, signed, or broadcast.
BEGIN;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'reserve_reconciliation_verified_amounts_must_match'
      AND conrelid = 'reserve_ledger_reconciliations'::regclass
  ) THEN
    ALTER TABLE reserve_ledger_reconciliations
      ADD CONSTRAINT reserve_reconciliation_verified_amounts_must_match
      CHECK (
        status <> 'verified'
        OR (
          internal_total_satoshis = external_total_satoshis
          AND internal_spendable_satoshis = external_spendable_satoshis
        )
      ) NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE VIEW reserve_ledger_link_status AS
WITH latest AS (
  SELECT r.*
  FROM reserve_ledger_reconciliations r
  ORDER BY r.observed_at DESC, r.created_at DESC
  LIMIT 1
)
SELECT
  id AS reconciliation_id,
  CASE
    WHEN status = 'verified'
      AND observed_at >= now() - interval '2 minutes'
      AND internal_total_satoshis = external_total_satoshis
      AND internal_spendable_satoshis = external_spendable_satoshis
    THEN 'verified'
    WHEN observed_at < now() - interval '2 minutes' THEN 'stale'
    WHEN internal_total_satoshis <> external_total_satoshis
      OR internal_spendable_satoshis <> external_spendable_satoshis
    THEN 'discrepant'
    ELSE status
  END AS reconciliation_status,
  internal_network_id, internal_chain_id, internal_genesis_hash,
  internal_block_height, external_chain, external_block_height,
  internal_total_satoshis, external_total_satoshis,
  internal_spendable_satoshis, external_spendable_satoshis,
  CASE
    WHEN status = 'verified'
      AND observed_at >= now() - interval '2 minutes'
      AND internal_total_satoshis = external_total_satoshis
      AND internal_spendable_satoshis = external_spendable_satoshis
    THEN external_total_satoshis ELSE NULL
  END AS canonical_reserve_satoshis,
  CASE
    WHEN status = 'verified'
      AND observed_at >= now() - interval '2 minutes'
      AND internal_total_satoshis = external_total_satoshis
      AND internal_spendable_satoshis = external_spendable_satoshis
    THEN external_spendable_satoshis ELSE NULL
  END AS canonical_spendable_reserve_satoshis,
  (status = 'verified'
    AND observed_at >= now() - interval '2 minutes'
    AND internal_total_satoshis = external_total_satoshis
    AND internal_spendable_satoshis = external_spendable_satoshis) AS link_is_fresh,
  'single_canonical_balance_exact_parity_required'::text AS accounting_policy,
  observed_at, verified_at
FROM latest;
COMMIT;
