# BNB Mainnet → V31 Native BTC Reverse Conversion

## Current implementation boundary

The exchange page can create a reverse-conversion order, show its BNB custody address, request a user-authorized BNB wallet transfer, submit the transaction hash, and display order status. The read-only observer verifies source-chain evidence and stores the observed amount, sender, event index, canonical block identity, and confirmation count.

This is **not yet an automatic settlement path**. No customer BTC ledger credit, native withdrawal request creation, V31 signing, V31 broadcast, or BTC release is performed by the reverse-order observer.

## Mainnet configuration

Configure these on the official-web service in the Railway **Mainnet** environment only:

- `BNB_REVERSE_DEPOSIT_CUSTODY_ADDRESS`: a dedicated public receiving address on BNB Smart Chain Mainnet (chain ID 56). It must not be the zero address and must not be reused as the V31 native BTC reserve address. Do not put a private key in this variable.
- `BNB_MAINNET_RPC_URL`: an HTTPS BNB Mainnet RPC endpoint. The observer independently checks `eth_chainId == 0x38`.
- `DATABASE_URL`: the shared BTC1 PostgreSQL database.

Run the observer as a separate Railway service using the same BTC1 repository and Mainnet environment, with start command:

```sh
bun run start:bnb-reverse-deposit-observer
```

Set `BNB_REVERSE_DEPOSIT_OBSERVER_ENABLED=true` on that worker service only after the receiving address and RPC have been reviewed. The worker fails closed if the enable flag, database, or HTTPS RPC is absent. It is read-only with respect to asset transfers and ledger balances.

## User API flow

1. Authenticate with the native V31 wallet session.
2. Load `GET /api/v1/exchange/bridge/native-target-addresses`. Only active addresses owned by the authenticated user on `btc-mainnet-v10` are returned.
3. Create an order with `POST /api/v1/exchange/bridge/reverse-orders`:

   ```json
   {
     "sourceAsset": "BTCB",
     "sourceAmount": "1",
     "targetAddress": "btc<64-hex-character-v31-address>"
   }
   ```

4. The response contains the configured BNB custody address and immutable quote terms. The UI sends the exact quoted source amount through the connected BNB wallet on chain 56; the wallet itself presents the signing confirmation.
5. Submit the resulting hash to `POST /api/v1/exchange/bridge/reverse-orders/{orderId}/transaction` with `transactionHash` and `senderAddress`.
6. The observer verifies receipt success, token contract and Transfer event (or direct native BNB transfer), custody recipient, sender, exact amount bounds, canonical block hash and confirmations. It records only evidence and status.

Users can list their own orders with `GET /api/v1/exchange/bridge/reverse-orders`.

## Settlement gates still required

Before any BTC release can be implemented, add a separately reviewed admin approval flow that revalidates the BNB receipt and canonical block, reconciles the dedicated custody inventory and the single official reserve (never double-counting internal and external reserve views), then creates a `btc-native` withdrawal request through the existing V31 withdrawal service. The existing V31 approval, fresh reserve snapshot, spendable canonical UTXO reservation, signer readiness, signing, broadcast, confirmation and reorg controls must remain authoritative.

The BNB custody address is a receiving destination only in this implementation. There is no automated refund, token sweep, or BNB custody signing worker. Do not tell users that a conversion is complete until the native V31 withdrawal has been broadcast and confirmed.
