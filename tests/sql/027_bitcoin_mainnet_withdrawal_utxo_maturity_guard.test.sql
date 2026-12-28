-- Verifies the database rejects five-confirmation reserve inputs and accepts six.
-- All fixture rows are rolled back.
BEGIN;

DO $$
DECLARE
  v_user uuid := gen_random_uuid();
  v_withdrawal uuid := gen_random_uuid();
  v_address uuid := gen_random_uuid();
  v_txid_5 text := repeat('a', 64);
  v_txid_6 text := repeat('c', 64);
  v_rejected boolean := false;
  v_count integer;
BEGIN
  INSERT INTO app_users(id, email, password_hash, status)
  VALUES (v_user, v_user::text || '@six-confirmation-ci.invalid', 'test-only', 'active');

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
     'six-confirmation-' || v_withdrawal::text);

  BEGIN
    INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
      (withdrawal_id, txid, output_index, amount_satoshis, status)
    VALUES (v_withdrawal, v_txid_5, 0, 200000, 'reserved');
  EXCEPTION WHEN check_violation THEN
    v_rejected := true;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'five-confirmation UTXO was incorrectly accepted';
  END IF;

  INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
    (withdrawal_id, txid, output_index, amount_satoshis, status)
  VALUES (v_withdrawal, v_txid_6, 0, 200000, 'reserved');

  SELECT count(*) INTO v_count
    FROM bitcoin_mainnet_withdrawal_utxo_reservations
   WHERE withdrawal_id = v_withdrawal
     AND txid = v_txid_6
     AND status = 'reserved';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'six-confirmation UTXO was not successfully reserved';
  END IF;
END;
$$;

ROLLBACK;
