# Internal and external reserve ledger link (V1)

This change adds a durable reconciliation link between:
- the independent BTC V31 reserve snapshot in `native_network_reserve_sync_runs`;
- the external Bitcoin Core Mainnet UTXO snapshot in `bitcoin_mainnet_reserve_sync_runs`.

The ledgers remain separate. The read view returns internal and external balances as distinct columns and explicitly labels the policy `separate_ledgers_not_additive`. Never sum the two values or treat the V31 genesis reserve as an external Bitcoin UTXO.

`reserve_ledger_reconciliations` stores the two exact source sync-run IDs, chain identities, block anchors, balances, and verification state. A reconciliation must be produced only from successful, fresh source snapshots after verifying the internal chain identity/genesis and external Bitcoin Mainnet identity.

`reserve_ledger_settlements` is the idempotent join between one posted internal ledger journal and one external Bitcoin transaction. The invariant is:

`internal_debit_satoshis = external_output_satoshis + external_fee_satoshis`

The external transaction is not considered settled until it has at least six confirmations and a canonical block anchor. Unknown broadcast outcomes must remain `broadcast_unknown` and be reconciled by TXID/UTXO state before any retry or release.

## Not activated by this schema

This migration does not create a signer, reserve UTXO lock manager, worker, RPC broadcaster, or automatic ledger posting. It does not activate external withdrawals or change either reserve balance. Those runtime components must be implemented and tested separately before the UI may report a linked/verified reserve or permit spending.

## Important prerequisite

The existing V31 reserve sync adapter currently contains a legacy V10 identity constant. Do not accept or persist an internal snapshot as verified until its expected chain ID and genesis hash are updated from the authoritative V31 source and validated against the live node. The external Bitcoin Core reserve remains independently verified from Bitcoin Mainnet UTXOs.
