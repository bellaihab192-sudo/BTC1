# Centralized Exchange — implementation status

## Current state
- `/exchange` UI is present on the feature branch.
- The UI reads only the existing market summary and pool read APIs.
- Order entry is intentionally disabled. There is no production matching engine, customer ledger, authenticated trading account system, or deposit/withdrawal accounting yet.
- The migration in `migrations/001_exchange_schema.sql` defines the initial PostgreSQL model for accounts, assets, markets, append-only double-entry ledger, orders, trades, and idempotency.

## Integration findings (reviewed against PR #1)
- PR #1 supplies `app_users`, `auth_sessions`, and the financial-rails migration at `db/financial_rails.sql`.
- PR #1 defines the canonical `ledger_journals` / `ledger_postings` model. The exchange migration now references that ledger rather than creating a second independent ledger.
- PR #1's ledger postings now reject updates/deletes and accept new postings only while the journal is pending. The PL/pgSQL dollar-quote delimiter was corrected in commit `22ea6df986f0e6015703b1871f72edff82d80c91`; the append-only guard was added in commit `959e01d1c686bbd2f932ecf1465ea89718278855`. PostgreSQL execution and integration tests are still pending.
- The PL/pgSQL dollar-quote delimiter in PR #1's migration was corrected on its branch in commit `22ea6df986f0e6015703b1871f72edff82d80c91`. PostgreSQL execution and integration tests are still pending.

## Matching-core progress
- Added `exchange-engine.js`, a pure price-time matching function for limit orders. It uses 18-decimal fixed-point `BigInt` arithmetic and executes at the resting maker price.
- Added `exchange-engine.test.js` for price priority, time priority, market isolation, malformed values, and precision preservation.
- This is an isolated deterministic calculation core only. It is not wired to public order endpoints, does not reserve balances, and does not persist orders or trades. It must be integrated inside a single serializable/locked PostgreSQL transaction with ledger postings and idempotency before any order can be accepted.
- The Bun test suite has not been executed in this environment; CI or a Bun runtime must run `bun test` before merge.

## Automated test setup
- Added `.github/workflows/exchange-tests.yml` to run `bun test exchange-engine.test.js` on relevant pushes and pull requests.
- Added the `test` script and PostgreSQL driver dependency to `package.json` (the account foundation PR uses the same driver).
- GitHub has not yet reported a workflow run for the latest commits, so the tests are not marked as passing.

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
