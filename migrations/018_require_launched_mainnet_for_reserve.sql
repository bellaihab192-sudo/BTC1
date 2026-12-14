BEGIN;
-- A reserve snapshot from a candidate or pre-launch node is not live mainnet backing.
UPDATE native_network_reserve_addresses r
SET verification_status = CASE
  WHEN s.node_network_status = 'mainnet_active'
   AND s.status = 'succeeded'
   AND s.finished_at > now() - interval '2 minutes'
  THEN 'verified' ELSE 'pending_onchain_verification' END,
  updated_at = now()
FROM LATERAL (
  SELECT status,node_network_status,finished_at
  FROM native_network_reserve_sync_runs
  WHERE network_id=r.network_id
  ORDER BY started_at DESC LIMIT 1
) s
WHERE r.network_id='btc-native' AND r.address_role='bridge_reserve';

UPDATE dex_reserve_backings b
SET status = CASE
  WHEN s.node_network_status = 'mainnet_active'
   AND s.status = 'succeeded'
   AND s.finished_at > now() - interval '2 minutes'
  THEN 'verified' ELSE 'pending' END,
  last_verified_at = CASE
  WHEN s.node_network_status = 'mainnet_active'
   AND s.status = 'succeeded'
   AND s.finished_at > now() - interval '2 minutes'
  THEN b.last_verified_at ELSE NULL END,
  updated_at = now()
FROM LATERAL (
  SELECT status,node_network_status,finished_at
  FROM native_network_reserve_sync_runs
  WHERE network_id=b.network_id
  ORDER BY started_at DESC LIMIT 1
) s
WHERE b.dex_id='bitcoin-mainnet-dex' AND b.network_id='btc-native';

COMMIT;
