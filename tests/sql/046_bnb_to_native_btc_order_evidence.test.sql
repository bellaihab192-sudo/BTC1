DO $$
BEGIN
  IF to_regclass('public.bnb_to_native_btc_orders') IS NULL
     OR to_regclass('public.bnb_to_native_btc_order_events') IS NULL THEN
    RAISE EXCEPTION 'reverse BNB-to-native-BTC order evidence tables are missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
      AND conname='bnb_to_native_btc_orders_source_chain_id_check'
  ) THEN
    RAISE EXCEPTION 'reverse conversion must be pinned to BNB Mainnet chain ID 56';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
      AND conname='bnb_to_native_btc_orders_target_network_id_check'
  ) THEN
    RAISE EXCEPTION 'reverse conversion must require an explicit registered V31 native Mainnet identifier';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname='public' AND indexname='bnb_to_native_btc_orders_observation_idx'
  ) THEN
    RAISE EXCEPTION 'reverse conversion observation queue index is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
      AND pg_get_constraintdef(oid) LIKE '%source_confirmations >= source_required_confirmations%'
  ) THEN
    RAISE EXCEPTION 'source finality guard is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.bnb_to_native_btc_orders'::regclass
      AND pg_get_constraintdef(oid) LIKE '%native_withdrawal_id IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION 'native payout cannot be linked without a native withdrawal request';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.bnb_to_native_btc_order_events'::regclass
      AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%source_tx_submitted%'
  ) THEN
    RAISE EXCEPTION 'submitted BNB transaction evidence event must be accepted by the audit ledger';
  END IF;
  IF EXISTS (
    SELECT 1 FROM bnb_to_native_btc_orders
    WHERE status IN ('approved','native_withdrawal_created','completed')
      AND approved_at IS NULL
  ) THEN
    RAISE EXCEPTION 'reverse conversion order bypassed explicit approval';
  END IF;
END;
$$;
