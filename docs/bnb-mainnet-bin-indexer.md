# BNB Mainnet BTC Bin history indexer

## Purpose
The indexer discovers PancakeSwap Infinity Bin pools containing the owner-designated BTC BEP-20 token. It is read-only: it scans BNB Mainnet BinPoolManager Initialize logs, validates event currency topics, persists canonical block/transaction identity, and rewinds on reorgs.

## Enablement
Set `BNB_BIN_INDEXER_ENABLED=1` only on the BTC-owned Mainnet service. The worker uses `BNB_MAINNET_RPC_URL`; if it is absent it falls back to the public BNB Chain read-only RPC. It processes one 2,000-block batch every five seconds and waits for 12 confirmations. It never signs or broadcasts a transaction.

## Status and verification
- `GET /api/v1/exchange/bnb/bin-index/status` reports the checkpoint and number of indexed BTC pools.
- The start block is 47,214,308.
- `GET /api/v1/exchange/bnb/infinity-status` reads discovered pools at a pinned BNB block and samples their Bin reserves.
- Discovery is not liquidity proof. `quoteVerified` and `tradingEnabled` remain false until the exact BTC token identity, complete pool history, per-pool vault accounting, bridge backing, and live route execution checks are independently verified.

## Safety
- BNB Smart Chain Mainnet only (chain ID 56); no Testnet.
- No token approvals, minting, bridge release, or swap execution.
- The worker is disabled unless the explicit environment flag is set.
- Do not infer a pool from ticker matches or global Vault custody balances.
