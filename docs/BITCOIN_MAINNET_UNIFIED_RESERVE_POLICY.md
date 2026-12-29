# Bitcoin Mainnet — Unified Official Reserve Policy

Status: registered policy (migration 034); runtime reconciliation remains pending until the external Bitcoin reserve address is explicitly mapped and verified.

## Binding rule

The official BTC-native reserve wallet and its Bitcoin Mainnet external representation are one backing reserve, not two independent reserves. Never add their balances together and never count the same backing assets twice.

- The V31/native-network reserve balance is a mirror/accounting representation.
- The externally verified Bitcoin Mainnet UTXO set is the spendability authority for external withdrawals.
- Every external UTXO is identified by `txid:vout`; it must be proven unspent and spendable, and protected by the existing unique active-reservation constraint.
- A balance match is not assumed from a database row. It requires verified native and external snapshots for the explicitly mapped external reserve address.
- Until that address is mapped and reconciliation reports `reconciled`, external withdrawals remain blocked by existing operational gates.
- This policy does not mint, transfer, or create external BTC, does not enable withdrawals, and does not claim that a transaction has been signed or broadcast.

## Database

Migration `034_bitcoin_mainnet_unified_official_reserve.sql` registers the internal reserve wallet as the identity anchor and creates `bitcoin_mainnet_unified_reserve_reconciliation`. The external address is intentionally not guessed or populated by this migration. The view exposes separate mirror and authoritative columns and explicitly marks `balances_may_be_added = false`.

## Operational acceptance

1. Register the externally controlled Bitcoin Mainnet reserve address and script in `bitcoin_mainnet_reserve_addresses`.
2. Link its row through `external_reserve_address_id` only after address/control verification.
3. Sync Bitcoin Core UTXOs and validate each `txid:vout` with current chain evidence; require `spendable=true`, `safe=true`, and the configured confirmation threshold.
4. Sync the V31 reserve snapshot and compare satoshis against the external UTXO sum.
5. Permit withdrawal only when reconciliation is `reconciled`, sufficient unreserved external UTXOs exist, and the separate signer/approval/broadcast controls pass.

No Testnet data or legacy V29/candidate state is part of this policy.
