-- Contract test: the atomic approval selector and the reservation trigger must both enforce six confirmations.
DO $$
DECLARE
  approval_definition text;
  maturity_definition text;
BEGIN
  SELECT pg_get_functiondef('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)'::regprocedure)
    INTO approval_definition;
  IF position('confirmations >= 6' IN approval_definition) = 0
     OR position('confirmations >= 1' IN approval_definition) > 0 THEN
    RAISE EXCEPTION 'atomic Bitcoin Mainnet approval does not enforce the six-confirmation floor';
  END IF;

  SELECT pg_get_functiondef('public.enforce_bitcoin_mainnet_withdrawal_utxo_maturity()'::regprocedure)
    INTO maturity_definition;
  IF position('COALESCE(v_confirmations,0)<6' IN maturity_definition) = 0 THEN
    RAISE EXCEPTION 'Bitcoin Mainnet reservation maturity trigger is missing the six-confirmation floor';
  END IF;
END;
$$;
