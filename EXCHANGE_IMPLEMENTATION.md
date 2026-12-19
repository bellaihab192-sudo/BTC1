## Account foundation integration
- The account API, account API tests, financial-rails SQL migration, and account documentation from PR #1 have been copied into this exchange branch to resolve overlapping edits to `server.js`.
- `server.js` now routes `/api/account/*` to the account handler before the public RPC proxy.
- The CI test job installs dependencies and runs the complete Bun test suite, including account API routing tests.
- PostgreSQL 16 successfully applied both migrations in CI run `49184460972`; the Bun job in that run exposed a missing dependency-install step, which has now been added and is being revalidated.
- This does not mean a persistent production database exists; Railway Mainnet storage remains unchanged and account routes return HTTP 503 without `DATABASE_URL`.

# Centralized Exchange — implementation status

## Current state
- `/exchange` UI is present on the feature branch.
- The UI reads only the existing market summary and pool read APIs.
- Order entry is intentionally disabled. There is no production matching engine, customer ledger, authenticated trading account system, or deposit/withdrawal accounting yet.
- The migration in `migrations/001_exchange_schema.sql` defines the initial PostgreSQL model for accounts, assets, markets, append-only double-entry ledger, orders, trades, and idempotency.

## Integration findings (reviewed against PR #1)
- PR #1 supplies `app_users`, `auth_sessions`, and the financial-rails migration at `db/financial_rails.sql`.
- PR #1 defines the canonical `ledger_journals` / `ledger_postings` model. The exchange migration now references that ledger rather than creating a second independent ledger.
- PR #1's ledger postings reject updates/deletes and accept new postings only while the journal is pending. The append-only guard was added in commit `959e01d1c686bbd2f932ecf1465ea89718278855`. The final dollar-quote correction for that guard is in commit `b9bbce97b87e526ab3e025e9e32304027dcf10ac`. PostgreSQL execution and integration tests are still pending.

## Matching-core progress
- Added `exchange-engine.js`, a pure price-time matching function for limit orders. It uses 18-decimal fixed-point `BigInt` arithmetic and executes at the resting maker price.
- Added `exchange-engine.test.js` for price priority, time priority, market isolation, malformed values, and precision preservation.
- This is an isolated deterministic calculation core only. It is not wired to public order endpoints, does not reserve balances, and does not persist orders or trades. It must be integrated inside a single serializable/locked PostgreSQL transaction with ledger postings and idempotency before any order can be accepted.
- GitHub Actions run `49183874570` completed successfully on commit `1d0edd3599b727496aab6c930945fb458e76fd77`; the `bun test exchange-engine.test.js` step passed. This validates the pure matching-core unit tests only, not database integration or live trading.

- The exchange migration adds a foreign key from canonical `ledger_postings.account_id` to `ledger_accounts.id`, preventing postings against nonexistent ledger accounts. It must be applied after `db/financial_rails.sql`.

## Automated test setup
- Added `.github/workflows/exchange-tests.yml` to run `bun test exchange-engine.test.js` on relevant pushes and pull requests.
- Added the `test` script and PostgreSQL driver dependency to `package.json` (the account foundation PR uses the same driver).
- GitHub Actions run `49183874570` passed the matching-core test job. Database integration, concurrency, and PostgreSQL migration tests remain pending.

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

## Withdrawal request reservation — feature branch
- Added authenticated `POST /api/v1/exchange/withdrawals` with mandatory `Idempotency-Key`.
- The request validates the configured network/asset withdrawal flags and destination address family, checks the user's available ledger balance, then atomically reserves amount plus fee into the user's locked ledger account and records a `requested` withdrawal linked to its balanced ledger journal.
- Replays with the same idempotency key and identical request return the existing request; reuse with different parameters returns HTTP 409.
- Added authenticated cancellation for requests still in `requested` or `reviewing` state. Cancellation atomically posts a compensating journal and releases the reserved amount plus fee back to available balance.
- This is deliberately a reservation/request stage only. It does not sign, broadcast, or confirm transactions. Requests already approved or broadcast cannot be cancelled through this endpoint.
- The endpoint is not deployed or enabled on Railway. Merge and deployment remain gated on CI, database integration tests, operational review, and chain-specific adapter readiness.
