import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is required; refusing to start without persistent PostgreSQL");
}

const sql = postgres(DATABASE_URL, {
  max: 1,
  idle_timeout: 5,
  connect_timeout: 15,
});

try {
  const [database] = await sql`SELECT current_database() AS name`;
  if (database.name !== "btc_exchange") {
    throw new Error(`Refusing schema migration against unexpected database: ${database.name}`);
  }

  const migrations = [
    new URL("./financial_rails.sql", import.meta.url),
    new URL("../migrations/001_exchange_schema.sql", import.meta.url),
    new URL("../migrations/002_multichain_custody_staking.sql", import.meta.url),
    new URL("../migrations/003_bitcoin_observer_sync.sql", import.meta.url),
    new URL("../migrations/004_bitcoin_deposit_scripts.sql", import.meta.url),
    new URL("../migrations/005_bitcoin_mainnet_deposit_derivation.sql", import.meta.url),
    new URL("../migrations/006_bitcoin_deposit_settlement.sql", import.meta.url),
    new URL("../migrations/007_exchange_market_catalog.sql", import.meta.url),
    new URL("../migrations/025_native_btc_asset_branding.sql", import.meta.url),
    new URL("../migrations/007a_bitcoin_mainnet_network_registry.sql", import.meta.url),
    new URL("../migrations/008_shared_bitcoin_platform_deposit_address.sql", import.meta.url),
    new URL("../migrations/009_platform_chain_deposit_tracking.sql", import.meta.url),
    new URL("../migrations/010_bitcoin_mainnet_mining_payout_addresses.sql", import.meta.url),
    new URL("../migrations/011_network_mining_to_bitcoin_payouts.sql", import.meta.url),
    new URL("../migrations/012_link_btc_payouts_to_mining_rewards.sql", import.meta.url),
    new URL("../migrations/013_network_mining_conversion_policy.sql", import.meta.url),
    new URL("../migrations/014_bitcoin_mainnet_reserve_utxos.sql", import.meta.url),
    new URL("../migrations/014a_native_network_reserve_addresses.sql", import.meta.url),
    new URL("../migrations/015_native_network_reserve_sync.sql", import.meta.url),
    new URL("../migrations/016_dex_native_reserve_backing.sql", import.meta.url),
    new URL("../migrations/017_amm_pools_and_swaps.sql", import.meta.url),
    new URL("../migrations/018_require_launched_mainnet_for_reserve.sql", import.meta.url),
    new URL("../migrations/019_bnb_bin_pool_historical_index.sql", import.meta.url),
    new URL("../migrations/020_native_btc_amm_pair_catalog.sql", import.meta.url),
    new URL("../migrations/021_native_btc_to_bnb_deposit_settlement.sql", import.meta.url),
    new URL("../migrations/022_native_btc_deposit_address_proofs.sql", import.meta.url),
    new URL("../migrations/023_bnb_official_btc_token_precision.sql", import.meta.url),
    new URL("../migrations/024_wallet_based_account_login.sql", import.meta.url),
    new URL("../migrations/026_bitcoin_mainnet_atomic_withdrawals.sql", import.meta.url),
    new URL("../migrations/027_bitcoin_mainnet_withdrawal_utxo_maturity_guard.sql", import.meta.url),
    new URL("../migrations/028_bitcoin_mainnet_native_asset_address_normalization.sql", import.meta.url),
    new URL("../migrations/029_bitcoin_mainnet_withdrawal_ledger_settlement.sql", import.meta.url),
    new URL("../migrations/030_bitcoin_mainnet_withdrawal_job_queue.sql", import.meta.url),
    new URL("../migrations/031_bitcoin_mainnet_atomic_approval_enqueue.sql", import.meta.url),
    new URL("../migrations/032_bitcoin_mainnet_withdrawal_signed_queue_state.sql", import.meta.url),
    new URL("../migrations/033_bitcoin_mainnet_withdrawal_broadcast_queue.sql", import.meta.url),
    new URL("../migrations/034_bitcoin_mainnet_unified_official_reserve.sql", import.meta.url),
    new URL("../migrations/035_bank_cards_account_linking.sql", import.meta.url),
    new URL("../migrations/036_native_network_reserve_utxo_snapshot.sql", import.meta.url),
    new URL("../migrations/037_trusted_native_btc_asset_registry.sql", import.meta.url),
    new URL("../migrations/038_trusted_asset_user_ledger_accounts.sql", import.meta.url),
    new URL("../migrations/039_disable_external_bitcoin_core_withdrawals.sql", import.meta.url),
    new URL("../migrations/040_bnb_wallet_balance_snapshots.sql", import.meta.url),
    new URL("../migrations/041_v31_internal_reserve_authority.sql", import.meta.url),
    new URL("../migrations/042_v31_native_network_withdrawals.sql", import.meta.url),
    new URL("../migrations/043_v31_native_withdrawal_broadcast_reorg.sql", import.meta.url),
    new URL("../migrations/044_bnb_connected_wallet_observer.sql", import.meta.url),
    new URL("../migrations/045_bnb_wallet_link_challenges.sql", import.meta.url),
    new URL("../migrations/046_bnb_to_native_btc_order_evidence.sql", import.meta.url),
    new URL("../migrations/047_bnb_to_native_btc_order_guard.sql", import.meta.url),
    new URL("../migrations/048_bnb_reverse_order_tx_hash_submission.sql", import.meta.url),
    new URL("../migrations/049_bnb_reverse_order_tx_submission_audit.sql", import.meta.url),
    new URL("../migrations/050_bnb_reverse_order_observed_amount.sql", import.meta.url),
  ];

  for (const migrationUrl of migrations) {
    const contents = await Bun.file(migrationUrl).text();
    await sql.unsafe(contents);
  }

  const [check] = await sql`
    SELECT
      to_regclass('public.app_users') IS NOT NULL AS app_users,
      to_regclass('public.ledger_journals') IS NOT NULL AS ledger_journals,
      to_regclass('public.exchange_assets') IS NOT NULL AS exchange_assets,
      to_regclass('public.exchange_orders') IS NOT NULL AS exchange_orders,
      to_regclass('public.exchange_trades') IS NOT NULL AS exchange_trades,
      to_regclass('public.platform_deposit_addresses') IS NOT NULL AS platform_deposit_addresses,
      to_regclass('public.platform_chain_deposits') IS NOT NULL AS platform_chain_deposits,
      to_regclass('public.exchange_networks') IS NOT NULL AS exchange_networks,
      to_regclass('public.multichain_withdrawal_requests') IS NOT NULL AS multichain_withdrawals,
      to_regclass('public.bitcoin_mainnet_withdrawal_utxo_reservations') IS NOT NULL AS bitcoin_withdrawal_utxo_reservations,
      to_regclass('public.bitcoin_mainnet_withdrawal_executions') IS NOT NULL AS bitcoin_withdrawal_executions,
      to_regclass('public.bitcoin_mainnet_withdrawal_jobs') IS NOT NULL AS bitcoin_mainnet_withdrawal_jobs,
      to_regclass('public.bitcoin_mainnet_withdrawal_broadcast_jobs') IS NOT NULL AS bitcoin_mainnet_withdrawal_broadcast_jobs,
      to_regclass('public.bitcoin_mainnet_unified_reserve_policy') IS NOT NULL AS bitcoin_mainnet_unified_reserve_policy,
      to_regclass('public.bitcoin_mainnet_unified_reserve_reconciliation') IS NOT NULL AS bitcoin_mainnet_unified_reserve_reconciliation,
      to_regclass('public.bank_card_programs') IS NOT NULL AS bank_card_programs,
      to_regclass('public.bank_card_issuance_requests') IS NOT NULL AS bank_card_issuance_requests,
      to_regclass('public.bank_cards') IS NOT NULL AS bank_cards,
      to_regclass('public.bank_card_transactions') IS NOT NULL AS bank_card_transactions,
      to_regclass('public.bank_card_provider_events') IS NOT NULL AS bank_card_provider_events,
      to_regclass('public.native_network_reserve_utxos') IS NOT NULL AS native_network_reserve_utxos,
      to_regclass('public.native_network_withdrawal_utxo_reservations') IS NOT NULL AS native_network_withdrawal_utxo_reservations,
      to_regclass('public.native_network_withdrawal_executions') IS NOT NULL AS native_network_withdrawal_executions,
      to_regclass('public.native_network_withdrawal_jobs') IS NOT NULL AS native_network_withdrawal_jobs,
      to_regclass('public.native_network_withdrawal_broadcast_jobs') IS NOT NULL AS native_network_withdrawal_broadcast_jobs,
      to_regprocedure('public.approve_native_network_withdrawal(uuid,uuid,text)') IS NOT NULL AS native_native_withdrawal_approval,
      to_regprocedure('public.claim_native_network_withdrawal_job(text,integer)') IS NOT NULL AS native_native_withdrawal_signer_claim,
      to_regprocedure('public.claim_native_network_withdrawal_broadcast_job(text,integer)') IS NOT NULL AS native_native_withdrawal_broadcast_claim,
      to_regprocedure('public.mark_native_network_withdrawal_broadcast(uuid,text)') IS NOT NULL AS native_native_withdrawal_broadcast_mark,
      to_regprocedure('public.settle_native_network_withdrawal(uuid,integer,text,bigint)') IS NOT NULL AS native_native_withdrawal_settlement,
      to_regprocedure('public.reverse_native_network_withdrawal_settlement(uuid)') IS NOT NULL AS native_native_withdrawal_reorg_reversal,
      to_regclass('public.trusted_assets') IS NOT NULL AS trusted_assets,
      to_regprocedure('public.ensure_trusted_asset_accounts_for_user()') IS NOT NULL AS ensure_trusted_asset_accounts_for_user,
      to_regprocedure('public.ensure_user_accounts_for_trusted_asset()') IS NOT NULL AS ensure_user_accounts_for_trusted_asset,
      to_regprocedure('public.claim_bitcoin_mainnet_withdrawal_broadcast_job(text,integer)') IS NOT NULL AS bitcoin_mainnet_broadcast_job_claim,
      to_regprocedure('public.enqueue_bitcoin_mainnet_withdrawal_broadcast_job()') IS NOT NULL AS bitcoin_mainnet_broadcast_enqueue,
      to_regprocedure('public.approve_bitcoin_mainnet_withdrawal(uuid,uuid,text)') IS NOT NULL AS bitcoin_mainnet_withdrawal_approval,
      to_regprocedure('public.claim_bitcoin_mainnet_withdrawal_job(text,integer)') IS NOT NULL AS bitcoin_mainnet_withdrawal_job_claim,
      EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid='public.bitcoin_mainnet_withdrawal_jobs'::regclass
          AND conname='bitcoin_mainnet_withdrawal_jobs_status_check'
          AND pg_get_constraintdef(oid) LIKE '%signed%'
      ) AS bitcoin_mainnet_withdrawal_signed_queue_state,
      to_regprocedure('public.enforce_bitcoin_mainnet_withdrawal_utxo_maturity()') IS NOT NULL AS bitcoin_withdrawal_utxo_maturity_guard,
      to_regclass('public.bridge_transfers') IS NOT NULL AS bridge_transfers,
      to_regclass('public.staking_programs') IS NOT NULL AS staking_programs,
      to_regclass('public.staking_positions') IS NOT NULL AS staking_positions,
      to_regclass('public.staking_rewards') IS NOT NULL AS staking_rewards,
      to_regclass('public.amm_pools') IS NOT NULL AS amm_pools,
      to_regclass('public.amm_swaps') IS NOT NULL AS amm_swaps,
      to_regclass('public.native_btc_deposit_addresses') IS NOT NULL AS native_btc_deposit_addresses,
      to_regclass('public.native_btc_deposit_address_challenges') IS NOT NULL AS native_btc_deposit_address_challenges,
      to_regclass('public.wallet_auth_challenges') IS NOT NULL AS wallet_auth_challenges,
      to_regclass('public.bnb_mainnet_assets') IS NOT NULL AS bnb_mainnet_assets,
      to_regclass('public.bnb_wallet_balance_snapshots') IS NOT NULL AS bnb_wallet_balance_snapshots,
      to_regclass('public.bnb_wallet_observer_state') IS NOT NULL AS bnb_wallet_observer_state,
      to_regclass('public.bnb_wallet_observations') IS NOT NULL AS bnb_wallet_observations,
      to_regclass('public.bnb_wallet_link_challenges') IS NOT NULL AS bnb_wallet_link_challenges,
      to_regclass('public.cross_chain_deposit_orders') IS NOT NULL AS cross_chain_deposit_orders,
      to_regclass('public.cross_chain_settlement_jobs') IS NOT NULL AS cross_chain_settlement_jobs,
      to_regclass('public.cross_chain_deposit_events') IS NOT NULL AS cross_chain_deposit_events,
      to_regclass('public.bitcoin_mainnet_observations') IS NOT NULL AS bitcoin_mainnet_observations,
      to_regclass('public.bitcoin_mainnet_mining_payout_addresses') IS NOT NULL AS bitcoin_mainnet_mining_payout_addresses,
      to_regclass('public.network_mining_rewards') IS NOT NULL AS network_mining_rewards,
      to_regclass('public.bitcoin_mainnet_mining_payout_requests') IS NOT NULL AS bitcoin_mainnet_mining_payout_requests,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='bitcoin_mainnet_mining_payout_requests' AND column_name='source_reward_id') AS payout_reward_link,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='user_deposit_addresses'
          AND column_name='script_pub_key'
      ) AS deposit_script_binding,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='user_deposit_addresses'
          AND column_name='derivation_index'
      ) AS deposit_derivation_index,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='chain_deposits'
          AND column_name='block_hash'
      ) AS deposit_block_identity,
      EXISTS (
        SELECT 1 FROM exchange_assets
        WHERE id='btc-native' AND symbol='BTC' AND decimals=8
          AND is_native=TRUE
          AND logo_url='https://cryptologos.cc/logos/bitcoin-btc-logo.png'
      ) AS official_native_btc_branding,
      to_regclass('public.bnb_to_native_btc_orders') IS NOT NULL AS bnb_reverse_orders,
      to_regclass('public.bnb_to_native_btc_order_events') IS NOT NULL AS bnb_reverse_order_events,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='bnb_to_native_btc_orders'
          AND column_name='source_observed_amount_base_units'
      ) AS bnb_reverse_observed_amount,
      to_regprocedure('public.enforce_bnb_to_native_btc_order_guard()') IS NOT NULL AS bnb_reverse_order_guard,
      EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid='public.bnb_to_native_btc_orders'::regclass
          AND tgname='bnb_to_native_btc_order_guard' AND NOT tgisinternal
      ) AS bnb_reverse_order_guard_trigger,
      EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname='public' AND indexname='bnb_to_native_btc_pending_tx_hash_uidx'
      ) AS bnb_reverse_pending_tx_unique_index,
      EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid='public.bnb_to_native_btc_order_events'::regclass
          AND conname='bnb_to_native_btc_order_events_event_type_check'
          AND pg_get_constraintdef(oid) ILIKE '%source_tx_submitted%'
      ) AS bnb_reverse_submission_audit_event
  `;

  if (Object.values(check).some((present) => present !== true)) {
    throw new Error("PostgreSQL schema verification failed");
  }

  console.log("BTC Exchange PostgreSQL core, multichain, and staking schemas are ready:", database.name);
} finally {
  await sql.end({ timeout: 5 });
}
