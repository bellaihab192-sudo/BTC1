# Native BTC withdrawal signing handoff

## Current boundary

The exchange withdrawal API reserves ledger funds in PostgreSQL. It does not sign, submit, or reconcile a chain transaction. The website wallet is non-custodial: it signs native-chain transactions in the browser and submits them to the node's `POST /tx` route. The web repository does not contain the node implementation that validates and accepts that transaction.

Do not enable `EXCHANGE_WITHDRAWAL_REQUESTS_ENABLED` until the node-side handoff and the database settlement worker below are implemented and tested.

## Required non-custodial flow

1. Authenticated user creates a withdrawal request. The service atomically reserves amount plus server-calculated fee and returns the request ID, exact destination, amount, fee, and expiry.
2. The browser fetches the request by ID and checks that the destination, amount, and fee shown to the user exactly match the request. The browser builds and signs the native BTC transaction locally. The private key must never leave the browser.
3. The browser submits the signed transaction together with the withdrawal ID to a dedicated authenticated endpoint. Do not overload the generic `POST /tx` endpoint.
4. The server/node validates the complete signed transaction against the request and current chain state: network identity, destination script/address, exact amount, fee ceiling, ownership/signatures for every input, input availability, no pool/locked UTXOs, no immature coinbase inputs, and no conflicting spend. The submitted transaction must spend only the inputs selected for this request and must not create unapproved outputs.
5. Only after node acceptance, persist the exact txid and transition the request atomically to `broadcast`. Use an idempotency key based on withdrawal ID and txid. A retry with the same transaction returns the existing result; a different transaction for the same withdrawal is rejected.
6. A confirmation worker queries the canonical node/mempool and updates confirmation count. On reorg or disappearance from mempool, move to an explicit reconciliation state; never release funds merely because an HTTP request timed out.
7. Settle the ledger only after the configured finality threshold. Release a reservation only after proving the transaction was never accepted and cannot later be broadcast.

## State transitions

`requested -> reviewing -> approved -> signing -> broadcasting -> broadcast -> confirmed`

Failure before signing may be rejected/cancelled and released. Once signing/broadcasting begins, cancellation is not an automatic refund; it requires chain reconciliation. Reorgs and ambiguous RPC outcomes require manual/reconciliation state, not optimistic release.

## Required integration tests

- Correct signed transaction for a request is accepted and records the same txid returned by the node.
- Wrong destination, amount, change output, fee, network, or withdrawal ID is rejected.
- Invalid signature, foreign input, spent input, immature coinbase input, and reserved pool UTXO are rejected.
- Concurrent submissions for one withdrawal produce at most one broadcast.
- Same withdrawal + same txid is idempotent; same withdrawal + different txid is rejected.
- RPC timeout after possible acceptance does not release the reservation; reconciliation discovers the txid.
- Mempool eviction and chain reorg do not create duplicate payment or premature refund.
- Confirmed settlement posts a balanced ledger journal exactly once.

## Network separation

This flow is for the project's native BTC chain and its `btc<64-hex>` addresses only. Bitcoin Mainnet `bc1`, `1`, and `3` addresses and raw Bitcoin transactions belong to the separate Bitcoin Mainnet observer/broadcast path. Never route one network's transaction through the other's adapter.

## Release gate

Keep withdrawal request flags disabled and keep this PR unmerged until the node implementation, browser handoff, PostgreSQL state transitions, two-node propagation, restart recovery, and confirmation/reorg tests all pass.
