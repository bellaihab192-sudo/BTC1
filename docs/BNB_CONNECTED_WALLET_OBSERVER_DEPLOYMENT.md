# BNB Mainnet connected-wallet observer deployment

## Architecture and safety boundary

The connected-wallet observer is a read-only process. It watches BNB Smart Chain Mainnet (chain ID 56) transfers to addresses whose ownership has been proven by the account API and stored in `wallet_links`. It does not custody funds, sign transactions, broadcast transactions, or credit the internal ledger.

The current `main` website implementation starts this observer as a supervised child process inside `btc-official-web` when `BNB_CONNECTED_WALLET_OBSERVER_ENABLED=true`. It does not require a separate Railway service. Keep the website's normal `bun run start` command unchanged; it runs migrations and serves the site. Never attach BNB workers to the Bitcoin V31 node or its durable observer.

The reverse-deposit evidence observer introduced separately by the reverse-deposit PR is a different process with its own `BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED` gate. Do not assume enabling one observer enables the other.

## Current production state and safe configuration

Production logs currently show the connected-wallet observer starting and then exiting because the configured fallback RPC returns HTTP 401 during BNB chain-ID verification. Do not treat a process restart or a green Railway service health check as proof that the observer is scanning.

Keep `BNB_CONNECTED_WALLET_OBSERVER_ENABLED=false` until both configured RPC endpoints are confirmed accessible. Do not expose RPC credentials in logs, source control, or support messages. Railway variable values may be referenced internally; do not copy secret values between services manually.

Required website-service variables:
- `BNB_MAINNET_RPC_URL`: HTTPS BNB Mainnet JSON-RPC endpoint.
- `BNB_MAINNET_LOGS_RPC_URL`: optional HTTPS fallback endpoint; it must also accept JSON-RPC and return chain ID `0x38`.
- `DATABASE_URL`: existing production database connection.
- `BNB_CONNECTED_WALLET_OBSERVER_ENABLED`: leave false until preflight succeeds.

The worker must successfully call `eth_chainId` and receive `0x38`, then `eth_blockNumber` and receive a valid block quantity, before scanning. A 401/403 is an endpoint authorization/configuration failure, not a reason to bypass verification.

## Preflight and acceptance

1. Confirm migrations 044 (observer tables) and 045 (wallet-link challenges) completed successfully through the website's normal migration command.
2. Confirm the RPC primary and fallback are HTTPS, independently return chain ID 56, and both return a valid `eth_blockNumber`.
3. Confirm the worker obtains the database lease and `/api/v1/exchange/bnb/observer-status` reports `running: true` with a recent block cursor.
4. Confirm the verified BNB asset catalogue contains BTC, BTCB, USDT, and WBNB, and that contract bytecode, symbols, and decimals match on chain.
5. Link a wallet only by signing the EIP-191 challenge from the connected wallet on BNB Mainnet.
6. Use an explicitly authorized inbound test transfer only after the read-only scanner is healthy. Verify transaction hash, canonical block hash, destination, asset, base-unit amount, confirmations, and user ownership.
7. Verify the observation appears only to the authenticated owner through `/api/v1/exchange/bnb-wallet-observations`.
8. Verify reorg handling and confirm that no ledger credit is created by the observer.

A successful deployment, a connected wallet, or a read-only observation is not an internal account credit. Ledger settlement requires a separately reviewed and tested idempotent accounting workflow.

## Backfill warning

`BNB_OBSERVER_START_BLOCK=latest` deliberately starts from the current head checkpoint and does not scan earlier history. To observe older deposits, choose a numeric start block only after checking the RPC provider's historical log availability, expected scan cost, and database capacity.
