# V31 ↔ Bitcoin Core Mainnet withdrawal custody contract (V1)

## Status

Design gate only. This document does not enable withdrawals, change network status, deploy services, sign transactions, or broadcast funds. The existing worker remains read-only / fail-closed and PR #39 remains Draft.

## Verified implementation facts

- The V31 node stores canonical chain state and UTXOs in its chain store and persists a separate pending mempool file. Pending transactions are revalidated against the canonical UTXO set and conflicting pending inputs are rejected.
- V31 transaction ownership and signatures currently use Ed25519. V31 addresses use the `btc` + SHA-256(public-key) format. These are not Bitcoin Core Mainnet address encodings or Bitcoin secp256k1 keys.
- Bitcoin Core Mainnet treasury UTXOs are separately selected and reserved by the withdrawal worker.
- PostgreSQL user-ledger reservations do not, by themselves, reserve or debit a V31 canonical UTXO. Therefore the current SQL reservation cannot be treated as proof that V31 spendable balance has been locked.
- The Android app currently has read-only V31 access and no complete authenticated withdrawal workflow.

## Required custody flow

A Bitcoin Mainnet payout must be backed by a matching debit/escrow operation in V31. The implementation must not merely display a PostgreSQL hold while leaving the same V31 funds spendable.

1. Authenticate the wallet owner with a challenge bound to the V31 address and a short-lived session. Never place the worker token, Bitcoin Core RPC credentials, or treasury signing keys in the APK.
2. Create a durable withdrawal intent with a globally unique idempotency key. Bind it to the V31 owner address, destination Bitcoin Mainnet address, amount in satoshis, approved fee ceiling, and policy approval.
3. Atomically reserve the user's V31 spendable amount (payout amount plus the approved fee) against concurrent V31 transactions. The reservation must survive restart and be reconciled after reorg.
4. Commit an explicit V31 debit/escrow transaction to the designated custody/treasury account. The transaction must be consensus-valid, visible in the canonical chain, and tied to the intent ID. A mempool-only transaction is not final backing.
5. In PostgreSQL, mirror the same intent and state transitions idempotently. Use an outbox/reconciliation process; do not assume a distributed SQL+V31 atomic transaction exists.
6. Only after the V31 debit/escrow reaches the configured finality threshold may the worker reserve the exact Bitcoin Core Mainnet treasury outpoints for the external payout.
7. Recheck destination network, amount, fee ceiling, outpoints, and Bitcoin Core chain identity immediately before signing. The signer must be isolated from the Android app and the public API.
8. Persist the signed transaction and deterministic TXID before broadcast. If the broadcast response is ambiguous, query Bitcoin Core by TXID/raw transaction before any retry; never create a second payout.
9. Track Bitcoin Mainnet confirmations, block hash, and reorgs. At six confirmations, mark the external payout final and consume the V31 escrow. On a pre-broadcast failure, release the V31 hold and UTXO reservations. After an ambiguous or successful broadcast, do not release funds until reconciliation proves the payout was not accepted and cannot later confirm.
10. Credit/update the recipient view from the external Bitcoin Mainnet transaction and confirmation watcher, not from an optimistic local UI response.

## Required state machine

`requested → approved → v31_held → v31_escrow_pending → v31_escrow_final → btc_utxos_reserved → signed → broadcast_unknown | broadcast → confirming → confirmed_6`

Terminal pre-broadcast failure paths must release both V31 and PostgreSQL reservations idempotently. A broadcast-unknown state must remain locked pending reconciliation. Reorgs must move the payout back to a non-final confirmation state and must not duplicate the debit or payout.

## V31 node API requirements

The V31 service must expose authenticated, narrowly scoped operations for:
- create/read withdrawal intent;
- reserve/release an intent with idempotency and concurrency protection;
- submit the V31 escrow transaction;
- read canonical inclusion, confirmations/finality, and reorg status by intent ID.

These operations must share the node's canonical UTXO validation and pending-input reservation rules. They must not expose arbitrary private-key signing or general-purpose wallet RPC. A database-only mutex or a read-only balance query is insufficient.

## Acceptance tests required before enabling any payout

- Two simultaneous withdrawal intents cannot reserve the same V31 spendable value or UTXO.
- A normal V31 transaction racing a withdrawal cannot spend the held funds.
- Duplicate API requests and worker restarts return the same intent and never create a second debit or payout.
- A V31 reorg before escrow finality restores/reconciles the hold safely.
- A V31 escrow confirmed once is never consumed twice.
- Bitcoin Core UTXOs are rechecked and reserved uniquely; a spent or changed outpoint fails closed.
- A crash before broadcast, during broadcast, and after broadcast response loss is recovered without duplicate payout.
- Bitcoin Mainnet TXID, block hash, confirmation count, and reorg state are persisted and reconciled.
- The six-confirmation finality rule is enforced server-side.
- Wrong-chain destinations, fee-ceiling changes, stale quotes, and Testnet RPC identity are rejected.
- Android tests prove that no custody credentials or private signing material are packaged in the APK.

## Explicit non-goals

This contract does not convert V31 Ed25519 addresses into Bitcoin addresses, does not reuse V31 private keys as Bitcoin keys, does not enable Testnet, does not treat internal and external reserve copies as additive liquidity, and does not enable signing or broadcasting.
