-- Persist uploaded EVM token logos in PostgreSQL; never rely on ephemeral app filesystem.
ALTER TABLE evm_token_registry
  ADD COLUMN IF NOT EXISTS logo_mime TEXT,
  ADD COLUMN IF NOT EXISTS logo_data BYTEA;

ALTER TABLE evm_token_registry DROP CONSTRAINT IF EXISTS evm_token_registry_logo_mime_check;
ALTER TABLE evm_token_registry
  ADD CONSTRAINT evm_token_registry_logo_mime_check
  CHECK (logo_mime IS NULL OR logo_mime IN ('image/png','image/jpeg','image/webp'));

ALTER TABLE evm_token_registry DROP CONSTRAINT IF EXISTS evm_token_registry_logo_payload_check;
ALTER TABLE evm_token_registry
  ADD CONSTRAINT evm_token_registry_logo_payload_check
  CHECK ((logo_data IS NULL AND logo_mime IS NULL) OR (logo_data IS NOT NULL AND logo_mime IS NOT NULL));
