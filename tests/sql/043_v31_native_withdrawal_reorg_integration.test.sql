-- Transactional PostgreSQL integration test for V31 settlement/reorg/re-inclusion.
-- Runs only against the disposable PostgreSQL service in GitHub Actions.
-- Every fixture is rolled back; no signer, RPC, broadcast, or production DB is used.
BEGIN;

DO $$
DECLARE
  v_user uuid := gen_random_uuid();
  v_withdrawal uuid := gen_random_uuid();
  v_reviewer uuid := gen_random_uuid();
  v_locked uuid;
  v_system_clearing uuid;
  v_reserve_id uuid;
  v_sign_job_id uuid := gen_random_uuid();
  v_broadcast_job_id uuid := gen_random_uuid();
  v_claimed record;
  v_funding_journal uuid := gen_random_uuid();
  v_settlement_1 uuid;
  v_settlement_1_repeat uuid;
  v_reversal_1 uuid;
  v_settlement_2 uuid;
  v_txid text := repeat('a',64);
  v_block_1 text := repeat('b',64);
  v_block_2 text := repeat('c',64);
  v_balance numeric(78,0);
  v_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM exchange_assets WHERE id='btc-native')
     OR NOT EXISTS (SELECT 1 FROM exchange_networks WHERE id='btc-native' AND confirmations_required=100) THEN
    RAISE EXCEPTION 'V31 native BTC asset/network fixture is missing';
  END IF;

  INSERT INTO app_users(id,email,password_hash)
  VALUES(v_user,'v31-reorg-itest-'||v_user::text||'@example.invalid','integration-test-only');

  -- The trusted-asset account trigger provisions user_locked on app_users INSERT.
  SELECT id INTO v_locked FROM ledger_accounts
   WHERE owner_user_id=v_user AND asset_id='btc-native' AND account_type='user_locked';
  IF v_locked IS NULL THEN
    INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
    VALUES(v_user,'btc-native','user_locked') RETURNING id INTO v_locked;
  END IF;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES(NULL,'btc-native','clearing')
  ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING;
  SELECT id INTO v_system_clearing FROM ledger_accounts
   WHERE owner_user_id IS NULL AND asset_id='btc-native' AND account_type='clearing';

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(v_funding_journal,'v31_reorg_itest_funding',v_withdrawal,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),v_funding_journal,v_locked,'btc-native',10000),
    (gen_random_uuid(),v_funding_journal,v_system_clearing,'btc-native',-10000);
  UPDATE ledger_journals SET status='posted' WHERE id=v_funding_journal;

  SELECT id INTO v_reserve_id FROM native_network_reserve_addresses
   WHERE network_id='btc-native'
     AND address='btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d'
   LIMIT 1;
  IF v_reserve_id IS NULL THEN RAISE EXCEPTION 'canonical V31 reserve address fixture is missing'; END IF;

  INSERT INTO multichain_withdrawal_requests
    (id,user_id,asset_id,network_id,destination_address,amount_base_units,fee_base_units,
     status,idempotency_key,txid)
  VALUES
    (v_withdrawal,v_user,'btc-native','btc-native','btc'||repeat('d',64),
     9000,1000,'broadcast','v31-reorg-itest-'||v_withdrawal::text,v_txid);

  INSERT INTO native_network_withdrawal_executions
    (withdrawal_id,signed_transaction,expected_txid,observed_txid,status,confirmations)
  VALUES
    (v_withdrawal,'{"test_fixture":true}'::jsonb,v_txid,v_txid,'broadcast',0);

  -- Prove that expired worker leases are reclaimed and attempts are incremented.
  INSERT INTO native_network_withdrawal_jobs
    (id,withdrawal_id,status,attempts,lease_owner,lease_expires_at)
  VALUES(v_sign_job_id,v_withdrawal,'leased',1,'dead-signing-worker',now()-interval '1 second');
  SELECT * INTO v_claimed
    FROM claim_native_network_withdrawal_job('recovered-signing-worker',30);
  IF v_claimed.job_id<>v_sign_job_id OR v_claimed.withdrawal_id<>v_withdrawal OR v_claimed.attempts<>2 THEN
    RAISE EXCEPTION 'expired V31 signing lease was not reclaimed with incremented attempt count';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM native_network_withdrawal_jobs
                  WHERE id=v_sign_job_id AND status='leased'
                    AND lease_owner='recovered-signing-worker'
                    AND lease_expires_at>now()) THEN
    RAISE EXCEPTION 'recovered V31 signing lease was not durably reassigned';
  END IF;

  INSERT INTO native_network_withdrawal_broadcast_jobs
    (id,withdrawal_id,status,attempts,lease_owner,lease_expires_at)
  VALUES(v_broadcast_job_id,v_withdrawal,'leased',2,'dead-broadcast-worker',now()-interval '1 second');
  SELECT * INTO v_claimed
    FROM claim_native_network_withdrawal_broadcast_job('recovered-broadcast-worker',30);
  IF v_claimed.job_id<>v_broadcast_job_id OR v_claimed.withdrawal_id<>v_withdrawal OR v_claimed.attempts<>3 THEN
    RAISE EXCEPTION 'expired V31 broadcast lease was not reclaimed with incremented attempt count';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM native_network_withdrawal_broadcast_jobs
                  WHERE id=v_broadcast_job_id AND status='leased'
                    AND lease_owner='recovered-broadcast-worker'
                    AND lease_expires_at>now()) THEN
    RAISE EXCEPTION 'recovered V31 broadcast lease was not durably reassigned';
  END IF;

  INSERT INTO native_network_withdrawal_utxo_reservations
    (withdrawal_id,reserve_address_id,network_id,reserve_address,txid,output_index,
     amount_satoshis,coinbase,output_height,snapshot_block_height,snapshot_block_hash,status)
  VALUES
    (v_withdrawal,v_reserve_id,'btc-native',
     'btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d',
     repeat('e',64),0,10000,false,100,200,repeat('f',64),'broadcast');

  -- First confirmation and duplicate confirmation must share one journal.
  v_settlement_1 := public.settle_native_network_withdrawal(v_withdrawal,100,v_block_1,200);
  v_settlement_1_repeat := public.settle_native_network_withdrawal(v_withdrawal,100,v_block_1,200);
  IF v_settlement_1 IS NULL OR v_settlement_1<>v_settlement_1_repeat THEN
    RAISE EXCEPTION 'duplicate confirmation created a second settlement journal';
  END IF;
  SELECT count(*) INTO v_count FROM ledger_journals
   WHERE reference_id=v_withdrawal AND reference_type LIKE 'native_network_withdrawal_settlement:%';
  IF v_count<>1 THEN RAISE EXCEPTION 'expected exactly one first-cycle settlement journal, got %',v_count; END IF;

  -- Simulate canonical-chain reorg; reverse the posted settlement exactly once.
  UPDATE native_network_withdrawal_executions
     SET status='reorged',confirmations=0,block_hash=NULL,block_height=NULL
   WHERE withdrawal_id=v_withdrawal;
  UPDATE multichain_withdrawal_requests SET status='reorged',confirmed_at=NULL
   WHERE id=v_withdrawal;
  IF public.reverse_native_network_withdrawal_settlement(v_withdrawal) IS NOT TRUE THEN
    RAISE EXCEPTION 'first settlement reversal was not applied';
  END IF;
  IF public.reverse_native_network_withdrawal_settlement(v_withdrawal) IS NOT TRUE THEN
    RAISE EXCEPTION 'duplicate reversal was not idempotent';
  END IF;

  SELECT reversal_journal_id INTO v_reversal_1
    FROM native_network_withdrawal_executions WHERE withdrawal_id=v_withdrawal;
  IF v_reversal_1 IS NULL THEN RAISE EXCEPTION 'reversal journal pointer was not persisted'; END IF;
  IF (SELECT status FROM ledger_journals WHERE id=v_settlement_1)<>'reversed' THEN
    RAISE EXCEPTION 'original settlement journal was not marked reversed';
  END IF;
  SELECT COALESCE(sum(amount_base_units),0) INTO v_balance
    FROM ledger_postings WHERE account_id=v_locked AND asset_key='btc-native';
  IF v_balance<>10000 THEN RAISE EXCEPTION 'locked ledger balance was not restored after reorg: %',v_balance; END IF;

  -- The same signed transaction re-enters the mempool. Restore all lifecycle rows,
  -- then confirm it again in a later canonical block.
  PERFORM public.mark_native_network_withdrawal_broadcast(v_withdrawal,v_txid);
  v_settlement_2 := public.settle_native_network_withdrawal(v_withdrawal,100,v_block_2,210);
  IF v_settlement_2 IS NULL OR v_settlement_2=v_settlement_1 THEN
    RAISE EXCEPTION 're-inclusion did not create a distinct settlement cycle';
  END IF;
  IF public.settle_native_network_withdrawal(v_withdrawal,100,v_block_2,210)<>v_settlement_2 THEN
    RAISE EXCEPTION 'repeated re-confirmation did not return the second settlement journal';
  END IF;

  SELECT count(*) INTO v_count FROM ledger_journals
   WHERE reference_id=v_withdrawal AND reference_type LIKE 'native_network_withdrawal_settlement:%'
     AND status='posted';
  IF v_count<>1 THEN RAISE EXCEPTION 'expected one active posted settlement after re-inclusion, got %',v_count; END IF;

  SELECT COALESCE(sum(amount_base_units),0) INTO v_balance
    FROM ledger_postings WHERE account_id=v_locked AND asset_key='btc-native';
  IF v_balance<>0 THEN RAISE EXCEPTION 'locked balance was not consumed exactly once after re-inclusion: %',v_balance; END IF;

  IF NOT EXISTS (SELECT 1 FROM native_network_withdrawal_utxo_reservations
                  WHERE withdrawal_id=v_withdrawal AND status='spent') THEN
    RAISE EXCEPTION 'reserved V31 outpoint was not marked spent after re-inclusion';
  END IF;

  SET CONSTRAINTS ALL IMMEDIATE;
END;
$$;

ROLLBACK;
