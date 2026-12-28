# BTC V31 Mainnet Withdrawal Worker

This service is isolated from the BTC node and public website. It is restricted in code to the `bitcoin-mainnet` network and `btc-native` asset identifiers. It does not accept Testnet jobs.

## Current implementation boundary

- Reads approved Mainnet withdrawal requests from `multichain_withdrawal_requests`.
- Does not claim, mutate, approve, sign, broadcast, or settle a withdrawal.
- Does not load private keys or custody secrets.
- Does not expose destination addresses from its status endpoint.
- Signing and broadcast are hard-disabled in this release. Setting either `WITHDRAWAL_SIGNING_ENABLED=true` or `WITHDRAWAL_BROADCAST_ENABLED=true` causes startup to fail because no audited custody signer/broadcaster adapter is installed.
- The queue observer can be enabled with `WITHDRAWAL_WORKER_ENABLED=true`; otherwise the service starts in safe-idle mode.

## Required environment

- `DATABASE_URL`: existing persistent exchange PostgreSQL connection.
- `PORT`: defaults to 8082.
- `WITHDRAWAL_WORKER_STATUS_TOKEN`: required to access `/ready` and `/queue`.
- `WITHDRAWAL_WORKER_ENABLED`: optional; defaults to false.
- `WITHDRAWAL_POLL_MS`: optional; defaults to 15000 and is bounded to 5000–60000 ms.

Do not copy a database credential into source control. Configure secrets only through an explicitly approved Railway change.

## Endpoints

- `GET /health`: public liveness only; does not reveal queue data.
- `GET /ready`: authenticated schema and queue inspection.
- `GET /queue`: authenticated approved Mainnet queue summary.

## Before real withdrawals can be enabled

A separately reviewed custody adapter is still required. It must validate destinations and amounts, use the canonical atomic approval function to reserve ledger funds and verified treasury UTXOs, enforce idempotency and approval policy, sign with isolated custody infrastructure, broadcast only to Bitcoin Mainnet, persist TXIDs, and reconcile confirmations/reorgs. Add independent tests for replay, concurrency, fee bounds, key isolation, and broadcast network identity. No real-money broadcast is enabled by this PR.
