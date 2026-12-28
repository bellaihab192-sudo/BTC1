-- PostgreSQL integration regression for atomic Mainnet withdrawal reservations.
-- Runs after migrations and rolls back all fixture data.
BEGIN;

DO $$
DECLARE
  test_user UUID := gen_random_uuid();
  other_user UUID := gen_random_uuid();
  request_id UUID := gen_random_uuid();
  insufficient_request_id UUID := gen_random_uuid();
  available_id UUID;
  custody_id UUID;
  reserve_id UUID;
  reserve_again_id UUID;
  balance NUMERIC(78,0);
  journal_id UUID := gen_random_uuid();
BEGIN
  INSERT INTO app_users(id,email,password_hash)
  VALUES (test_user, test_user::text || '@reservation-ci.invalid', 'ci-only'),
         (other_user, other_user::text || '@reservation-ci.invalid', 'ci-only');

  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (test_user,'bitcoin-mainnet','user_available')
  RETURNING id INTO available_id;
  INSERT INTO ledger_accounts(asset_id,account_type)
  VALUES ('bitcoin-mainnet','custody')
  RETURNING id INTO custody_id;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES (journal_id,'ci_opening_balance',test_user,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES (gen_random_uuid(),journal_id,custody_id,'bitcoin-mainnet',-100000),
         (gen_random_uuid(),journal_id,available_id,'bitcoin-mainnet',100000);
  UPDATE ledger_journals SET status='posted' WHERE id=journal_id;

  INSERT INTO multichain_withdrawal_requests
    (id,user_id,asset_id,network_id,destination_address,amount_base_units,
     fee_base_units,status,idempotency_key)
  VALUES
    (request_id,test_user,'bitcoin-mainnet','bitcoin-mainnet',
     'bc1qreservationtest',70000,5000,'requested','ci-reserve-' || request_id::text),
    (insufficient_request_id,other_user,'bitcoin-mainnet','bitcoin-mainnet',
     'bc1qreservationtest2',70000,5000,'requested','ci-reserve-' || insufficient_request_id::text);

  -- Approval itself must atomically create the balance reservation.
  UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=request_id;
  reserve_id := reserve_mainnet_withdrawal_balance(request_id);
  reserve_again_id := reserve_mainnet_withdrawal_balance(request_id);
  IF reserve_id <> reserve_again_id THEN
    RAISE EXCEPTION 'idempotent reservation returned a different identifier';
  END IF;

  SELECT COALESCE(SUM(amount_base_units),0) INTO balance
    FROM ledger_postings WHERE account_id=available_id AND asset_key='bitcoin-mainnet';
  IF balance <> 25000 THEN
    RAISE EXCEPTION 'expected 25000 available after reservation, got %', balance;
  END IF;

  -- Direct INSERT into a payout state must be rejected before a reservation exists.
  BEGIN
    INSERT INTO multichain_withdrawal_requests
      (id,user_id,asset_id,network_id,destination_address,amount_base_units,
       fee_base_units,status,idempotency_key)
    VALUES
      (gen_random_uuid(),test_user,'bitcoin-mainnet','bitcoin-mainnet',
       'bc1qdirectinsert',1000,10,'broadcasting',
       'ci-direct-' || gen_random_uuid()::text);
    RAISE EXCEPTION 'direct broadcasting INSERT unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- A reserved Mainnet request cannot change its amount or destination.
  BEGIN
    UPDATE multichain_withdrawal_requests
       SET amount_base_units=amount_base_units + 1
     WHERE id=request_id;
    RAISE EXCEPTION 'reserved withdrawal amount mutation unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    UPDATE multichain_withdrawal_requests
       SET destination_address='bc1qchangedestination'
     WHERE id=request_id;
    RAISE EXCEPTION 'reserved withdrawal destination mutation unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- A reserved Mainnet request cannot be relabelled onto another network.
  BEGIN
    UPDATE multichain_withdrawal_requests
       SET network_id='ethereum'
     WHERE id=request_id;
    RAISE EXCEPTION 'Mainnet network mutation unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  UPDATE multichain_withdrawal_requests SET status='cancelled' WHERE id=request_id;
  PERFORM release_mainnet_withdrawal_balance(request_id,'ci cancellation');
  PERFORM release_mainnet_withdrawal_balance(request_id,'repeat cancellation');

  SELECT COALESCE(SUM(amount_base_units),0) INTO balance
    FROM ledger_postings WHERE account_id=available_id AND asset_key='bitcoin-mainnet';
  IF balance <> 100000 THEN
    RAISE EXCEPTION 'expected released balance 100000, got %', balance;
  END IF;

  BEGIN
    -- Insufficient funds must prevent approval and roll back the status change.
    UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=insufficient_request_id;
    PERFORM reserve_mainnet_withdrawal_balance(insufficient_request_id);
    RAISE EXCEPTION 'insufficient balance reservation unexpectedly succeeded';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  IF (SELECT status FROM multichain_withdrawal_requests WHERE id=insufficient_request_id) <> 'requested' THEN
    RAISE EXCEPTION 'failed approval did not roll back the request status';
  END IF;

  IF EXISTS (SELECT 1 FROM mainnet_withdrawal_reservations
              WHERE withdrawal_request_id=insufficient_request_id) THEN
    RAISE EXCEPTION 'failed reservation left a durable reservation row';
  END IF;
END;
$$;

ROLLBACK;
