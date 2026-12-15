ALTER TABLE evm_token_registry
  ADD COLUMN IF NOT EXISTS initial_supply NUMERIC(78,0),
  ADD COLUMN IF NOT EXISTS owner_address TEXT;

ALTER TABLE evm_token_registry
  DROP CONSTRAINT IF EXISTS evm_token_registry_initial_supply_check;
ALTER TABLE evm_token_registry
  ADD CONSTRAINT evm_token_registry_initial_supply_check
  CHECK (initial_supply IS NULL OR initial_supply > 0);

ALTER TABLE evm_token_registry
  DROP CONSTRAINT IF EXISTS evm_token_registry_owner_address_check;
ALTER TABLE evm_token_registry
  ADD CONSTRAINT evm_token_registry_owner_address_check
  CHECK (owner_address IS NULL OR owner_address ~ '^0x[0-9a-fA-F]{40}$');
