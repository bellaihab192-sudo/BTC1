DO $$
BEGIN
  IF to_regclass('public.native_network_reserve_utxos') IS NULL
     OR to_regclass('public.native_network_withdrawal_utxo_reservations') IS NULL
     OR to_regclass('public.native_network_withdrawal_executions') IS NULL
     OR to_regclass('public.native_network_withdrawal_jobs') IS NULL
     OR to_regclass('public.native_network_withdrawal_broadcast_jobs') IS NULL THEN
    RAISE EXCEPTION 'V31 native withdrawal tables are missing';
  END IF;

  IF to_regprocedure('public.approve_native_network_withdrawal(uuid,uuid,text)') IS NULL
     OR to_regprocedure('public.claim_native_network_withdrawal_job(text,integer)') IS NULL
     OR to_regprocedure('public.claim_native_network_withdrawal_broadcast_job(text,integer)') IS NULL
     OR to_regprocedure('public.mark_native_network_withdrawal_broadcast(uuid,text)') IS NULL
     OR to_regprocedure('public.settle_native_network_withdrawal(uuid,integer,text,bigint)') IS NULL
     OR to_regprocedure('public.reverse_native_network_withdrawal_settlement(uuid)') IS NULL THEN
    RAISE EXCEPTION 'V31 native withdrawal lifecycle functions are missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM native_network_reserve_addresses
     WHERE network_id='btc-native'
       AND address='btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
  ) THEN
    RAISE EXCEPTION 'official V31 native reserve address is not registered';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM exchange_networks
     WHERE id='btc-native' AND withdrawal_enabled=false
  ) THEN
    RAISE EXCEPTION 'native withdrawals must remain disabled until V31 signer and deployment verification';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM exchange_assets
     WHERE id='btc-native' AND withdrawal_enabled=false
  ) THEN
    RAISE EXCEPTION 'native BTC asset withdrawals must remain disabled until V31 signer and deployment verification';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM bitcoin_mainnet_unified_reserve_policy
     WHERE policy_key='official-btc-mainnet'
       AND native_network_id='btc-native'
       AND external_reserve_address_id IS NULL
       AND accounting_mode='single_non_additive'
  ) THEN
    RAISE EXCEPTION 'native reserve must remain the sole, non-additive authority';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname='public'
       AND indexname='native_network_one_active_reservation_per_outpoint'
       AND indexdef LIKE '%reorged%'
  ) THEN
    RAISE EXCEPTION 'reorged native reserve outpoints must remain reserved';
  END IF;

  IF position('snapshot_block_height >= (s.output_height + 100)' IN
       pg_get_functiondef('public.approve_native_network_withdrawal(uuid,uuid,text)'::regprocedure))=0
     AND position('snapshot_block_height>=s.output_height+100' IN
       replace(pg_get_functiondef('public.approve_native_network_withdrawal(uuid,uuid,text)'::regprocedure),' ',''))=0 THEN
    RAISE EXCEPTION 'withdrawal approval must exclude immature V31 coinbase reserve UTXOs';
  END IF;
END;
$$;
