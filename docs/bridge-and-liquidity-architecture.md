# BTC Network: cross-chain finance integration plan

## Scope
This repository currently contains the public Bun website. The chain node, BTC observer, and EVM observer are separate services/repositories. This plan intentionally does not mark deposits, withdrawals, swaps, or liquidity as live until the matching execution path is deployed and independently verified.

## 1. Account identity and deposits
- Accounts require password hashing, expiring/revocable sessions, rate limits, email recovery, and audit events.
- A user must receive a uniquely assigned deposit address per chain (native BTC, Bitcoin mainnet, Ethereum, BNB Smart Chain). The currently supplied shared EVM address cannot attribute transfers to individual users without a supported memo/tag.
- Observers must emit canonical observations keyed by (chain, tx hash, log/event index), persist block hashes, wait chain-specific finality, and reverse pending credits on reorg.
- Credit only through an idempotent double-entry ledger after address ownership and finality checks. Never credit from a client-submitted transaction hash.
- Keep signing keys outside the web service. Use an isolated signer/HSM or threshold custody system with withdrawal policy controls.

## 2. Native BTC -> Bitcoin mainnet
A valid withdrawal bridge needs a source-chain burn/lock transaction, a finalized proof, replay protection, a signer policy, Bitcoin fee selection, signed raw transaction, broadcast, and reconciliation. Bitcoin mainnet does not execute EVM contracts; a custodial federation/multisig or a separately audited trust-minimized protocol is required. The existing website endpoint only broadcasts a raw Bitcoin transaction that was signed elsewhere; it does not convert or release native BTC.

Required invariants:
- Burn/lock and Bitcoin payout are linked by a unique bridge nonce.
- Payout amount is net of disclosed fees and bounded by finalized source-chain escrow.
- Signers independently verify source-chain finality and reserve accounting.
- Reorgs, duplicate requests, underfunded reserve, and signer outage fail closed.

## 3. Verified external swaps
- Display a pair only when an approved route provider returns a live quote with route, chain IDs, token contract addresses, fees, expiry, and slippage bounds.
- Execute only with a wallet signature and a route-specific transaction built from verified router contracts; re-quote immediately before signing.
- Cross-chain swaps require a settlement protocol/relayer and refund path. A quote API alone is not execution.
- CEX trading requires each exchange's authenticated API integration, custody/account permissions, and market listing. It cannot be enabled globally from this website.

## 4. Real BTC liquidity and discovery
- A reserve is real only when on-chain UTXOs or pool reserves are independently queryable and reconciled to liabilities.
- Do not describe the planned 5,000,000 BTC allocation as deployed liquidity until those coins are actually funded, unencumbered, and assigned to disclosed reserve/pool addresses.
- DEX discovery requires deployed pool/router contracts on each target chain, actual paired assets, initial liquidity, verified token metadata, and indexer/listing registration.
- Publish a machine-readable market-data endpoint with chain, contract/pool, block number/hash, reserves, price methodology, timestamp, and proof links. External indexers and exchanges decide whether to ingest it.

## 5. Rollout gates
1. Provision PostgreSQL and persistent backups; apply `db/financial_rails.sql`.
2. Implement account/session API and per-user deposit address allocation; integrate BTC and EVM observers.
3. Add ledger posting, reorg reversal, reconciliation, risk limits, and audit logs.
4. Implement audited native-BTC bridge escrow/burn and isolated Bitcoin signer.
5. Deploy DEX pools and fund them from verifiable reserves; publish market data.
6. Add approved swap routes and test end-to-end on forks/testnets before enabling mainnet execution.
7. Run independent security review and incident drills before enabling withdrawals.

## Current state
The schema migration in this branch is a persistence design foundation only. It is not wired into the website or observers, and it does not enable deposits, credits, withdrawals, swaps, DEX liquidity, or CEX connectivity.
