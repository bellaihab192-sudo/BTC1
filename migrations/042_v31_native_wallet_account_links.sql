-- Migration 042: move wallet/account identity links from the retired V10 label
-- to the canonical V31 btc-native network. This does not enable deposits,
-- withdrawals, or credit any balance.
BEGIN;

-- Migration 021 created this table with a hard-coded V10 network check/default.
-- Preserve existing account-to-address ownership while reclassifying the network
-- identity to V31; no funds or ledger postings are changed.
ALTER TABLE native_btc_deposit_addresses
  ALTER COLUMN network_id DROP DEFAULT;
ALTER TABLE native_btc_deposit_addresses
  DROP CONSTRAINT IF EXISTS native_btc_deposit_addresses_network_id_check;
UPDATE native_btc_deposit_addresses
   SET network_id='btc-native'
 WHERE network_id='btc-mainnet-v10';
ALTER TABLE native_btc_deposit_addresses
  ADD CONSTRAINT native_btc_deposit_addresses_network_id_v31_check
  CHECK (network_id='btc-native');

CREATE UNIQUE INDEX IF NOT EXISTS native_btc_deposit_addresses_network_address_unique
  ON native_btc_deposit_addresses(network_id,address);
CREATE INDEX IF NOT EXISTS native_btc_deposit_addresses_user_network_idx
  ON native_btc_deposit_addresses(user_id,network_id,status);

-- Cross-chain deposit orders must reference the same canonical source network.
-- Existing order history is retained and relabelled; settlement remains disabled
-- unless its independent asset, inventory, and execution checks pass.
ALTER TABLE cross_chain_deposit_orders
  ALTER COLUMN source_network_id DROP DEFAULT;
ALTER TABLE cross_chain_deposit_orders
  DROP CONSTRAINT IF EXISTS cross_chain_deposit_orders_source_network_id_check;
UPDATE cross_chain_deposit_orders
   SET source_network_id='btc-native'
 WHERE source_network_id='btc-mainnet-v10';
ALTER TABLE cross_chain_deposit_orders
  ADD CONSTRAINT cross_chain_deposit_orders_source_network_v31_check
  CHECK (source_network_id='btc-native');

DO $v31_wallet_network$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='btc-native' AND native_asset_id='btc-native'
  ) THEN
    RAISE EXCEPTION 'canonical V31 btc-native network must exist before wallet links are enabled';
  END IF;
  IF EXISTS (
    SELECT 1 FROM native_btc_deposit_addresses
     WHERE network_id <> 'btc-native'
  ) THEN
    RAISE EXCEPTION 'legacy native wallet network rows remain after V31 migration';
  END IF;
  IF EXISTS (
    SELECT 1 FROM cross_chain_deposit_orders
     WHERE source_network_id <> 'btc-native'
  ) THEN
    RAISE EXCEPTION 'legacy cross-chain source network rows remain after V31 migration';
  END IF;
END;
$v31_wallet_network$;

COMMIT;
