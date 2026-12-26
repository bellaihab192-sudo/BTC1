# Exchange service — Bitcoin Mainnet / BNB Smart Chain Mainnet

This repository contains a separately deployable Exchange application using the existing authenticated Exchange API in `server.js`.

## Railway service configuration

- Repository: `bellaihab192-sudo/BTC1`
- Branch: `integration/mainnet-exchange-pancakeswap-bridge` (integration PR; do not deploy from this branch until review/CI passes)
- Config file: `railway.exchange.json`
- Dockerfile: `Dockerfile.exchange`
- Runtime: Bun; port `8081`
- Health check: `/ready`
- Required sealed variables: `DATABASE_URL`, `BTC_NODE_URL`, and `BTC_NODE_TOKEN` if the node requires authentication. Configure the internal BTC Mainnet service URL only; do not point at any Testnet endpoint.
- BNB RPC: `BNB_MAINNET_RPC_URL` defaults to the public BNB Smart Chain Mainnet endpoint and must return chain ID 56.

## Service isolation

Set `EXCHANGE_SERVICE_MODE=1` (baked into the Exchange image). The BTC service remains the owner of Bitcoin observation and native-reserve synchronization workers; the Exchange instance does not start duplicate copies. Both services use the same existing Neon PostgreSQL database through `DATABASE_URL`.

## Integrated read-only routes

- `GET /api/v1/exchange/bnb/token-status`
- `GET /api/v1/exchange/bnb/pancakeswap-v2-liquidity`
- `GET /api/v1/exchange/bnb/pancakeswap-v2-link-status`
- `GET /api/v1/exchange/aggregator/quote?amountInBaseUnits=<positive integer>`
- Existing internal AMM pool and quote routes under `/api/v1/exchange/amm/*`

The PancakeSwap and Gross Chain paths are read-only quote/reconciliation integrations. A symbol match or quote is not proof of reserve backing or bridge settlement. The BNB escrow source is a contract scaffold only until deployed, verified, configured with a secure validator quorum, and independently audited.

## Financial safety

Deposits, withdrawals, AMM swaps, cross-venue settlement and external trading remain disabled until the official BNB token contract, canonical token mapping, live pool balances, native reserve attestations, custody reconciliation, bridge solvency and settlement are independently verified. Do not seed fabricated pools, reserves, APR, prices or ledger entries.

## Deployment blocker

Railway currently rejects provisioning another service in the production project because its Free-plan resource limit is exhausted. This configuration prepares the independent service but does not bypass that limit. Preserve the existing BTC service and its persistent volume.
