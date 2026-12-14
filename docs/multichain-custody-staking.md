# Multi-network custody, bridge, and staking foundation

## Scope

Migration `002_multichain_custody_staking.sql` adds persistent records for:
- supported networks and per-network confirmation policy;
- user deposit addresses;
- observed and finalized deposits with unique chain transaction/output identity;
- withdrawal requests with idempotency, review, broadcast, and confirmation states;
- cross-network transfer lifecycle records;
- staking programs, positions, reward accruals, and payout journal references;
- custody audit events.

It is a database foundation, not a live custody implementation. No private keys, seed phrases, signing material, or RPC credentials belong in these tables.

## Migration order

1. Apply `db/financial_rails.sql`.
2. Apply `migrations/001_exchange_schema.sql`.
3. Apply `migrations/002_multichain_custody_staking.sql`.

The migration must be applied to the production PostgreSQL database only after a durable database and backups are configured. It has not been applied to Mainnet because the web service currently has no production `DATABASE_URL`.

## Required workers and controls before enabling assets

### Deposits
- Network-specific watchers must validate chain, asset contract/script, destination address, amount, transaction inclusion, and required confirmations.
- A deposit may be credited only once, after finality policy is satisfied, using a balanced ledger journal in the same database transaction as the status change.
- Reorg handling must reverse or quarantine credits through compensating ledger journals; never edit historical ledger postings.

### Withdrawals
- Keep withdrawals disabled by default.
- Authenticate and rate-limit requests; enforce MFA / step-up verification, address screening, velocity limits, daily limits, and an independent approval policy.
- Reserve user funds atomically before review.
- A dedicated signer must use isolated key management (HSM/MPC or equivalent), transaction policy checks, and broadcast verification. Never place signing keys in application environment variables or this database.
- Record txid only after the network adapter verifies broadcast; confirm independently from the chain watcher.
- Release reservations on rejection/cancellation using compensating ledger entries.

### Bridges
- Do not mark a bridge transfer complete on source-chain observation alone.
- Require source finality, authenticated bridge message/proof, replay protection, destination execution, and destination finality.
- Use per-asset limits, pause controls, rate limits, independent monitoring, and a manual-review path.
- A bridge adapter must define whether the source asset is locked or burned and whether destination representation is minted or released. No automatic mint/release is implemented by this migration.

### Staking
- Keep programs disabled until reward funding, validator/protocol mechanics, lockup rules, slashing exposure (if applicable), and withdrawal semantics are specified and tested.
- Accrue rewards deterministically and pay them only through balanced ledger journals.
- Do not advertise a fixed yield unless it is contractually/protocol-backed and funded.

## Enablement gates

An asset/network must remain disabled until its adapter passes integration tests against the intended production chain, including wrong-network rejection, duplicate event replay, reorg/finality handling, RPC outage, timeout/retry, idempotent broadcast, and reconciliation. Production activation also requires database backup/restore verification, monitoring, alerting, operational runbooks, and a security review.
