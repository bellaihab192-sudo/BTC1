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
      to_regclass('public.exchange_trades') IS NOT NULL AS exchange_trades
  `;

  if (Object.values(check).some((present) => present !== true)) {
    throw new Error("PostgreSQL schema verification failed");
  }

  console.log("BTC Exchange PostgreSQL schema is ready:", database.name);
} finally {
  await sql.end({ timeout: 5 });
}
