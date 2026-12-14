# Centralized Exchange — implementation status

## Current state
- `/exchange` UI is present on the feature branch.
- The UI reads only the existing market summary and pool read APIs.
- Order entry is intentionally disabled. There is no production matching engine, customer ledger, authenticated trading account system, or deposit/withdrawal accounting yet.
- The migration in `migrations/001_exchange_schema.sql` defines the initial PostgreSQL model for accounts, assets, markets, append-only double-entry ledger, orders, trades, and idempotency.

## Required deployment dependency
A persistent PostgreSQL database is required before enabling order placement. The existing financial-rails PR #1 also depends on `DATABASE_URL`. Railway rejected staging a PostgreSQL template in the Mainnet environment because the project has reached its three-volume limit. Do not remove or repurpose a live chain volume to make room for the exchange database. Resolve the storage quota or provision a supported external PostgreSQL service first.

## Activation sequence
1. Integrate and validate PR #1's account/session foundation. Provision durable PostgreSQL storage and configure `DATABASE_URL` as a sealed Railway variable on `btc-official-web`.
2. Apply the migration and verify ledger balancing, uniqueness, idempotency, and append-only behavior.
3. Implement authenticated accounts, MFA, session revocation, and role-based administration.
4. Implement transactional order placement, deterministic price-time matching, cancel/replace, fees, and balance locking using database transactions.
5. Add audit logs, rate limits, withdrawal approvals, hot/cold custody separation, reconciliation, and recovery procedures.
6. Integrate verified deposit watchers and signed withdrawals per supported chain; do not treat a displayed reserve as proof of custody.
7. Run integration, concurrency, failure-recovery, and security tests before enabling any real customer funds.

## Safety invariants
- Never credit deposits before the required on-chain confirmations and replay-safe processing.
- Never allow negative available or locked balances.
- Every posted ledger transaction must balance debits and credits per asset.
- Never mutate or delete posted ledger entries; reverse with compensating entries.
- Market reference prices are not executable prices and must not be represented as such.
