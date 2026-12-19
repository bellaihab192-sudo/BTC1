BEGIN;
DO $$
DECLARE
  v_user UUID := gen_random_uuid();
  v_request UUID := gen_random_uuid();
  v_journal UUID := gen_random_uuid();
  v_available UUID;
  v_locked UUID;
  v_address UUID := gen_random_uuid();
  v_worker UUID;
  v_txid5 TEXT := repeat('a',64);
  v_txid6 TEXT := repeat('c',64);
  v_rejected BOOLEAN := FALSE;
  v_before_journals INTEGER;
  v_after_journals INTEGER;
  v_before_postings INTEGER;
  v_after_postings INTEGER;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM exchange_assets WHERE id='btc-native')
     OR NOT EXISTS (SELECT 1 FROM exchange_assets WHERE id='bitcoin-mainnet') THEN
    RAISE EXCEPTION 'required BTC assets are missing from CI fixture';
  END IF;
  INSERT INTO exchange_networks(id,display_name,family,native_asset_id,withdrawal_enabled)
  VALUES ('bitcoin-mainnet','Bitcoin Mainnet','bitcoin','bitcoin-mainnet',TRUE)
  ON CONFLICT (id) DO UPDATE SET family='bitcoin',withdrawal_enabled=TRUE;

  INSERT INTO app_users(id,email,password_hash)
  VALUES (v_user,'unified-withdrawal-'||v_user::text||'@ci.invalid','ci-only');
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (v_user,'btc-native','user_available') RETURNING id INTO v_available;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES (v_user,'btc-native','user_locked') RETURNING id INTO v_locked;

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES (v_journal,'withdrawal_reserve',v_request,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),v_journal,v_available,'btc-native',-11000),
    (gen_random_uuid(),v_journal,v_locked,'btc-native',11000);
  UPDATE ledger_journals SET status='posted' WHERE id=v_journal;

  INSERT INTO multichain_withdrawal_requests(
    id,user_id,asset_id,network_id,destination_address,amount_base_units,fee_base_units,
    status,idempotency_key,ledger_journal_id,destination_script_pub_key
  ) VALUES (
    v_request,v_user,'btc-native','bitcoin-mainnet',
    'bc1qtestdestinationplaceholder000000000000000000000000000000000000000',
    10000,1000,'reviewing','unified-ci-'||v_request::text,v_journal,'51'
  );
  UPDATE multichain_withdrawal_requests SET status='approved' WHERE id=v_request;

  SELECT id INTO v_worker FROM bitcoin_mainnet_withdrawals WHERE unified_request_id=v_request;
  IF v_worker IS NULL THEN RAISE EXCEPTION 'approved unified request was not enqueued'; END IF;
  IF (SELECT ledger_reservation_journal_id FROM bitcoin_mainnet_withdrawals WHERE id=v_worker) <> v_journal THEN
    RAISE EXCEPTION 'worker did not reuse the canonical ledger reservation journal';
  END IF;
  SELECT count(*) INTO v_before_journals FROM ledger_journals;
  SELECT count(*) INTO v_before_postings FROM ledger_postings;
  IF EXISTS (SELECT 1 FROM ledger_journals WHERE reference_type='bitcoin_mainnet_withdrawal_reserve' AND reference_id=v_worker) THEN
    RAISE EXCEPTION 'worker created a duplicate ledger reservation journal';
  END IF;

  INSERT INTO bitcoin_mainnet_reserve_addresses(id,address,address_type,script_pub_key,status)
  VALUES (v_address,'ci-unified-reserve-'||v_address::text,'legacy','51','active');
  INSERT INTO bitcoin_mainnet_reserve_utxos(
    txid,output_index,reserve_address_id,amount_satoshis,script_pub_key,
    block_hash,block_height,confirmations,status,proof_verified
  ) VALUES
    (v_txid5,0,v_address,20000,'51',repeat('d',64),100,5,'confirmed_unspent',TRUE),
    (v_txid6,0,v_address,20000,'51',repeat('e',64),100,6,'confirmed_unspent',TRUE);
  INSERT INTO bitcoin_mainnet_reserve_sync_runs(status,node_chain,finished_at)
  VALUES ('succeeded','main',now());

  BEGIN
    PERFORM reserve_unified_bitcoin_mainnet_withdrawal_exact(
      v_worker,500,jsonb_build_array(jsonb_build_object('txid',v_txid5,'vout',0))
    );
  EXCEPTION WHEN check_violation THEN
    v_rejected := TRUE;
  END;
  IF NOT v_rejected THEN RAISE EXCEPTION 'five-confirmation UTXO was incorrectly accepted'; END IF;

  PERFORM reserve_unified_bitcoin_mainnet_withdrawal_exact(
    v_worker,500,jsonb_build_array(jsonb_build_object('txid',v_txid6,'vout',0))
  );
  IF (SELECT status FROM bitcoin_mainnet_withdrawals WHERE id=v_worker) <> 'reserved' THEN
    RAISE EXCEPTION 'six-confirmation UTXO was not reserved';
  END IF;
  IF (SELECT ledger_reservation_journal_id FROM bitcoin_mainnet_withdrawals WHERE id=v_worker) <> v_journal THEN
    RAISE EXCEPTION 'original ledger reservation journal changed during UTXO reservation';
  END IF;
  SELECT count(*) INTO v_after_journals FROM ledger_journals;
  SELECT count(*) INTO v_after_postings FROM ledger_postings;
  IF v_after_journals <> v_before_journals OR v_after_postings <> v_before_postings THEN
    RAISE EXCEPTION 'UTXO reservation created duplicate ledger postings or journals';
  END IF;

  -- Reorg safety: a withdrawal that was already handed to the broadcaster can
  -- be moved to manual review, never silently left looking successful.
  UPDATE multichain_withdrawal_requests
  SET status='broadcasting'
  WHERE id=v_request;
  UPDATE multichain_withdrawal_requests
  SET status='manual_review'
  WHERE id=v_request;
  IF (SELECT status FROM multichain_withdrawal_requests WHERE id=v_request) <> 'manual_review' THEN
    RAISE EXCEPTION 'reorged withdrawal did not enter manual review';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM withdrawal_state_events
    WHERE withdrawal_id=v_request
      AND from_status='broadcasting'
      AND to_status='manual_review'
  ) THEN
    RAISE EXCEPTION 'manual review transition was not recorded in withdrawal state events';
  END IF;
END;
$$;
ROLLBACK;
