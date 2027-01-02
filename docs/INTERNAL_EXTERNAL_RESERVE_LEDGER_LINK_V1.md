# Internal and external reserve ledger link (superseded by exact parity V2)

The required accounting policy is ONE reserve balance. The V31 internal reserve ledger is a mirror of the external Bitcoin Core Mainnet reserve, not a second/additional pool.

Mandatory invariant for every accepted snapshot:
- internal_total_satoshis = external_total_satoshis
- internal_spendable_satoshis = external_spendable_satoshis

Never sum the two ledgers. The single canonical balance may be exposed only from a fresh, verified reconciliation where both equalities hold. A stale, missing, or discrepant snapshot must return no canonical verified balance and must block reserve-backed spending.

Migration 026 created the reconciliation and settlement tables. Migration 027 adds an equality constraint to prevent a row marked verified from carrying unequal balances, and updates the status view to expose canonical reserve fields only when exact parity and freshness hold.

The source snapshots must be real successful sync runs. The V31 adapter's legacy V10 identity constants must be corrected using the authoritative V31 source and live node before any internal snapshot is trusted. The external balance must come from verified Bitcoin Core Mainnet UTXOs, not from the V31 genesis reserve number.

This is not a claim that balances are currently equal. No synthetic credits, minting, fund movement, signing, or broadcasting are performed by these migrations. External spending remains disabled until the source identity, UTXO reservation, signer, RPC broadcast, reorg recovery, idempotency, and six-confirmation settlement paths are implemented and tested.
