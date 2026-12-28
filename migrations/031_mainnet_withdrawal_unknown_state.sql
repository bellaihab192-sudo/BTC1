-- Allow an explicit unknown state when a TXID is absent from both the mempool and indexed chain data.
-- Unknown is not proof of broadcast, confirmation, or conflict.
BEGIN;
ALTER TABLE mainnet_withdrawal_chain_transactions
  DROP CONSTRAINT IF EXISTS mainnet_withdrawal_chain_transactions_state_check;
ALTER TABLE mainnet_withdrawal_chain_transactions
  ADD CONSTRAINT mainnet_withdrawal_chain_transactions_state_check
  CHECK (state IN ('broadcast','confirming','confirmed','reorged','conflicted','unknown'));
COMMIT;
