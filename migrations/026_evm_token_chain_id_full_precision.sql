-- Preserve the full positive uint256 EVM Chain ID range in token registry records.
ALTER TABLE evm_token_registry
  ALTER COLUMN evm_chain_id TYPE NUMERIC(78,0)
  USING evm_chain_id::numeric;
