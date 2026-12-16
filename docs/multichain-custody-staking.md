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

## Native BTC withdrawal worker

The native-chain adapter is separate from the Bitcoin Core Mainnet PSBT adapter. It reads UTXOs from the project's own node, signs the native `core.Transaction` format through the node's reserve-wallet RPC, submits that signed JSON to `POST /tx`, and tracks it through `GET /api/v1/tx?txid=...`.

The worker only claims rows whose status is `approved`. A separate custody reviewer must approve or reject each request through the protected internal review route. Rejection releases the user's locked amount and fee through a compensating ledger journal. The worker persists the exact signed transaction and txid before broadcast; retries reuse that exact payload rather than constructing a second transaction. Confirmations update the withdrawal row only after the node reports `confirmed`.

### Required runtime secrets and controls

- `BTC_NATIVE_WITHDRAWAL_WORKER_ENABLED=true` — explicit operator enable switch; unset/false keeps the worker stopped.
- `BTC_NATIVE_NODE_RPC_URL` — private URL of the project's native BTC node.
- `BTC_NATIVE_NODE_RPC_TOKEN` — node RPC token (the existing `BTC_NODE_TOKEN` is accepted as a fallback).
- `BTC_RESERVE_WALLET_PASSWORD` — secret used to unlock the encrypted reserve wallet backup for each signing request.
- `BTC_NATIVE_WITHDRAWAL_REVIEW_TOKEN` — separate secret for the internal approve/reject endpoint.
- `BTC_NATIVE_WITHDRAWAL_FEE_BASE_UNITS` — server-side positive fee in native satoshi-like base units; clients cannot choose the fee.

Do not paste any of these values into chat, source control, or logs. Configure them only in the hosting platform's encrypted secret manager. Import the existing encrypted browser wallet backup directly to the node's authenticated `/api/v1/reserve-wallet/import` route over a private connection.

The worker independently requires the exchange network to be enabled and the latest reserve/node synchronization to report a freshly verified `mainnet_active` state. The migration seeds the network with withdrawals disabled. Keep the worker switch off and do not enable the network until the native chain is genuinely launched, the reserve backup is imported, the sync gate is passing, and the integration/security review is complete. A passing code build does not mean funds can be withdrawn.
