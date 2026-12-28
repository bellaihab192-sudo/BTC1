# Bitcoin Core Mainnet RPC adapter — V1

Status: read-only adapter implemented on the isolated Mainnet withdrawal-worker branch. It is not yet connected to the Android send screen and cannot sign or broadcast.

## Connection boundary

The adapter runs only in the trusted backend worker. Android and the public website must never receive Bitcoin Core RPC credentials or call the node's RPC port directly.

Configure these Railway service variables only after the node's private-network hostname and wallet have been verified:

- `BITCOIN_MAINNET_RPC_URL`: private Railway origin, for example `http://btc-node.railway.internal:8332`.
- `BITCOIN_MAINNET_RPC_USER` and `BITCOIN_MAINNET_RPC_PASSWORD`: dedicated least-privilege Bitcoin Core RPC credentials.
- `BITCOIN_MAINNET_RPC_WALLET`: explicitly loaded treasury wallet name.
- `BITCOIN_MAINNET_TREASURY_ADDRESSES`: JSON array of approved treasury addresses. Never use an unrestricted wallet-wide UTXO query.

The adapter rejects public RPC hosts, URL-embedded credentials, URL paths, and missing allowlists. It sends authenticated JSON-RPC requests to the wallet-scoped endpoint and checks each response ID.

## Read-only capabilities

- Verify `getblockchaininfo.chain == main` and the canonical Bitcoin Mainnet genesis hash.
- Query `estimatesmartfee`; no fallback fee is invented when Core has no estimate.
- Query `listunspent` for only the configured treasury-address allowlist.
- Convert BTC amounts to integer satoshis without floating-point ledger arithmetic.
- Exclude unsafe, unsolvable, unspendable and immature coinbase outputs from eligibility.
- Recheck an outpoint with `gettxout` immediately before any future signing workflow.

## Explicitly not implemented

- No private key loading, transaction signing, `sendrawtransaction`, or automatic retry.
- No UTXO reservation or quote/approval API in this adapter.
- No Android RPC credentials or direct Android-to-Core connection.
- No live Railway RPC credentials have been configured or tested by this commit.

Before the adapter can feed an Android quote, the service must atomically reserve the selected outpoints with the user's V31 balance hold, bind the quote to destination/amount/fee cap/expiry, and recheck every outpoint before the isolated signer runs. The Android app must display the server-issued quote and require explicit approval. A fee quote alone is not authorization to spend treasury funds.


## Approved withdrawal quote and UTXO reservation

The withdrawal worker now exposes two internal, bearer-token protected POST routes:

- `/quote`: requires `network=bitcoin-mainnet`, the approved `requestId`, destination, and integer `amountSats`. It requires an existing `approved` withdrawal and a matching `held` ledger reservation. The request destination and amount must match the database record. The current Bitcoin Core fee estimate must exactly match the fee already approved in the request. It returns a 60-second indicative quote and selected outpoints.
- `/reserve`: accepts the quote fields plus `requestId` and selected outpoints. Before touching PostgreSQL it re-reads eligible treasury UTXOs and calls `gettxout` for each selected outpoint. PostgreSQL then serializes reservation attempts, checks that the user balance reservation is still held and that destination/amount/fee match the approved request, and atomically claims every outpoint. A conflicting or stale outpoint rejects the whole transaction.

Migrations 026-031 provide the balance hold/release lifecycle, immutable approved withdrawal terms, quote persistence, unique outpoint locks, expiry, and cancellation release. They are included in both `db/migrate.js` and `db/postgresql_setup.sql`.

The routes are internal worker APIs; do not expose the worker bearer token to Android or a browser. The authenticated account API now proxies these operations at `/api/account/bitcoin-mainnet/withdrawal/quote` and `/api/account/bitcoin-mainnet/withdrawal/reserve` after verifying the signed-in user owns the withdrawal request. Configure `WITHDRAWAL_WORKER_URL` (private Railway URL) and the same `WITHDRAWAL_WORKER_STATUS_TOKEN` on the account API service and worker service. Keep the Bitcoin Core RPC credentials only on the worker service. This release still has no signer, no raw transaction builder, no broadcast path, and no confirmation settlement worker. Quote/reservation success is not a payment.


## Live node readiness endpoint

The worker also provides an authenticated `GET /mainnet-readiness` endpoint for internal operations. It independently verifies Bitcoin Core's `chain=main` and canonical genesis hash, obtains the six-block fee estimate, and reads the configured treasury wallet's UTXOs. The response contains only the node height/hash, fee rate, UTXO counts, and aggregate eligible satoshis; it never returns treasury addresses, outpoints, or RPC credentials. It is diagnostic only and explicitly reports signing and broadcast as disabled. A successful readiness response proves RPC connectivity and eligible UTXOs, not that user balances have been reconciled with V31 or that a withdrawal can safely be executed.
