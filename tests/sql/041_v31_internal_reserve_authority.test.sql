BEGIN;
DO $internal_reserve_authority$
DECLARE
  v_policy record;
  v_reconciliation record;
BEGIN
  SELECT * INTO v_policy FROM bitcoin_mainnet_unified_reserve_policy WHERE policy_key='official-btc-mainnet';
  IF NOT FOUND THEN RAISE EXCEPTION 'official unified reserve policy is missing'; END IF;
  IF v_policy.native_network_id <> 'btc-native' THEN
    RAISE EXCEPTION 'official reserve policy must point to V31 btc-native, got %',v_policy.native_network_id;
  END IF;
  IF v_policy.external_reserve_address_id IS NOT NULL THEN
    RAISE EXCEPTION 'external Bitcoin Core reserve must not be linked to internal liquidity';
  END IF;
  IF v_policy.accounting_mode <> 'single_non_additive' THEN
    RAISE EXCEPTION 'reserve accounting must remain single_non_additive';
  END IF;
  SELECT * INTO v_reconciliation FROM bitcoin_mainnet_unified_reserve_reconciliation WHERE policy_key='official-btc-mainnet';
  IF NOT FOUND THEN RAISE EXCEPTION 'unified reserve reconciliation view returned no official reserve'; END IF;
  IF v_reconciliation.external_reserve_address_id IS NOT NULL
     OR v_reconciliation.external_bitcoin_reserve_address IS NOT NULL
     OR v_reconciliation.external_authoritative_satoshis IS NOT NULL
     OR v_reconciliation.external_verified_utxo_count <> 0 THEN
    RAISE EXCEPTION 'external Bitcoin Core UTXOs must be excluded, not treated as authority';
  END IF;
  IF v_reconciliation.balances_may_be_added IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'internal and external reserve balances must never be added';
  END IF;
  IF v_reconciliation.accounting_rule NOT ILIKE '%V31 btc-native official reserve is authoritative%' THEN
    RAISE EXCEPTION 'reserve authority rule is not the required V31 internal rule';
  END IF;
  IF v_reconciliation.reconciliation_status NOT IN ('internal_authoritative','internal_snapshot_unverified') THEN
    RAISE EXCEPTION 'unexpected internal reserve reconciliation status: %',v_reconciliation.reconciliation_status;
  END IF;
END;
$internal_reserve_authority$;
ROLLBACK;
