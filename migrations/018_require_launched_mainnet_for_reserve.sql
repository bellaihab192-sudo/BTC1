BEGIN;
-- A candidate/pre-launch node snapshot is not live mainnet backing.
WITH latest AS (
  SELECT DISTINCT ON (network_id) network_id,status,node_network_status,finished_at
  FROM native_network_reserve_sync_runs
  ORDER BY network_id,started_at DESC
)
UPDATE native_network_reserve_addresses r
SET verification_status = CASE
  WHEN s.node_network_status='mainnet_active' AND s.status='succeeded'
   AND s.finished_at > now()-interval '2 minutes'
  THEN 'verified' ELSE 'pending_onchain_verification' END,
  updated_at=now()
FROM latest s
WHERE r.network_id=s.network_id
  AND r.network_id='btc-native'
  AND r.address_role='bridge_reserve';

WITH latest AS (
  SELECT DISTINCT ON (network_id) network_id,status,node_network_status,finished_at
  FROM native_network_reserve_sync_runs
  ORDER BY network_id,started_at DESC
)
UPDATE dex_reserve_backings b
SET status=CASE
  WHEN s.node_network_status='mainnet_active' AND s.status='succeeded'
   AND s.finished_at > now()-interval '2 minutes'
  THEN 'verified' ELSE 'pending' END,
  last_verified_at=CASE
  WHEN s.node_network_status='mainnet_active' AND s.status='succeeded'
   AND s.finished_at > now()-interval '2 minutes'
  THEN b.last_verified_at ELSE NULL END,
  updated_at=now()
FROM latest s
WHERE b.network_id=s.network_id
  AND b.dex_id='bitcoin-mainnet-dex'
  AND b.network_id='btc-native';
COMMIT;
