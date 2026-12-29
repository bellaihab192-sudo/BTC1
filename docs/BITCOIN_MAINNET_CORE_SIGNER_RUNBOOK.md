# Bitcoin Mainnet isolated Core wallet signer

This service is a private custody boundary for Bitcoin Mainnet withdrawal signing. It is separate from the V31 node and from the public website. It only creates and signs a PSBT with a loaded Bitcoin Core wallet; it never broadcasts a transaction.

## Service layout

Run this entrypoint as a dedicated Railway service from the BTC1 repository:

```sh
bun run start:bitcoin-mainnet-core-wallet-signer
```

Expose the service only on Railway's private network. Do not attach a public domain. The withdrawal signer worker calls `POST http://<service>.railway.internal:<port>/sign`.

The existing withdrawal worker must use:
- `BITCOIN_MAINNET_SIGNER_URL`: private URL of this service (no trailing slash).
- `BITCOIN_MAINNET_SIGNER_API_TOKEN`: random secret of at least 32 characters, shared only with the worker and this signer.

## Required signer service variables

- `PORT`: private HTTP listen port (default 3010).
- `BITCOIN_MAINNET_SIGNER_API_TOKEN`: high-entropy shared request token.
- `BITCOIN_MAINNET_RPC_URL`: Bitcoin Core RPC URL; use HTTPS or private Railway networking.
- `BITCOIN_MAINNET_RPC_USERNAME` and `BITCOIN_MAINNET_RPC_PASSWORD`: dedicated least-privilege RPC credentials.
- `BITCOIN_MAINNET_WALLET_NAME`: already-loaded Bitcoin Core wallet containing the reserve signing descriptors/keys.
- `BITCOIN_MAINNET_CHANGE_ADDRESS`: an active, database-registered reserve change address owned by that Core wallet.

Never put the Core RPC password or signer token in the public website, Android app, source control, or client-side configuration.

## Required Bitcoin Core readiness

Before enabling any withdrawal worker:
1. Run a fully synchronized Bitcoin Core **main** chain with persistent storage and adequate disk headroom.
2. Load the dedicated reserve wallet and import/verify the exact descriptors for all active reserve UTXOs and the configured change address.
3. Unlock the wallet through an audited custody procedure; the signer refuses a locked wallet.
4. Confirm `getblockchaininfo.chain === "main"`, inspect wallet ownership, and independently verify all reserved outpoints with `gettxout`.
5. Enable and synchronize `txindex=1` for the confirmation/reorg observer.
6. Verify the configured change address is active in `bitcoin_mainnet_reserve_addresses`.
7. Test on a separately funded, explicitly controlled Mainnet test amount only after independent review. Never use a user's balance or the full reserve as a first test.

## Signing invariants

- Accepts only `bitcoin-mainnet`.
- Uses exactly the database-reserved input outpoints; `add_inputs=false`.
- Sends the exact approved satoshi amount to the exact destination.
- Uses one configured reserve change address; rejects any other output.
- Rejects a locked wallet, non-Mainnet Core, malformed or duplicate outpoints, incomplete PSBT finalization, and a fee above the approved ceiling.
- Returns the locally derived TXID and finalized raw transaction with `broadcast:false`.
- The withdrawal worker independently decodes the signed transaction and validates all input scripts/values, destination, change allowlist, and actual fee before persisting the raw transaction and TXID.

The separate broadcaster may only submit a transaction after the signed bytes and expected TXID have been durably persisted. The confirmation observer requires a synchronized txindex and records canonical block evidence/reorgs.

## Rollout state

All worker flags remain **false** until the production Core wallet, private RPC path, reserve descriptors, change address, database migrations, and observer readiness have been verified:

- `BITCOIN_MAINNET_WITHDRAWAL_SIGNER_WORKER_ENABLED=false`
- `BITCOIN_MAINNET_WITHDRAWAL_BROADCAST_WORKER_ENABLED=false`
- `BITCOIN_MAINNET_WITHDRAWAL_OBSERVER_ENABLED=false`

A successful CI run proves code/test behavior only. It does not prove that Railway secrets, a loaded reserve wallet, a synchronized Bitcoin Core node, or live transaction broadcast are configured.
