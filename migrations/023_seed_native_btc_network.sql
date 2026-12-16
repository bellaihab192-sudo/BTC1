BEGIN;

-- Register the independent native BTC chain before reserve sync inserts runs.
-- Permissions stay disabled until the public chain and custody controls pass.
INSERT INTO exchange_networks
  (id,display_name,family,chain_id,native_asset_id,confirmations_required,
   deposit_enabled,withdrawal_enabled,bridge_enabled)
VALUES
  ('btc-native','Bitcoin Native Network','bitcoin','btc-mainnet-v10','btc-native',100,
   FALSE,FALSE,FALSE)
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  configured RECORD;
BEGIN
  SELECT family,chain_id,native_asset_id
    INTO configured
  FROM exchange_networks
  WHERE id='btc-native';
  IF configured.family IS DISTINCT FROM 'bitcoin'
     OR configured.chain_id IS DISTINCT FROM 'btc-mainnet-v10'
     OR configured.native_asset_id IS DISTINCT FROM 'btc-native' THEN
    RAISE EXCEPTION 'btc-native exchange network identity conflicts with the canonical native chain';
  END IF;
END;
$$;

COMMIT;
