# Exact reserve parity (V2)

The accounting model is one reserve with one balance. The V31 internal reserve ledger mirrors the external Bitcoin Core Mainnet reserve; it is not an additional pool of funds.

## Mandatory invariant

- internal_total_satoshis = external_total_satoshis
- internal_spendable_satoshis = external_spendable_satoshis

Both amounts use integer satoshis. Never add the two ledgers or present either independently as a verified canonical reserve.

Migration 027 adds a database check so a reconciliation cannot be marked verified unless total and spendable amounts match exactly. The constraint is added NOT VALID to avoid silently rejecting historical rows; PostgreSQL still enforces it for new or updated rows. Historical rows require a separate audit before constraint validation.

The reserve_ledger_link_status view returns only the latest snapshot. It exposes canonical_reserve_satoshis and canonical_spendable_reserve_satoshis only when both ledgers match exactly, reconciliation is verified, and the observation is fresh (two-minute window). Otherwise canonical fields are NULL and status is discrepant, stale, or pending.

This migration does not make balances equal, credit either ledger, transfer funds, create Bitcoin UTXOs, sign, or broadcast. A runtime worker must derive snapshots from real successful source sync runs, verify chain identity and canonical block anchors, compare satoshi amounts, and mark mismatches discrepant. Never insert synthetic rows to make the figures match.

Before production activation:
1. Correct the V31 sync adapter's legacy V10 chain/genesis constants from authoritative V31 source.
2. Verify the registered external Bitcoin Core Mainnet reserve address and its confirmed unspent outputs.
3. Implement a worker that writes reconciliation snapshots only from real source runs.
4. Audit historical reconciliation rows, then validate the equality constraint.
5. Keep spending disabled until separate UTXO reservation, signer, broadcast, reorg, idempotency, and six-confirmation settlement tests pass.
