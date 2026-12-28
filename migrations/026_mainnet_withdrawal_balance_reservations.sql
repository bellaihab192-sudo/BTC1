-- The canonical Bitcoin Mainnet approval/ledger/UTXO reservation transaction
-- is defined by migrations/026_bitcoin_mainnet_atomic_withdrawals.sql on main.
-- Do not create a parallel balance-reservation ledger or a second approval path.
BEGIN;
DO $$
BEGIN
  IF to_regprocedure('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)') IS NULL
     OR to_regclass('public.bitcoin_mainnet_withdrawal_executions') IS NULL
     OR to_regclass('public.bitcoin_mainnet_withdrawal_utxo_reservations') IS NULL THEN
    RAISE EXCEPTION 'canonical Bitcoin Mainnet atomic withdrawal schema is required';
  END IF;
END;
$$;
COMMIT;
