-- Contract + integration test: the approval selector must skip a five-confirmation UTXO
-- and atomically reserve the six-confirmation UTXO while locking the user's BTC ledger.
BEGIN;

DO $$
DECLARE
  v_user uuid := gen_random_uuid();
  v_withdrawal uuid := gen_random_uuid();
  v_address uuid := gen_random_uuid();
  v_available uuid;
  v_locked uuid;
  v_clearing uuid;
  v_funding_journal uuid := gen_random_uuid();
  v_txid_5 text := repeat('a', 64);
  v_txid_6 text := repeat('c', 64);
  v_reserved_count integer;
  v_five_count integer;
  v_six_count integer;
  v_available_balance numeric(78,0);
  v_locked_balance numeric(78,0);
  approval_definition text;
  maturity_definition text;
  normalized_maturity_definition text;
BEGIN
  SELECT pg_get_functiondef('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)'::regprocedure)
    INTO approval_definition;
  IF position('confirmations >= 6' IN approval_definition) = 0
     OR position('confirmations >= 1' IN approval_definition) > 0 THEN
    RAISE EXCEPTION 'atomic Bitcoin Mainnet approval does not enforce the six-confirmation floor';
  END IF;

  SELECT pg_get_functiondef('public.enforce_bitcoin_mainnet_withdrawal_utxo_maturity()'::regprocedure)
    INTO maturity_definition;
  normalized_maturity_definition := regexp_replace(maturity_definition, '[[:space:]]', '', 'g');
  IF position('COALESCE(v_confirmations,0)<6' IN normalized_maturity_definition) = 0 THEN
    RAISE EXCEPTION 'Bitcoin Mainnet reservation maturity trigger is missing the six-confirmation floor';
  END IF;

  INSERT INTO app_users(id, email, password_hash, status)
  VALUES (v_user, v_user::text || '@six-confirmation-approval-ci.invalid', 'test-only', 'active');

  INSERT INTO ledger_accounts(owner_user_id, asset_id, account_type)
  VALUES (v_user, 'btc-native', 'user_available')
  RETURNING id INTO v_available;
  INSERT INTO ledger_accounts(owner_user_id, asset_id, account_type)
  VALUES (v_user, 'btc-native', 'user_locked')
  RETURNING id INTO v_locked;
  INSERT INTO ledger_accounts(owner_user_id, asset_id, account_type)
  VALUES (NULL, 'btc-native', 'clearing')
  RETURNING id INTO v_clearing;

  INSERT INTO ledger_journals(id, reference_type, reference_id, status)
  VALUES (v_funding_journal, 'six_confirmation_ci_funding', v_user, 'pending');
  INSERT INTO ledger_postings(id, journal_id, account_id, asset_key, amount_base_units)
  VALUES
    (gen_random_uuid(), v_funding_journal, v_available, 'btc-native', 1100),
    (gen_random_uuid(), v_funding_journal, v_clearing, 'btc-native', -1100);
  UPDATE ledger_journals SET status='posted' WHERE id=v_funding_journal;

  INSERT INTO bitcoin_mainnet_reserve_addresses
    (id, address, address_type, script_pub_key, status)
  VALUES (
    v_address,
    'bc1q' || replace(v_address::text, '-', ''),
    'segwit',
    '00140000000000000000000000000000000000000000',
    'active'
  );

  INSERT INTO bitcoin_mainnet_reserve_utxos
    (txid, output_index, reserve_address_id, amount_satoshis, script_pub_key,
     block_hash, block_height, confirmations, status, proof_verified)
  VALUES
    (v_txid_5, 0, v_address, 200000, '00140000000000000000000000000000000000000000',
     repeat('d', 64), 900000, 5, 'confirmed_unspent', true),
    (v_txid_6, 0, v_address, 200000, '00140000000000000000000000000000000000000000',
     repeat('e', 64), 900000, 6, 'confirmed_unspent', true);

  INSERT INTO multichain_withdrawal_requests
    (id, user_id, asset_id, network_id, destination_address,
     amount_base_units, fee_base_units, status, idempotency_key)
  VALUES
    (v_withdrawal, v_user, 'btc-native', 'bitcoin-mainnet',
     '1BoatSLRHtKNngkdXEeobR76b53LETtpyT', 1000, 100, 'requested',
     'six-confirmation-approval-' || v_withdrawal::text);

  PERFORM approve_bitcoin_mainnet_withdrawal(v_withdrawal, v_user, 'six-confirmation CI');

  SELECT count(*) INTO v_reserved_count
    FROM bitcoin_mainnet_withdrawal_utxo_reservations
   WHERE withdrawal_id=v_withdrawal AND status='reserved';
  SELECT count(*) INTO v_five_count
    FROM bitcoin_mainnet_withdrawal_utxo_reservations
   WHERE withdrawal_id=v_withdrawal AND txid=v_txid_5;
  SELECT count(*) INTO v_six_count
    FROM bitcoin_mainnet_withdrawal_utxo_reservations
   WHERE withdrawal_id=v_withdrawal AND txid=v_txid_6 AND status='reserved';

  IF v_reserved_count <> 1 OR v_five_count <> 0 OR v_six_count <> 1 THEN
    RAISE EXCEPTION 'approval did not select only the six-confirmation UTXO (reserved %, five-conf %, six-conf %)',
      v_reserved_count, v_five_count, v_six_count;
  END IF;

  SELECT COALESCE(sum(amount_base_units),0) INTO v_available_balance
    FROM ledger_postings WHERE account_id=v_available AND asset_key='btc-native';
  SELECT COALESCE(sum(amount_base_units),0) INTO v_locked_balance
    FROM ledger_postings WHERE account_id=v_locked AND asset_key='btc-native';

  IF v_available_balance <> 0 OR v_locked_balance <> 1100 THEN
    RAISE EXCEPTION 'approval ledger hold was not atomic (available %, locked %)',
      v_available_balance, v_locked_balance;
  END IF;

  SET CONSTRAINTS ALL IMMEDIATE;
END;
$$;

ROLLBACK;
