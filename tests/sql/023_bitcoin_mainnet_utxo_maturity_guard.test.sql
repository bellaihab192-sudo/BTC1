-- Isolated behavior test for migration 023. The transaction is rolled back
-- so CI leaves no fixture rows behind.
BEGIN;

DO $$
DECLARE
  v_user UUID := gen_random_uuid();
  v_withdrawal UUID := gen_random_uuid();
  v_address UUID := gen_random_uuid();
  v_txid_5 TEXT := repeat('a',64);
  v_txid_6 TEXT := repeat('c',64);
  v_rejected BOOLEAN := FALSE;
  v_count INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM exchange_assets WHERE id='btc-native')
     OR NOT EXISTS (SELECT 1 FROM exchange_assets WHERE id='bitcoin-mainnet') THEN
    RAISE EXCEPTION 'required BTC assets are missing from CI fixture';
  END IF;

  INSERT INTO app_users(id,email,password_hash)
  VALUES (v_user, 'maturity-' || v_user::text || '@ci.invalid', 'ci-only');

  INSERT INTO bitcoin_mainnet_reserve_addresses
    (id,address,address_type,script_pub_key,status)
  VALUES (v_address, 'ci-maturity-' || v_address::text, 'legacy', '51', 'active');

  INSERT INTO bitcoin_mainnet_reserve_utxos
    (txid,output_index,reserve_address_id,amount_satoshis,script_pub_key,
     block_hash,block_height,confirmations,status,proof_verified)
  VALUES
    (v_txid_5,0,v_address,200000,'51',repeat('d',64),100,5,'confirmed_unspent',TRUE),
    (v_txid_6,0,v_address,200000,'51',repeat('e',64),100,6,'confirmed_unspent',TRUE);

  INSERT INTO bitcoin_mainnet_withdrawals
    (id,user_id,destination_address,destination_script_pub_key,amount_satoshis,
     idempotency_key,request_hash,status)
  VALUES
    (v_withdrawal,v_user,'ci-destination','51',100000,
     'maturity-' || v_withdrawal::text,repeat('b',64),'requested');

  BEGIN
    INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
      (withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status)
    VALUES (v_withdrawal,v_txid_5,0,200000,'reserved');
  EXCEPTION WHEN check_violation THEN
    v_rejected := TRUE;
  END;

  IF NOT v_rejected THEN
    RAISE EXCEPTION 'five-confirmation UTXO was incorrectly accepted';
  END IF;

  INSERT INTO bitcoin_mainnet_withdrawal_utxo_reservations
    (withdrawal_id,utxo_txid,utxo_output_index,amount_satoshis,status)
  VALUES (v_withdrawal,v_txid_6,0,200000,'reserved');

  SELECT count(*) INTO v_count
  FROM bitcoin_mainnet_withdrawal_utxo_reservations
  WHERE withdrawal_id=v_withdrawal AND utxo_txid=v_txid_6 AND status='reserved';

  IF v_count <> 1 THEN
    RAISE EXCEPTION 'six-confirmation UTXO was not successfully reserved';
  END IF;
END;
$$;

ROLLBACK;
