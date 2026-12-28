-- PostgreSQL integration test for issued quotes and atomic treasury UTXO claims.
-- Requires the complete BTC Exchange schema; rolls all fixture rows back.
BEGIN;

DO $$
DECLARE
  user_a UUID := gen_random_uuid();
  user_b UUID := gen_random_uuid();
  request_a UUID := gen_random_uuid();
  request_b UUID := gen_random_uuid();
  quote_a UUID := gen_random_uuid();
  quote_b UUID := gen_random_uuid();
  available_a UUID;
  available_b UUID;
  custody UUID;
  journal UUID;
  expiry TIMESTAMPTZ := now() + interval '60 seconds';
  outpoints JSONB := jsonb_build_array(jsonb_build_object(
    'txid', repeat('a',64), 'vout', 0, 'satoshis', '100000'
  ));
  result_id UUID;
BEGIN
  INSERT INTO app_users(id,email,password_hash)
  VALUES (user_a,user_a::text || '@utxo-ci.invalid','ci-only'),
         (user_b,user_b::text || '@utxo-ci.invalid','ci-only');

  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (user_a,'bitcoin-mainnet','user_available') RETURNING id INTO available_a;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (user_b,'bitcoin-mainnet','user_available') RETURNING id INTO available_b;
  INSERT INTO ledger_accounts(asset_id,account_type)
  VALUES ('bitcoin-mainnet','custody') RETURNING id INTO custody;

  journal := gen_random_uuid();
  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES (journal,'ci_utxo_opening_balance',user_a,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES (gen_random_uuid(),journal,custody,'bitcoin-mainnet',-200000),
         (gen_random_uuid(),journal,available_a,'bitcoin-mainnet',100000),
         (gen_random_uuid(),journal,available_b,'bitcoin-mainnet',100000);
  -- Use a separate balancing posting for each user account within the same asset.
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES (gen_random_uuid(),journal,custody,'bitcoin-mainnet',200000);
  UPDATE ledger_journals SET status='posted' WHERE id=journal;

  INSERT INTO multichain_withdrawal_requests
    (id,user_id,asset_id,network_id,destination_address,amount_base_units,
     fee_base_units,status,idempotency_key)
  VALUES
    (request_a,user_a,'bitcoin-mainnet','bitcoin-mainnet','bc1qutxo-reservation-a',70000,5000,'requested','utxo-a-'||request_a::text),
    (request_b,user_b,'bitcoin-mainnet','bitcoin-mainnet','bc1qutxo-reservation-b',70000,5000,'requested','utxo-b-'||request_b::text);

  UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=request_a;
  UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=request_b;

  INSERT INTO bitcoin_mainnet_withdrawal_quotes
    (id,withdrawal_request_id,destination_address,amount_satoshis,fee_satoshis,
     total_input_satoshis,fee_rate_sat_vbyte,estimated_vbytes,selected_outpoints,expires_at)
  VALUES
    (quote_a,request_a,'bc1qutxo-reservation-a',70000,5000,100000,2,200,outpoints,expiry),
    (quote_b,request_b,'bc1qutxo-reservation-b',70000,5000,100000,2,200,outpoints,expiry);

  result_id := reserve_bitcoin_mainnet_withdrawal_utxos(
    request_a,quote_a,'bc1qutxo-reservation-a',70000,5000,100000,2,200,expiry,outpoints
  );
  IF result_id <> quote_a THEN RAISE EXCEPTION 'reservation returned the wrong quote id'; END IF;

  -- Same request/quote is idempotent.
  result_id := reserve_bitcoin_mainnet_withdrawal_utxos(
    request_a,quote_a,'bc1qutxo-reservation-a',70000,5000,100000,2,200,expiry,outpoints
  );
  IF result_id <> quote_a THEN RAISE EXCEPTION 'idempotent reservation changed quote id'; END IF;

  -- A second request cannot claim the same active treasury outpoint.
  BEGIN
    PERFORM reserve_bitcoin_mainnet_withdrawal_utxos(
      request_b,quote_b,'bc1qutxo-reservation-b',70000,5000,100000,2,200,expiry,outpoints
    );
    RAISE EXCEPTION 'double reservation unexpectedly succeeded';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  UPDATE multichain_withdrawal_requests SET status='cancelled' WHERE id=request_a;
  IF EXISTS (
    SELECT 1 FROM bitcoin_mainnet_withdrawal_utxo_reservations
     WHERE quote_id=quote_a AND status='reserved'
  ) THEN RAISE EXCEPTION 'cancelled request did not release UTXO reservation'; END IF;
END;
$$;

ROLLBACK;
