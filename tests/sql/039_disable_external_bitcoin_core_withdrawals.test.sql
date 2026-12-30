BEGIN;
DO $external_withdrawals_disabled$
DECLARE
  v_user uuid := gen_random_uuid();
  v_withdrawal uuid := gen_random_uuid();
  v_rejected boolean := false;
BEGIN
  IF EXISTS (SELECT 1 FROM exchange_networks WHERE id='bitcoin-mainnet' AND withdrawal_enabled) THEN
    RAISE EXCEPTION 'external Bitcoin Mainnet network withdrawals must remain disabled';
  END IF;
  IF EXISTS (SELECT 1 FROM exchange_assets WHERE id='bitcoin-mainnet' AND withdrawal_enabled) THEN
    RAISE EXCEPTION 'external Bitcoin Mainnet asset withdrawals must remain disabled';
  END IF;
  INSERT INTO app_users(id,email,password_hash)
  VALUES(v_user,'external-withdrawal-disabled-'||v_user::text||'@example.invalid','ci-only');
  BEGIN
    INSERT INTO multichain_withdrawal_requests
      (id,user_id,asset_id,network_id,destination_address,amount_base_units,
       fee_base_units,status,idempotency_key)
    VALUES
      (v_withdrawal,v_user,'btc-native','bitcoin-mainnet',
       'bc1qexamplewithdrawaldestination',10000,1000,'requested',
       'ci-'||v_withdrawal::text);
  EXCEPTION WHEN SQLSTATE '55000' THEN
    v_rejected := true;
  END;
  IF NOT v_rejected THEN
    RAISE EXCEPTION 'database accepted an external Bitcoin Core withdrawal request';
  END IF;
END;
$external_withdrawals_disabled$;
ROLLBACK;
