# Bitcoin Mainnet RPC configuration: Chainstack and the V31 signer

The exchange uses two separate Bitcoin RPC roles. Do not point both roles at a managed public RPC endpoint.

## 1. Chainstack: broadcast and confirmation observation

Set the Chainstack key-protected HTTPS endpoint in the exchange runtime secret store as:

- `BITCOIN_MAINNET_RPC_URL`: the full Bitcoin Mainnet HTTPS endpoint copied from Chainstack, including its authentication key in the URL path.
- `BITCOIN_MAINNET_RPC_USERNAME`: empty for a key-protected URL.
- `BITCOIN_MAINNET_RPC_PASSWORD`: empty for a key-protected URL.

For a password-protected Chainstack endpoint, use the endpoint hostname and provide both username and password through the two secret variables instead. Never commit credentials or print endpoint values in logs.

This RPC adapter is used only for Mainnet identity checks, UTXO/transaction reads, `testmempoolaccept`, `sendrawtransaction`, and transaction/reorg observation. Chainstack broadcasts already-signed transactions; it is not the reserve wallet or the PSBT signing key store.

## 2. V31: reserve-wallet PSBT signing

The V31 signer endpoint uses its own Bitcoin Core wallet RPC configuration:

- `BITCOIN_CORE_RPC_URL`
- `BITCOIN_CORE_RPC_USERNAME`
- `BITCOIN_CORE_RPC_PASSWORD`
- `BITCOIN_CORE_WALLET_NAME`
- `BITCOIN_CORE_CHANGE_ADDRESS`
- `BITCOIN_MAINNET_SIGNER_API_TOKEN`

This endpoint must reach a controlled Bitcoin Core Mainnet wallet with wallet RPC support, the approved reserve descriptors/UTXOs, and the wallet loaded and unlocked for the signing operation. A Chainstack Global Node endpoint is not a substitute for that wallet and must not be configured as the signer merely because it speaks Bitcoin JSON-RPC.

## 3. Activation gates

Keep signer, broadcaster, and observer workers disabled until all of the following are verified in production:

1. The V31 signing endpoint can access the intended Mainnet reserve wallet and only the approved reserved outpoints.
2. The Chainstack RPC reports `chain=main` and supports the required read/broadcast methods.
3. The observer's transaction-index readiness check passes, or an alternative verified canonical observation design is deployed.
4. The approved destination, amount, change address, fee ceiling, and raw transaction are independently validated.
5. The signed raw transaction and TXID are committed to PostgreSQL before the broadcaster can claim the job.
6. Confirmation and reorganization reversal are validated end to end.

No worker should be enabled merely because its endpoint responds to `getblockchaininfo`.
