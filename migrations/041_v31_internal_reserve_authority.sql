-- Migration 041: the official V31 native reserve is the sole authority for
-- internal BTC liquidity. External Bitcoin Core UTXOs are not a funding source.
BEGIN;

-- Ensure the canonical V31 native network ID exists in the exchange registry.
-- It remains disabled for external deposits/withdrawals.
INSERT INTO exchange_networks
  (id, display_name, family, chain_id, native_asset_id, confirmations_required,
   deposit_enabled, withdrawal_enabled, bridge_enabled)
VALUES
  ('btc-native', 'Bitcoin Mainnet (V31 Native)', 'bitcoin', NULL, 'btc-native', 100,
   FALSE, FALSE, FALSE)
ON CONFLICT (id) DO NOTHING;

UPDATE bitcoin_mainnet_unified_reserve_policy
   SET native_network_id = 'btc-native',
       external_reserve_address_id = NULL,
       accounting_mode = 'single_non_additive',
       updated_at = now()
 WHERE policy_key = 'official-btc-mainnet'
   AND EXISTS (
     SELECT 1 FROM native_network_reserve_addresses nr
      WHERE nr.id = bitcoin_mainnet_unified_reserve_policy.native_reserve_address_id
        AND nr.network_id = 'btc-native'
        AND nr.address = 'btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
   );

DO $internal_reserve_policy$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM bitcoin_mainnet_unified_reserve_policy p
      JOIN native_network_reserve_addresses nr ON nr.id = p.native_reserve_address_id
     WHERE p.policy_key = 'official-btc-mainnet'
       AND p.native_network_id = 'btc-native'
       AND p.external_reserve_address_id IS NULL
       AND p.accounting_mode = 'single_non_additive'
       AND nr.network_id = 'btc-native'
       AND nr.address = 'btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
  ) THEN
    RAISE EXCEPTION 'official V31 native reserve policy could not be aligned; refusing external UTXO fallback';
  END IF;
END;
$internal_reserve_policy$;

CREATE OR REPLACE VIEW bitcoin_mainnet_unified_reserve_reconciliation AS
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

COMMIT;
