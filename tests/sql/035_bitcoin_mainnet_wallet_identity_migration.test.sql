-- Address identity switch preserves the same user and BTC ledger amount.
BEGIN;
DO $$
DECLARE
  v_user UUID := gen_random_uuid();
  v_migration UUID := gen_random_uuid();
  v_identity UUID := gen_random_uuid();
  v_old_address TEXT := 'btc' || repeat('a',64);
  v_new_address TEXT := 'bc1q' || repeat('b',38);
  v_new_address_id UUID;
  v_available UUID;
  v_clearing UUID;
  v_journal UUID := gen_random_uuid();
  v_before NUMERIC(78,0);
  v_after NUMERIC(78,0);
BEGIN
  INSERT INTO app_users(id,email,password_hash)
  VALUES(v_user,'wallet-identity-'||v_user::text||'@example.invalid','ci-only');

  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES(v_user,'btc-native','user_available') RETURNING id INTO v_available;
  INSERT INTO ledger_accounts(owner_user_id,asset_id,account_type)
  VALUES(NULL,'btc-native','clearing')
  ON CONFLICT (asset_id,account_type) WHERE owner_user_id IS NULL DO NOTHING;
  SELECT id INTO v_clearing FROM ledger_accounts
   WHERE owner_user_id IS NULL AND asset_id='btc-native' AND account_type='clearing';

  INSERT INTO ledger_journals(id,reference_type,reference_id,status)
  VALUES(v_journal,'ci_wallet_identity_seed',v_user,'pending');
  INSERT INTO ledger_postings(id,journal_id,account_id,asset_key,amount_base_units)
  VALUES
    (gen_random_uuid(),v_journal,v_available,'btc-native',123456789),
    (gen_random_uuid(),v_journal,v_clearing,'btc-native',-123456789);
  UPDATE ledger_journals SET status='posted' WHERE id=v_journal;
  SELECT COALESCE(sum(amount_base_units),0) INTO v_before
    FROM ledger_postings WHERE account_id=v_available AND asset_key='btc-native';

  INSERT INTO wallet_links(id,user_id,chain_key,address,verified_at,verification_method)
  VALUES(gen_random_uuid(),v_user,'btc-native',v_old_address,now(),'legacy-v31-ed25519');

  INSERT INTO user_deposit_addresses(user_id,asset_id,network_id,address,status)
  VALUES(v_user,'btc-native','bitcoin-mainnet','bc1qlegacy' || repeat('c',30),'active');

  INSERT INTO bitcoin_mainnet_wallet_identities
    (id,user_id,network_id,address,address_type,script_pub_key,public_key_hex,
     proof_method,proof_digest,verified_at,status)
  VALUES
    (v_identity,v_user,'bitcoin-mainnet',v_new_address,'p2wpkh',
     '0014'||repeat('11',20), '02'||repeat('22',32),
     'bip322',decode(repeat('ab',32),'hex'),now(),'verified');

  INSERT INTO bitcoin_mainnet_wallet_address_migrations
    (id,user_id,legacy_address,new_identity_id,migration_mode,status,approved_by,approved_at)
  VALUES
    (v_migration,v_user,v_old_address,v_identity,'identity_only','approved',v_user,now());

  SELECT complete_bitcoin_mainnet_identity_switch(v_migration) INTO v_new_address_id;
  IF v_new_address_id IS NULL THEN RAISE EXCEPTION 'new active deposit identity was not returned'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM user_deposit_addresses
     WHERE id=v_new_address_id AND user_id=v_user
       AND network_id='bitcoin-mainnet' AND asset_id='btc-native'
       AND address=v_new_address AND lower(script_pub_key)='0014'||repeat('11',20) AND status='active'
  ) THEN RAISE EXCEPTION 'new Bitcoin Mainnet address was not activated'; END IF;

  IF EXISTS (
    SELECT 1 FROM user_deposit_addresses
     WHERE user_id=v_user AND network_id='bitcoin-mainnet' AND status='active'
     GROUP BY user_id,network_id HAVING count(*)<>1
  ) THEN RAISE EXCEPTION 'more than one active Bitcoin Mainnet address exists for account'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM user_deposit_addresses
     WHERE user_id=v_user AND address='bc1qlegacy' || repeat('c',30) AND status='retired'
  ) THEN RAISE EXCEPTION 'previous Bitcoin Mainnet address was not retired'; END IF;

  IF NOT EXISTS (
    SELECT 1 FROM bitcoin_mainnet_wallet_address_migrations
     WHERE id=v_migration AND status='identity_switched'
       AND identity_switched_at IS NOT NULL
  ) THEN RAISE EXCEPTION 'identity migration state was not persisted'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM wallet_links
     WHERE user_id=v_user AND chain_key='bitcoin-mainnet'
       AND address=v_new_address AND verified_at IS NOT NULL
  ) THEN RAISE EXCEPTION 'new Bitcoin Mainnet wallet link was not persisted to the existing account'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM wallet_links
     WHERE user_id=v_user AND chain_key='btc-native'
       AND address=v_old_address AND verified_at IS NOT NULL
  ) THEN RAISE EXCEPTION 'legacy V31 wallet link was not preserved'; END IF;


  -- Idempotent retry must return the same address row.
  IF complete_bitcoin_mainnet_identity_switch(v_migration) <> v_new_address_id THEN
    RAISE EXCEPTION 'identity switch retry was not idempotent';
  END IF;

  SELECT COALESCE(sum(amount_base_units),0) INTO v_after
    FROM ledger_postings WHERE account_id=v_available AND asset_key='btc-native';
  IF v_after <> v_before OR v_after <> 123456789 THEN
    RAISE EXCEPTION 'wallet identity switch changed or duplicated ledger balance: before %, after %',v_before,v_after;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM bitcoin_mainnet_wallet_identities
     WHERE id=v_identity AND user_id=v_user AND status='active'
  ) THEN RAISE EXCEPTION 'new Bitcoin wallet identity is not marked active'; END IF;
END;
$$;
ROLLBACK;
