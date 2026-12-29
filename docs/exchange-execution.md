# Spot exchange execution service

This branch adds a transactional limit-order execution path. It is deliberately separate from the native BTC node and from cross-chain bridges.

## Routes

- `GET /api/v1/exchange/markets` — active markets only.
- `GET /api/v1/exchange/book?market=BTC-USD&depth=25` — aggregated open bid/ask levels.
- `POST /api/v1/exchange/orders` — authenticated limit order. Requires the `btc_session` account cookie and an `Idempotency-Key` header (8–128 characters). JSON body: `marketId`, `side` (`buy` or `sell`), `price`, `quantity`.
- `POST /api/v1/exchange/orders/{order-uuid}/cancel` — authenticated cancellation of the caller's remaining order.

Only limit orders are accepted. Market orders, margin, derivatives, fees, deposits, withdrawals, custody signing, AMM swaps, and cross-chain settlement are not implemented by this service.

## Execution guarantees

- PostgreSQL transaction wraps order reservation, maker-price matching, trade rows, ledger journals, and order state updates.
- A per-market advisory transaction lock serializes matching on a market.
- A per-user idempotency lock and unique idempotency key prevent duplicate order acceptance; a repeated key with different order details is rejected.
- Available balances are checked before reservation. Buy orders reserve quote asset; sell orders reserve base asset.
- Trade settlement moves signed integer base units between locked and available ledger accounts. Every posted journal balances independently for each asset, enforced by the database's deferred constraint trigger.
- Ledger postings are append-only. Cancellation releases only the unfilled reserved amount.
- Decimal values are converted to the asset's declared precision before writing to `NUMERIC(78,0)` ledger postings. Amounts that cannot be represented exactly are rejected rather than rounded.

## Required production setup

1. Provision a durable, backed-up PostgreSQL service and set `DATABASE_URL` on the official website service.
2. Apply `db/financial_rails.sql`, then `migrations/001_exchange_schema.sql`.
3. Configure assets and markets with reviewed IDs, symbols, decimal precision, tick size, quantity step, and minimum quantity. Markets remain disabled until explicitly set active.
4. Credit user available balances only from finalized, independently verified deposits or audited administrative funding journals. Never seed production balances for convenience.
5. Run database-backed integration tests, backup/restore checks, load/concurrency tests, and security review before enabling production order entry.

The GitHub Actions workflow applies both migrations on PostgreSQL 16 and runs the integration tests. CI does not create or configure a production database and does not deploy this branch to Railway.

## Bitcoin Mainnet withdrawal approval API

- `POST /api/v1/admin/bitcoin-mainnet/withdrawals/{withdrawal-uuid}/approve` is a reviewer-only endpoint.
- It requires `x-withdrawal-review-token`, plus server-side `BITCOIN_MAINNET_WITHDRAWAL_REVIEW_TOKEN` and a fixed operator UUID in `BITCOIN_MAINNET_WITHDRAWAL_REVIEWER_ID`.
- Optional JSON body: `{"reviewNote":"..."}`.
- The endpoint invokes `approve_bitcoin_mainnet_withdrawal` in PostgreSQL. Approval, user available-to-locked ledger posting, verified reserve UTXO reservation, execution row, audit event and durable queue insertion happen in one transaction.
- The endpoint does not sign or broadcast a transaction. The review token must be a high-entropy secret stored only in Railway service variables; never put it in browser code or commit it.
- Keep `exchange_networks.withdrawal_enabled` and the BTC asset withdrawal flag disabled until the Bitcoin Core Mainnet signer/worker and custody readiness checks pass.

## Bitcoin Mainnet sign-and-persist worker (no broadcast)

The official app now includes `bitcoin-mainnet-withdrawal-signer-worker.js`. It claims only approved jobs from `claim_bitcoin_mainnet_withdrawal_job`, loads the exact database-reserved outpoints, calls the private V31 node signer, validates the returned network/fee/input set, and invokes `persist_bitcoin_mainnet_signed_withdrawal` before marking the queue job `signed`.

The worker does **not** call `sendrawtransaction`, `BroadcastRaw`, or the public broadcast endpoint. A signed job is a durable pre-broadcast state and requires a separately reviewed broadcast/recovery worker before any external transaction can be sent.

Enable the worker only on the private Railway exchange service after the node wallet is configured and funded:
- `BITCOIN_MAINNET_WITHDRAWAL_SIGNER_WORKER_ENABLED=true`
- `BITCOIN_MAINNET_SIGNER_API_TOKEN` — private signer token, same value as the node service.
- `BTC_NODE_RPC_TOKEN` — same value as the node service's `RPC_AUTH_TOKEN` (the node route requires both this token and the signer token).
- `BTC_NODE_URL` — private V31 node URL, e.g. `http://btc-mainnet-node.railway.internal:8081`.
- `BITCOIN_MAINNET_WITHDRAWAL_FEE_RATE_SAT_VBYTE` — positive integer fee rate, bounded per withdrawal by the approved `fee_base_units`.
- `BITCOIN_MAINNET_WITHDRAWAL_WORKER_ID` — optional stable worker identity.
- `DATABASE_URL` — the official `btc_exchange` database.

Do not enable this worker until the Bitcoin Core RPC wallet, private networking, and custody reserve UTXOs have been independently verified. It retries transient signing/persistence errors with bounded backoff and blocks a job after eight attempts. It never writes credentials to logs. Keep customer withdrawals and all broadcasts disabled pending end-to-end review.
