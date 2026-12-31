-- Migration 034: the official native-network reserve and its Bitcoin Mainnet
-- representation are ONE backing reserve. Internal values are a mirror only;
-- they must never be added to externally verified Bitcoin UTXOs.
BEGIN;

CREATE TABLE IF NOT EXISTS bitcoin_mainnet_unified_reserve_policy (
  policy_key text PRIMARY KEY CHECK (policy_key = 'official-btc-mainnet'),
  native_network_id text NOT NULL REFERENCES exchange_networks(id),
  native_reserve_address_id uuid NOT NULL
    REFERENCES native_network_reserve_addresses(id),
  external_reserve_address_id uuid
    REFERENCES bitcoin_mainnet_reserve_addresses(id),
  accounting_mode text NOT NULL DEFAULT 'single_non_additive'
    CHECK (accounting_mode = 'single_non_additive'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Register the official internal reserve wallet as the identity anchor.
-- The external Bitcoin address is intentionally left unmapped until its
-- address/script and control are verified; no address is guessed or invented.
INSERT INTO bitcoin_mainnet_unified_reserve_policy
  (policy_key, native_network_id, native_reserve_address_id, accounting_mode)
SELECT 'official-btc-mainnet', 'bitcoin-mainnet', r.id, 'single_non_additive'
  FROM native_network_reserve_addresses r
 WHERE r.network_id = 'btc-native'
   AND r.address = 'btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
ON CONFLICT (policy_key) DO UPDATE
  SET native_network_id = EXCLUDED.native_network_id,
      native_reserve_address_id = EXCLUDED.native_reserve_address_id,
      external_reserve_address_id = NULL,
      accounting_mode = 'single_non_additive',
      updated_at = now();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM bitcoin_mainnet_unified_reserve_policy
    WHERE policy_key = 'official-btc-mainnet'
  ) THEN
    RAISE EXCEPTION 'official btc-native reserve wallet was not found; unified reserve policy cannot be registered';
  END IF;
END;
$$;

DO $reserve_view_create$
BEGIN
  -- The migration runner reapplies idempotent migrations on every service start.
  -- Do not replace this view: PostgreSQL can reject a replacement when a
  -- NULL numeric expression loses its typmod (42P16).
  IF to_regclass('public.bitcoin_mainnet_unified_reserve_reconciliation') IS NULL THEN
    EXECUTE $reserve_view_sql$
CREATE VIEW bitcoin_mainnet_unified_reserve_reconciliation AS
SELECT
  p.policy_key,
  p.accounting_mode,
  nr.network_id AS native_network_id,
  nr.address AS native_reserve_wallet,
  NULL::uuid AS external_reserve_address_id,
  NULL::text AS external_bitcoin_reserve_address,
  nr.verified_balance_satoshis AS internal_mirror_satoshis,
  NULL::numeric(78,0) AS external_authoritative_satoshis,
  0::bigint AS external_verified_utxo_count,
  CASE
    WHEN nr.verification_status <> 'verified'
      OR nr.verified_balance_satoshis IS NULL THEN 'internal_snapshot_unverified'
    ELSE 'internal_authoritative'
  END AS reconciliation_status,
  FALSE AS balances_may_be_added,
  'V31 btc-native official reserve is authoritative for internal BTC liquidity; external Bitcoin Core UTXOs are excluded and never added.'::text
    AS accounting_rule,
  p.native_network_id AS bitcoin_mainnet_network_id
FROM bitcoin_mainnet_unified_reserve_policy p
JOIN native_network_reserve_addresses nr ON nr.id = p.native_reserve_address_id
WHERE p.policy_key = 'official-btc-mainnet';
    $reserve_view_sql$;
  END IF;
END;
$reserve_view_create$;

COMMIT;
