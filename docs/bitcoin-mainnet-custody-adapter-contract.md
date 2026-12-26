# Bitcoin Mainnet custody adapter contract

Status: specification only. This document does not install a signer, enable withdrawals,
or authorize a Mainnet transaction.

## Safety boundary

The withdrawal worker remains a read-only queue observer. The following must remain
false until a separately reviewed adapter is implemented and deployed:

- `WITHDRAWAL_SIGNING_ENABLED`
- `WITHDRAWAL_BROADCAST_ENABLED`
- the Bitcoin Mainnet registry's `withdrawal_enabled` flag
- any bridge or payout enablement flag

The adapter must fail closed if configuration, chain identity, policy, approval,
reservation, or signer health cannot be established. It must never accept Testnet,
Signet, Regtest, or an unknown network as a fallback.

## Required adapter interface

Implement the following operations behind a narrow service boundary; do not expose
private keys or seed material to the website, queue worker, database, logs, or API:

1. `validateRequest(requestId)`
   - Load the immutable approved request and its held ledger reservation.
   - Verify owner, destination, asset, amount, fee, idempotency key, and approval record.
   - Reject any mismatch, missing reservation, expired approval, or duplicate execution.
2. `buildUnsignedPsbt(requestId)`
   - Select confirmed, unspent Mainnet UTXOs from the designated custody wallet.
   - Apply configured confirmation and fee-rate bounds and a maximum absolute fee.
   - Construct exact recipient amount and explicitly identified change output.
   - Persist the unsigned PSBT hash and all reviewed transaction terms.
3. `requestSignature(psbtHash, policyApproval)`
   - Send only the unsigned PSBT to the explicitly configured custody provider.
   - Require independent policy approval and provider-side transaction display/verification.
   - Return a signed PSBT plus verifiable signer/audit metadata; never return key material.
4. `verifySignedPsbt(psbt, expectedTerms)`
   - Verify signatures, inputs, outputs, change, fee, locktime, sequence, and network.
   - Reject any mutation from the persisted unsigned transaction terms.
5. `broadcastMainnet(rawTransaction, idempotencyKey)`
   - Broadcast only after all prior checks and an explicit execution authorization.
   - Verify the configured Bitcoin Mainnet chain identity immediately before broadcast.
   - Make retries idempotent; never broadcast a different transaction under the same key.
6. `reconcile(txid)`
   - Persist TXID and raw transaction hash, monitor mempool/confirmations, and handle
     replacement, conflicts, dropped transactions, and chain reorganizations.
   - Consume the reservation only under the defined settlement policy; release it only
     after a terminal, verified failure/cancellation path.

## Mandatory controls and evidence

- Two-person approval for policy changes and high-value payouts.
- Destination allowlist/cooldown and address/network validation.
- Per-request and aggregate daily limits; fee-rate and absolute-fee ceilings.
- Durable idempotency keys with unique database constraints.
- Atomic reservation and state transitions under row locks.
- Append-only audit trail for approvals, PSBT hashes, signer decisions, broadcasts,
  TXIDs, reconciliation, and operator actions; never log secrets.
- Signer isolation, least privilege, authenticated transport, rotation/recovery plan,
  and provider outage behavior that leaves requests safely pending.
- Independent tests for replay, concurrent workers, insufficient funds, fee attacks,
  output mutation, wrong-network responses, signer compromise simulation, RPC failure,
  reorgs, and restart recovery.

## Release gates

Do not mark this adapter production-ready until the selected custody provider and its
security model have been explicitly chosen, its integration has been independently
reviewed, all tests pass against a controlled environment, and an operator has verified
the exact Mainnet chain identity and payout policy. Deployment alone must not enable
signing or broadcasting. Enabling either capability requires a separate explicit
authorization and verified production evidence.

## Current state

No custody provider has been selected. This contract is a design checkpoint only;
it does not change the existing fail-closed worker behavior or any production setting.
