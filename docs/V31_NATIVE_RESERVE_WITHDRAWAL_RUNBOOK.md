# V31 native reserve withdrawal worker

This flow spends only the official `btc-native` reserve UTXOs that are present
in the canonical V31 chain state. It does not use Bitcoin Core, external
Bitcoin UTXOs, PSBTs, raw Bitcoin transactions, or external Bitcoin RPC.

## Components

## User request API

- `POST /api/v1/exchange/withdrawals` creates an idempotent native withdrawal
  request. The JSON body contains `destination_address` (a V31 `btc...`
  address) and `amount_btc`; the request also requires an
  `Idempotency-Key` header.
- `GET /api/v1/exchange/withdrawals` returns the authenticated user's history.
- Requests are accepted only when both the `btc-native` network and native BTC
  asset have `withdrawal_enabled=true`. The current migrations deliberately
  leave the policy disabled until the node key and integration tests are
  verified.
- An authorized reviewer approves a request by calling
  `approve_native_network_withdrawal(withdrawal_id, reviewer_user_id, note)`.
  This function is the only approval path that creates the native reserve
  reservations and worker job.

1. `native_network_reserve_sync` mirrors the official V31 reserve wallet UTXOs
   into `native_network_reserve_utxos`, pinned to one V31 chain ID, genesis,
   height, and tip hash.
2. `approve_native_network_withdrawal(uuid, uuid, text)` atomically locks the
   user's available BTC ledger balance and reserves fresh, spendable, ordinary
   reserve UTXOs from that snapshot.
3. The BTC V31 node's authenticated
   `POST /api/v1/native-reserve/withdrawals/sign` endpoint verifies that the
   configured Ed25519 key controls the official native reserve address, checks
   every selected outpoint against its canonical UTXO set, builds a V31 native
   transaction, signs every input, and validates it with V31 consensus rules.
   It never broadcasts.
4. The worker independently checks the signed transaction, persists the
   complete transaction JSON and V31 transaction ID, and triggers a durable
   broadcast job.
5. The broadcast stage posts that exact V31 transaction to the node's native
   `POST /tx` endpoint. The V31 node's normal mempool validation and P2P relay
   handle acceptance and propagation.
6. The observer reads `/api/v1/tx` and `/api/v1/node/status`, calculates
   confirmations from the canonical V31 head, settles the ledger only after
   `exchange_networks.confirmations_required`, and reverses settlement if a
   previously confirmed transaction is removed by a reorganization.

## Required configuration

### V31 node service

- `V31_NATIVE_RESERVE_ADDRESS`: exact official reserve address already
  registered in `native_network_reserve_addresses`.
- `V31_NATIVE_RESERVE_SIGNING_SEED_HEX`: 32-byte Ed25519 seed in hex. Its
  derived public key must resolve to `V31_NATIVE_RESERVE_ADDRESS`.
- `V31_NATIVE_RESERVE_SIGNER_TOKEN`: random secret of at least 32 characters.

### BTC1 official web service

- `DATABASE_URL`
- `NATIVE_NETWORK_WITHDRAWAL_FEE_SATS`: fixed V31-native transaction fee in satoshis. The API reads this value when creating each withdrawal request; it must be set on the web service before the request API can accept withdrawals.

### BTC1 official web service (embedded worker)

The worker starts inside the existing official web service process, avoiding a separate Railway service allocation. `server.js` starts it only when `EXCHANGE_SERVICE_MODE` is not `1`; the worker itself remains inert unless `NATIVE_NETWORK_WITHDRAWAL_WORKER_ENABLED=true`.

- `DATABASE_URL`
- `BTC_V31_NODE_URL`: private URL of the deployed V31 node.
- `BTC_V31_NODE_TOKEN`: node API token.
- `BTC_V31_CHAIN_ID`: exact V31 `chain_id` returned by `/api/v1/network/identity`
  (currently `btc-mainnet-v10` in source).
- `BTC_V31_GENESIS_HASH`: exact active V31 genesis hash returned by `/api/v1/network/identity`.
- `V31_NATIVE_RESERVE_ADDRESS`: same exact official reserve address.
- `V31_NATIVE_RESERVE_SIGNER_TOKEN`: same signer token configured on V31.
- `NATIVE_NETWORK_WITHDRAWAL_WORKER_ENABLED=true` to start the worker.
- `NATIVE_NETWORK_WITHDRAWAL_BROADCAST_ENABLED=true` is a separate gate for
  sending signed native transactions to V31. It remains disabled until the
  deployment's node identity, reserve key/address match, migration state,
  and integration tests have been verified.

The normal web start command (`bun run start`) starts the web API and the gated background worker. The standalone `bun run start:native-withdrawal-worker` script remains available for isolated local validation.

## Safety invariants

- Database network and asset are both `btc-native`; V31 chain identity is
  separately pinned by `BTC_V31_CHAIN_ID`.
- A reserve UTXO must be in the canonical V31 UTXO set, owned by the official
  reserve address, mature if coinbase, native BTC, and untagged. Liquidity-pool,
  AMM-reserve, and LP-token outputs are excluded from this ordinary withdrawal
  path.
- Database reservations are unique by native outpoint. Reorged inputs remain
  reserved until the same withdrawal is resolved.
- User ledger hold, reserve UTXO reservation, execution row, and signing job
  are committed atomically at approval.
- Signed transaction JSON and V31 transaction ID are persisted before the
  broadcast queue can run.
- Retries always reuse the exact persisted signed transaction. They do not
  construct a second transaction or choose new inputs.
- A transaction is not marked confirmed from a mempool response. Confirmation
  requires canonical block inclusion and the configured V31 confirmation depth.
- A V31 reorg reverses a prior settlement and returns the execution to a
  rebroadcast/reconfirmation path.
- No code path in this worker calls Bitcoin Core or external Bitcoin RPC.

## Rollout

Apply PostgreSQL migrations through 043, deploy the V31 node branch, deploy the
BTC1 worker branch, verify the node's active identity and official reserve key
match, then run integration tests with a controlled internal wallet before
enabling the broadcast gate. Do not enable either worker flag merely because
the files have been merged.
