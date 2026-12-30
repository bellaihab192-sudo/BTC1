# Bitcoin Mainnet — Unified Official Reserve Policy

Status: V31 internal reserve is the sole authority for internal BTC liquidity.

## Binding rule

The official V31 btc-native reserve wallet is the authoritative source for the network's internal BTC liquidity. External Bitcoin Core UTXOs are excluded from this policy and are never a prerequisite or a second balance to add.

- Use only the registered official V31 reserve wallet and its canonical native-network UTXO snapshot.
- Treat internal reserve representations as one balance; never add mirrors, snapshots, or external values.
- The reserve sync must verify V31 chain identity, active Mainnet status, canonical block height/hash, UTXO sum, and spendable UTXO sum.
- Native BTC liquidity may be allocated internally only through an auditable reservation/custody ledger. A database balance edit does not move or create coins.
- AMM pools remain disabled until both sides have independently verified backing, custody postings, and a fresh reconciliation.
- External Bitcoin Core withdrawal, external UTXO discovery, and external UTXO spendability are not part of internal exchange settlement.

## Database

Migration 041 aligns the unified reserve policy to btc-native, clears the external reserve mapping, and makes the reconciliation view report internal_authoritative only when the V31 snapshot is verified. External reserve columns remain null/zero and balances_may_be_added remains false.

## Operational acceptance

1. Verify the official V31 reserve snapshot and current canonical tip.
2. Create a separate, auditable internal allocation only after the pool's second asset is funded and custody can reconcile.
3. Activate a market or pool only when both sides are funded, verified, and atomically accounted.
4. Keep trading disabled when either asset, custody balance, or reserve freshness fails.
