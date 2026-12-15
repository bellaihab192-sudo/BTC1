-- A token cannot be marked verified without on-chain deployment evidence.
ALTER TABLE evm_token_registry
  DROP CONSTRAINT IF EXISTS evm_token_registry_verified_evidence_check;
ALTER TABLE evm_token_registry
  ADD CONSTRAINT evm_token_registry_verified_evidence_check
  CHECK (
    verification_status <> 'verified'
    OR (
      evm_chain_id IS NOT NULL
      AND contract_address IS NOT NULL
      AND deployment_tx_hash IS NOT NULL
      AND verification_source IS NOT NULL
      AND verified_at IS NOT NULL
    )
  );
