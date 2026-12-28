-- Schema contract test for the single canonical Bitcoin Mainnet approval path.
-- Approval behavior and transactional rollback are tested against the base migration suite.
BEGIN;
DO $$
BEGIN
  IF to_regprocedure('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'canonical atomic withdrawal approval function is missing';
  END IF;
  IF to_regclass('public.bitcoin_mainnet_withdrawal_executions') IS NULL
     OR to_regclass('public.bitcoin_mainnet_withdrawal_utxo_reservations') IS NULL THEN
    RAISE EXCEPTION 'canonical Bitcoin Mainnet execution or UTXO reservation table is missing';
  END IF;
  IF to_regprocedure('public.settle_bitcoin_mainnet_withdrawal(uuid)') IS NULL
     OR to_regprocedure('public.release_bitcoin_mainnet_withdrawal_reservation(uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'confirmed settlement or unsigned reservation release function is missing';
  END IF;
  IF to_regclass('public.mainnet_withdrawal_reservations') IS NOT NULL THEN
    RAISE EXCEPTION 'duplicate user-balance reservation schema is installed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM exchange_networks
    WHERE id='bitcoin-mainnet' AND native_asset_id='btc-native'
      AND confirmations_required>=6 AND withdrawal_enabled=FALSE) THEN
    RAISE EXCEPTION 'Bitcoin Mainnet registry does not use canonical btc-native asset';
  END IF;
END;
$$;
ROLLBACK;
