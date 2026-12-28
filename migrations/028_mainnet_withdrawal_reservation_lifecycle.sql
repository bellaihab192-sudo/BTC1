-- The canonical approval function atomically reserves the user's ledger balance
-- and treasury UTXOs. Do not install a second approval/release trigger here.
BEGIN;
DO $$
BEGIN
  IF to_regprocedure('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'canonical Bitcoin Mainnet approval function is required';
  END IF;
END;
$$;
COMMIT;
