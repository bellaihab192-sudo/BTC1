-- Keep the EVM execution-layer identity separate from Bitcoin's native network identity.
-- The value remains NULL until an explicitly approved Chain ID matches live eth_chainId RPC.
ALTER TABLE network_profiles
  ADD COLUMN IF NOT EXISTS evm_chain_id NUMERIC(78,0);

ALTER TABLE network_profiles
  DROP CONSTRAINT IF EXISTS network_profiles_evm_chain_id_check;

ALTER TABLE network_profiles
  ADD CONSTRAINT network_profiles_evm_chain_id_check
  CHECK (evm_chain_id IS NULL OR evm_chain_id > 0);
