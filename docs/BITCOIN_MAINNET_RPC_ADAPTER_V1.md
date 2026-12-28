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
