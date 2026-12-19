# Railway: Bitcoin Mainnet withdrawal worker

This worker must run as a dedicated Railway service, separate from the public BTC web service.

## Start command

```sh
bun run bitcoin-mainnet-withdrawal-worker-entry.js
```

The repository's current Dockerfile starts `server.js`; it does not start this worker entrypoint. Do not change the web service start command to the worker command.

## Required environment

Configure these variables on the dedicated worker service only:

- `DATABASE_URL`: same PostgreSQL database used by the unified withdrawal service.
- `BTC_MAINNET_SIGNED_TX_ENCRYPTION_KEY`: strong secret key in the exact format validated by the worker.
- `BTC_MAINNET_WALLET_RPC_URL`: private Bitcoin Core wallet RPC endpoint.
- `BTC_MAINNET_WALLET_RPC_USER`
- `BTC_MAINNET_WALLET_RPC_PASSWORD`
- `BTC_MAINNET_WALLET_NAME`
- `BTC_MAINNET_WITHDRAWAL_WORKER_ENABLED`: leave unset or `false` until readiness checks pass.
- `BTC_MAINNET_BROADCAST_ENABLED`: keep `false` during integration and recovery tests.

Do not put RPC credentials in source control, public variables, frontend configuration, or logs.

## Private RPC connectivity

Use a Railway private DNS endpoint for a Bitcoin Core service in the same Railway project/environment, for example:

```text
http://<bitcoin-core-private-domain>:<rpc-port>
```

The hostname must be the actual Railway private domain of the Core service. Do not guess a service label, use a public TCP proxy, or point this setting at an observer/QuickNode URL unless it is explicitly a compatible Bitcoin Core wallet RPC endpoint.

The Core node must report `chain=main`, `initialblockdownload=false`, and `blocks >= headers` readiness as enforced by the adapter. The configured wallet must be loaded.

## Safe rollout gate

1. Provision a dedicated worker service from the same repository and the exact reviewed PR commit.
2. Set the start command above and configure secrets privately.
3. Keep the worker disabled and broadcast disabled.
4. Verify Core wallet RPC readiness, UTXO listing, fee estimation, PSBT creation, signing/finalization, and PostgreSQL recovery using controlled test data.
5. Verify a signed withdrawal remains signed and no broadcast RPC is invoked while broadcast is disabled.
6. Only after separate operational approval should worker processing be enabled. Broadcasting remains a separate explicit gate and must not be enabled as part of this setup.

Do not merge this PR or change the production BTC service as part of provisioning the worker. If the Railway plan cannot provision another service, stop here; do not work around the limit by running the worker inside the web process.
