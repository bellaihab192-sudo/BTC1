BEGIN;

-- Create disabled AMM pair definitions for every catalogued asset against
-- the official native BTC asset. These rows are catalog entries only:
-- they contain zero reserves and cannot be swapped until separately funded,
-- reconciled to custody, and explicitly activated by the operator.
INSERT INTO amm_pools (id, asset0_id, asset1_id, reserve0_base_units, reserve1_base_units, fee_bps, status)
SELECT 'native-btc-' || a.id, a.id, 'btc-native', 0, 0, 30, 'disabled'
FROM exchange_assets a
WHERE a.id <> 'btc-native'
ON CONFLICT (asset0_id, asset1_id) DO NOTHING;

COMMIT;
