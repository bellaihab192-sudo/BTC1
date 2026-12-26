# Bitcoin Mainnet multisignature custody adapter contract

Status: multisignature custody selected by the project owner; implementation and wallet
provisioning are not yet complete. This document does not create keys or addresses,
enable withdrawals, or authorize a Mainnet transaction.

## Safety boundary

The withdrawal worker remains a read-only queue observer. The following must remain
false until a separately reviewed adapter is implemented, tested, and deployed:

- `WITHDRAWAL_SIGNING_ENABLED`
- `WITHDRAWAL_BROADCAST_ENABLED`
- the Bitcoin Mainnet registry's `withdrawal_enabled` flag
- any bridge or payout enablement flag

The adapter must fail closed if configuration, chain identity, policy, approval,
reservation, signer health, or quorum cannot be established. It must never accept
Testnet, Signet, Regtest, or an unknown network as a fallback.

## Multisignature wallet model

Use a Bitcoin-native descriptor-based multisignature wallet. The initial candidate is
native SegWit P2WSH with a sorted multisig descriptor, because it supports standard PSBT
workflows and broad Bitcoin Core interoperability. Do not silently select a threshold
or generate a production descriptor until the owner confirms the signer count and
threshold.

Recommended policy for review: 2-of-3 independent signing keys. The three keys should
be held in separate security domains by separately controlled signers; no single
operator, server, database, or worker may possess enough key material to spend.
A different threshold requires an explicit policy decision before provisioning.

Key generation and backup must occur on signer-controlled/offline devices. Export only
the public extended keys and descriptor material needed for watch-only address
derivation. Private keys, seed phrases, wallet passphrases, and signing-device backups
must never enter Railway variables, application configuration, the website, the worker,
the database, logs, or this repository. The watch-only service may derive addresses and
monitor UTXOs but cannot sign.

Before funding, independently verify the descriptor checksum, network, derivation
path, script type, receive/change branches, signer fingerprints, and a test receive
address on Bitcoin Mainnet. Record the approved descriptor and signer policy in an
access-controlled audit record; never publish private key material.

## Required adapter interface

Implement the following behind a narrow service boundary:

1. `validateRequest(requestId)`
   - Load the immutable approved request and its held ledger reservation.
   - Verify owner, destination, asset, amount, fee, idempotency key, approval record,
     withdrawal limits, destination policy, and absence of duplicate execution.
2. `buildUnsignedPsbt(requestId)`
   - Select confirmed, unspent UTXOs belonging to the approved multisig descriptor.
   - Apply confirmation, fee-rate, and maximum absolute-fee limits.
   - Construct the exact recipient amount and explicitly identified change output.
   - Persist the unsigned PSBT hash and all reviewed transaction terms.
3. `collectSignatures(psbtHash, policyApproval)`
   - Deliver the unsigned PSBT to the separately controlled signer devices.
   - Require the configured threshold of independent signatures and signer identities.
   - Each signer must display and verify recipient, amount, change, fee, and Mainnet
     network before signing. The worker must not be able to simulate signer approval.
   - Collect signed PSBTs and verifiable signer/audit metadata only; never collect keys.
4. `finalizeAndVerifyPsbt(psbts, expectedTerms)`
   - Combine/finalize signatures only when the required threshold is met.
   - Verify every input belongs to the approved wallet and all signatures are valid.
   - Re-check recipient, amount, change, fee, locktime, sequence, and Mainnet network.
   - Reject any mutation from the persisted unsigned transaction terms.
5. `broadcastMainnet(rawTransaction, idempotencyKey)`
   - Broadcast only after all checks and a separate explicit execution authorization.
   - Verify Bitcoin Mainnet chain identity immediately before broadcast.
   - Make retries idempotent; never broadcast a different transaction under the same key.
6. `reconcile(txid)`
   - Persist TXID and raw transaction hash; monitor mempool and confirmations.
   - Handle replacement, conflicts, dropped transactions, and chain reorganizations.
   - Consume the reservation only under the defined settlement policy; release it only
     after a terminal, verified failure/cancellation path.

## Mandatory controls and evidence

- Independent signer devices and separate custody domains; no hot key on application servers.
- Threshold enforcement at the wallet/script level, not merely an application checkbox.
- Two-person approval for policy changes and high-value payouts.
- Destination allowlist/cooldown and address/network validation.
- Per-request and aggregate daily limits; fee-rate and absolute-fee ceilings.
- Durable idempotency keys with unique database constraints.
- Atomic reservation and state transitions under row locks.
- Append-only audit trail for approvals, PSBT hashes, signer identities/decisions,
  broadcasts, TXIDs, reconciliation, and operator actions; never log secrets.
- Tested key backup/recovery, signer replacement/rotation, lost-device, and quorum-loss
  procedures. A lost quorum must halt payouts safely, not bypass the threshold.
- Independent tests for replay, concurrent workers, insufficient funds, fee attacks,
  output mutation, wrong-network responses, insufficient/duplicate signatures,
  signer compromise simulation, RPC failure, reorgs, and restart recovery.

## Release gates

Before implementation, confirm the signer count, threshold, custody roles, script type,
and recovery procedure. Do not create or fund the production wallet until the public
descriptor has been independently checked and the owner confirms the exact policy.

Do not mark the adapter production-ready until implementation review, controlled
Mainnet-compatible tests, signer-device verification, recovery drills, and an operator
check of chain identity and payout policy are complete. Deployment alone must not enable
signing or broadcasting. Enabling either capability requires a separate explicit
authorization and verified production evidence.

## Current state

Multisignature custody is the selected direction. The existing worker still has no
signer or broadcaster adapter; signing, broadcasting, withdrawals, and bridge payouts
remain disabled. No production multisig wallet, descriptor, key, or address has been
created by this change.
