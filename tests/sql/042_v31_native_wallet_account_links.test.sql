BEGIN;
DO $v31_wallet_link_schema$
DECLARE
  v_network exchange_networks%ROWTYPE;
  v_constraint_count integer;
BEGIN
  SELECT * INTO v_network FROM exchange_networks WHERE id='btc-native';
  IF NOT FOUND OR v_network.native_asset_id <> 'btc-native' THEN
    RAISE EXCEPTION 'canonical btc-native network registration is missing';
  END IF;
  IF to_regclass('public.native_btc_deposit_addresses') IS NULL THEN
    RAISE EXCEPTION 'native V31 wallet link table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname='public'
       AND tablename='native_btc_deposit_addresses'
       AND indexdef ILIKE '%UNIQUE% (network_id, address)%'
  ) THEN
    RAISE EXCEPTION 'wallet address must be unique per network to prevent account hijacking';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema='public' AND table_name='native_btc_deposit_addresses'
       AND column_name='user_id'
  ) THEN
    RAISE EXCEPTION 'wallet link must be bound to an app user';
  END IF;
END;
$v31_wallet_link_schema$;
ROLLBACK;
