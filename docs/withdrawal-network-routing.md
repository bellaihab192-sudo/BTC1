# Withdrawal network routing and custody boundary

## Decision

The exchange may present one withdrawal screen, but it must dispatch to distinct network adapters. A shared UI or request facade must not make the underlying chain transactions interchangeable.

### Adapter A: project-native BTC

- Asset/network: `btc-native` / `btc-native`.
- Address format: project-native `btc<64-hex>`.
- Current reservation implementation: `withdrawal-service.js` and `multichain_withdrawal_requests`.
- Signing boundary: user-side native wallet; the browser signs locally and submits through the dedicated native-node handoff.
- Do not send this request to Bitcoin Core RPC or accept Bitcoin Mainnet `bc1`, `1`, or `3` addresses.

### Adapter B: external Bitcoin Mainnet payout

- Source ledger asset: `btc-native`.
- Destination network: `bitcoin-mainnet`.
- Destination address: Bitcoin Mainnet formats validated by `bitcoin-mainnet-address.js`.
- Current execution records: `bitcoin_mainnet_withdrawals`, exact reserve UTXO reservations, encrypted signed transaction state, and the dedicated Bitcoin Core wallet worker.
- Signing and broadcast boundary: dedicated, explicitly gated Bitcoin Core Mainnet wallet RPC. The read-only observer RPC is not a signing wallet.
- Do not send this request to the project-native node's `POST /tx` route or use a project-native `btc<64-hex>` destination.

## Required routing contract

1. Resolve and persist the destination network before reserving funds.
2. Validate the destination using only that network's address parser.
3. Dispatch to exactly one adapter based on the persisted network ID; never infer a network from ticker/symbol `BTC`.
4. Keep each adapter's transaction identity, UTXO/input locks, signer, broadcaster, confirmation source, and reconciliation state isolated.
5. The common UI may normalize status display, but it must retain the adapter ID and source record ID for every action and audit event.
6. An unknown network, unsupported adapter, address/network mismatch, or missing RPC identity must fail closed before any reservation or signing.
7. Do not mirror or copy a reservation journal between the two adapters. If a future common ledger reservation is introduced, it must be the sole debit for that request and both adapter workers must prove they do not post a second debit.

## Current PR boundaries

- PR #29 is the project-native BTC withdrawal request/reservation flow. It deliberately rejects Bitcoin Mainnet destinations and leaves signing/broadcast to the native-node handoff.
- PR #13 is the separate Bitcoin Mainnet payout worker backed by verified reserve-wallet UTXOs. It has its own withdrawal table and Bitcoin Core signer/broadcaster.
- These PRs must not be merged into one worker or have their tables mechanically joined. Integration should happen at a thin API/UI routing layer only after each adapter's lifecycle and settlement tests pass independently.

## Release gates

Keep both production withdrawal feature flags and all broadcast gates disabled until:

- native BTC signed-transaction handoff, node validation, duplicate submission, restart, propagation, and confirmation/reorg tests pass;
- Bitcoin Mainnet wallet RPC proves `chain=main`, full synchronization, wallet identity, and exact match with proof-verified reserve UTXOs;
- Bitcoin Mainnet signed-transaction persistence, idempotent broadcast, TXID tracking, confirmation, restart recovery, and reorg/manual-review tests pass;
- each adapter proves one balanced ledger debit/settlement and exactly-once behavior under retries;
- the final UI/API routing test proves native destinations cannot reach Bitcoin Core and Bitcoin Mainnet destinations cannot reach the native node.

No production migration, policy enablement, broadcast enablement, or Railway deployment is authorized by this document.
