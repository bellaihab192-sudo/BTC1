# Bitcoin Mainnet single-signer custody adapter contract

Status: owner-selected policy is 1-of-1 (one authorized signature). This is a policy decision only; signer implementation, wallet provisioning, and production authorization are not complete. This document does not create keys or addresses, enable withdrawals, or authorize a Mainnet transaction.

## Safety boundary

The withdrawal worker remains a read-only queue observer. Keep all of the following disabled until a separately reviewed adapter is implemented, tested, and deployed:

- `WITHDRAWAL_SIGNING_ENABLED`
- `WITHDRAWAL_BROADCAST_ENABLED`
- Bitcoin Mainnet registry `withdrawal_enabled`
- bridge and payout enablement flags

Fail closed if configuration, chain identity, approval, ledger reservation, signer health, policy, or request validation cannot be established. Never accept Testnet, Signet, Regtest, or an unknown network as a fallback.

## Selected signing policy: 1-of-1

- Exactly one authorized Bitcoin signature is required for each payout.
- The signing key must be held by a dedicated, isolated signing device or signing service under the owner's custody. It must not be stored in the website, withdrawal worker, database, Railway variables, application filesystem, logs, or repository.
- The application and worker may prepare and inspect unsigned PSBTs, but must not have access to private key material or a signing bypass.
- The signer must independently display and verify Bitcoin Mainnet, destination, amount, fee, change output, and transaction identifier/summary before authorizing a signature.
- A single-signer design has no quorum redundancy: signer loss or unavailability must stop payouts until the owner completes a documented recovery/replacement process. Never bypass the signature requirement.
- Do not generate, import, or request a production private key, seed phrase, or recovery phrase through ChatGPT, GitHub, Railway, the website, or the worker.

## Wallet and descriptor provisioning

Use a Bitcoin-native descriptor-based wallet and PSBT workflow. The script type and derivation path must be explicitly selected and independently reviewed before provisioning; do not silently assume a descriptor or address format. Generate and back up the key only on the owner's signer-controlled/offline device. Export only the public material needed for watch-only address derivation. Independently verify descriptor checksum, network, derivation path, receive/change branches, signer fingerprint, and a receive address before funding. No production wallet or address is created by this specification.

## Required adapter boundary

1. `validateRequest(requestId)`: load the immutable approved request and held ledger reservation; verify owner, asset, amount, destination, fee, idempotency key, approval, limits, destination policy, and no prior execution.
2. `buildUnsignedPsbt(requestId)`: select confirmed unspent outputs from the approved watch-only wallet; enforce confirmation and fee ceilings; create exact recipient and explicit change outputs; persist unsigned PSBT hash and reviewed terms.
3. `requestSingleSignature(psbtHash, approval)`: send the PSBT to the isolated signer. The signer independently verifies the complete transaction details and returns one signature plus verifiable signer/audit metadata. The worker cannot simulate or manufacture approval.
4. `finalizeAndVerifyPsbt(psbt, expectedTerms)`: verify the signature and every input; re-check destination, amount, change, fee, locktime, sequence, and Mainnet network; reject any mutation from persisted unsigned terms.
5. `broadcastMainnet(rawTransaction, idempotencyKey)`: broadcast only after independent validation and a separate explicit execution authorization; re-check Bitcoin Mainnet identity immediately before broadcast; make retries idempotent.
6. `reconcile(txid)`: persist TXID and raw transaction hash; monitor mempool, confirmations, replacements, conflicts, drops, and reorganizations; settle or release the ledger reservation only through verified terminal state transitions.

## Mandatory controls and evidence

- Isolated signer, private-key non-exportability where supported, access control, device integrity checks, and documented owner-controlled recovery.
- Explicit per-request authorization; destination validation and configurable allowlist/cooldown.
- Per-request and aggregate daily limits; fee-rate and absolute-fee ceilings.
- Durable idempotency constraints and atomic ledger reservation/state transitions.
- Append-only audit events for approvals, PSBT hashes, signer identity/decision, broadcasts, TXIDs, reconciliation, and operator actions; never log secrets.
- Tests for replay, concurrent workers, insufficient funds, fee manipulation, output mutation, wrong-network RPC, missing/invalid signatures, signer unavailable/compromised, RPC failure, reorgs, and restart recovery.
- A signer outage, key loss, policy mismatch, or ambiguous transaction state must halt payouts safely.

## Release gates

Before implementation, the owner must provision the single signer on a controlled device/service and independently verify the public descriptor and recovery process. No secret is to be sent to the application or ChatGPT. Implement and review the adapter separately from the observer worker. Run controlled tests with signing and broadcast disabled, then perform a security review and recovery drill. Deployment alone must never enable signing or broadcasting. Enabling either capability requires separate explicit authorization and verified production evidence.

## Current state

The owner selected a 1-of-1 signing policy. This document records that choice only. The existing worker has no signer or broadcaster adapter; signing, broadcasting, withdrawals, and bridge payouts remain disabled. No production key, wallet, descriptor, or address has been created by this change.
