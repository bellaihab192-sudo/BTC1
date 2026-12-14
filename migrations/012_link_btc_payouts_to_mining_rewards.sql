BEGIN;
ALTER TABLE bitcoin_mainnet_mining_payout_requests
  ADD COLUMN IF NOT EXISTS source_reward_id BIGINT
  REFERENCES network_mining_rewards(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX IF NOT EXISTS bitcoin_mainnet_payout_one_request_per_reward
  ON bitcoin_mainnet_mining_payout_requests(source_reward_id)
  WHERE source_reward_id IS NOT NULL;
COMMIT;
