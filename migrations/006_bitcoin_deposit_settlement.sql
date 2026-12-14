-- Canonical block identity and proof provenance for Bitcoin Mainnet deposits.
-- Credits remain gated by both network and asset deposit flags.
BEGIN;
ALTER TABLE chain_deposits
  ADD COLUMN IF NOT EXISTS block_hash TEXT,
  ADD COLUMN IF NOT EXISTS block_height BIGINT,
  ADD COLUMN IF NOT EXISTS proof_verified BOOLEAN NOT NULL DEFAULT FALSE;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.chain_deposits'::regclass
      AND conname='chain_deposits_block_hash_hex'
  ) THEN
    ALTER TABLE chain_deposits ADD CONSTRAINT chain_deposits_block_hash_hex
      CHECK (block_hash IS NULL OR block_hash ~ '^[0-9a-f]{64}$');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.chain_deposits'::regclass
      AND conname='chain_deposits_block_height_nonnegative'
  ) THEN
    ALTER TABLE chain_deposits ADD CONSTRAINT chain_deposits_block_height_nonnegative
      CHECK (block_height IS NULL OR block_height >= 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.chain_deposits'::regclass
      AND conname='chain_deposits_credit_requires_verified_block'
  ) THEN
    ALTER TABLE chain_deposits ADD CONSTRAINT chain_deposits_credit_requires_verified_block
      CHECK (status <> 'credited' OR
        (proof_verified = TRUE AND block_hash IS NOT NULL AND block_height IS NOT NULL));
  END IF;
END;
$$;
CREATE INDEX IF NOT EXISTS chain_deposits_block_identity_idx
  ON chain_deposits(network_id, block_height, block_hash)
  WHERE block_hash IS NOT NULL;
COMMIT;
