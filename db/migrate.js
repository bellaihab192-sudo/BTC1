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
    // Withdrawal state guards must be applied after the base schema and before
    // the application accepts withdrawal requests.
    new URL("../migrations/019_withdrawal_execution_state_guard.sql", import.meta.url),
    new URL("../migrations/020_withdrawal_broadcast_ambiguity_guard.sql", import.meta.url),
    new URL("../migrations/021_unified_bitcoin_mainnet_withdrawal_worker.sql", import.meta.url),
    new URL("../migrations/022_unified_bitcoin_mainnet_withdrawal_worker_state.sql", import.meta.url),
    new URL("../migrations/023_unified_bitcoin_mainnet_exact_utxo_reservation.sql", import.meta.url),
    new URL("../migrations/024_unified_bitcoin_mainnet_utxo_maturity_guard.sql", import.meta.url),
    // Reorg/conflict outcomes must be persisted as manual review, not shown as success.
    new URL("../migrations/025_withdrawal_reorg_manual_review.sql", import.meta.url),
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
      to_regclass('public.bitcoin_mainnet_withdrawals') IS NOT NULL AS bitcoin_mainnet_withdrawals,
      to_regclass('public.withdrawal_state_events') IS NOT NULL AS withdrawal_state_events,
      to_regclass('public.bridge_transfers') IS NOT NULL AS bridge_transfers,
      to_regclass('public.staking_programs') IS NOT NULL AS staking_programs,
      to_regclass('public.staking_positions') IS NOT NULL AS staking_positions,
      to_regclass('public.staking_rewards') IS NOT NULL AS staking_rewards,
      to_regclass('public.amm_pools') IS NOT NULL AS amm_pools,
      to_regclass('public.amm_swaps') IS NOT NULL AS amm_swaps,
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
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='multichain_withdrawal_requests'
          AND column_name='broadcast_resolution'
      ) AS withdrawal_broadcast_resolution,
      EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema='public' AND table_name='multichain_withdrawal_requests'
          AND column_name='destination_script_pub_key'
      ) AS withdrawal_destination_script_binding,
      EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.multichain_withdrawal_requests'::regclass
          AND conname = 'multichain_withdrawal_requests_status_check'
          AND pg_get_constraintdef(oid) LIKE '%manual_review%'
      ) AS withdrawal_reorg_manual_review
  `;

  if (Object.values(check).some((present) => present !== true)) {
    throw new Error("PostgreSQL schema verification failed");
  }

  console.log("BTC Exchange PostgreSQL core, multichain, staking, and withdrawal schemas are ready:", database.name);
} finally {
  await sql.end({ timeout: 5 });
}
