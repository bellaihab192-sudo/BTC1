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

-- Migration 034 creates the reconciliation view once. Keep this migration
-- focused on policy alignment; replacing the view on every boot can trigger
-- PostgreSQL 42P16 because CREATE OR REPLACE cannot change a view column typmod.


COMMIT;
