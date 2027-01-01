# BNB Mainnet connected-wallet observer deployment

## Architecture and safety boundary

The observer is a dedicated, read-only process. It watches BNB Smart Chain Mainnet (chain ID 56) transfers to addresses whose ownership has been proven by the account API and stored in `wallet_links`. It does not custody funds, sign transactions, broadcast transactions, or credit the internal ledger.

Do not run the observer by replacing the official website's start command. The website must continue to start with `bun run start`; that command applies database migrations and serves the site. Do not attach this process to the Bitcoin V31 node or the Bitcoin durable observer.

## Current production constraint

Railway currently refuses another service in this project because its plan has reached the resource/service limit. The website deployment is not the observer process. Keep `BNB_CONNECTED_WALLET_OBSERVER_ENABLED=false` on `btc-official-web` until the dedicated worker service is provisioned. A true flag on the website alone does not start the worker.

## Provision the dedicated service after Railway capacity is available

Create a service in the existing `Mainnet` environment:

- Repository: `bellaihab192-sudo/BTC1`
- Branch: `main`
- Root directory: repository root
- Start command: `bun run start:bnb-connected-wallet-observer`
- Do not override the official website service's build/start commands.

Configure these variables on the worker service:

| Variable | Value |
| --- | --- |
| `BNB_CONNECTED_WALLET_OBSERVER_ENABLED` | `true` |
| `BNB_MAINNET_RPC_URL` | Railway reference to `btc-official-web.BNB_MAINNET_RPC_URL` |
| `DATABASE_URL` | Railway reference to `btc-official-web.DATABASE_URL` |
| `BNB_OBSERVER_START_BLOCK` | `latest` for a new forward-only start, or a specifically reviewed numeric block for backfill |
| `BNB_DEPOSIT_CONFIRMATIONS` | `15` |
| `BNB_OBSERVER_POLL_MS` | `5000` |

Use Railway variable references rather than copying secret values. Keep RPC credentials and database credentials secret. The referenced RPC must be HTTPS and must return chain ID 56.

## Preflight and acceptance

1. Confirm migration 044 (observer tables) and migration 045 (wallet-link challenges) have completed successfully. The website's normal start command runs `db/migrate.js`.
2. Confirm the worker can read the verified BNB asset catalogue for BTC, BTCB, USDT, and WBNB, and that contract bytecode and decimals match on chain.
3. Confirm the worker obtains the database lease and the website's `/api/v1/exchange/bnb/observer-status` endpoint reports `running: true` with a recent block cursor.
4. Link a test address only by signing the EIP-191 challenge from the connected wallet on BNB Mainnet.
5. Send a small, explicitly authorized inbound test transfer to that linked address. Verify the recorded transaction hash, block hash, destination, asset, base-unit amount, confirmations, and user ownership.
6. Verify the observation appears only to that authenticated user through `/api/v1/exchange/bnb-wallet-observations`.
7. Verify reorg handling and that no ledger credit is created by the observer.

A successful deployment or a connected wallet is not proof of an observed deposit. A read-only observation is not an internal account credit. Ledger settlement requires a separately reviewed and tested idempotent accounting workflow.

## Backfill warning

`BNB_OBSERVER_START_BLOCK=latest` deliberately starts from the current head checkpoint and does not scan earlier history. To observe older deposits, choose a numeric start block only after checking the RPC provider's historical log/trace availability, expected scan cost, and database capacity.
