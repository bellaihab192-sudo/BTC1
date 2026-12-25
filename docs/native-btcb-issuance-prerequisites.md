# Native BTCB issuance prerequisites — Mainnet release gate

## Current V31 finding

The native chain supports arbitrary asset identifiers in transaction outputs and AMM pool registrations, but this is not an asset issuance mechanism.

- `OutputAssetID()` maps legacy outputs to `btc:native`; other asset IDs are carried through transaction outputs.
- `validateTransaction` enforces per-asset input/output conservation. An ordinary transaction cannot create BTCB value from nothing.
- The consensus `pool_fund` transition requires both registered assets to be supplied by ordinary UTXO inputs. It cannot mint the counter-asset.
- `/api/v1/amm/pools` reports consensus-derived pool registrations only.
- `/api/v1/amm/reserves` scans tagged canonical UTXOs and reports reserves; it does not prove external BTCB escrow or bridge backing.
- V31's documented asset foundation does not include an external asset metadata/issuer registry, bridge mint/burn authority, or cross-chain settlement state machine.

Therefore setting `NATIVE_BTCB_ASSET_ID` in the website environment is only a lookup selector. It does not create the asset, establish its origin, issue supply, or prove reserves. Do not set it to an assumed value.

## Required consensus and bridge work before a native BTCB market can be funded

1. Define one immutable native BTCB asset ID and metadata record. Bind it to BNB Smart Chain chain ID 56 and origin contract `0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c`.
2. Add a consensus-validated bridge issuance record keyed by a unique cross-chain lock ID. It must bind the exact BTCB base-unit amount, source transaction, escrow contract, recipient, confirmation/finality evidence, and replay-protection state.
3. Add a separately authorized mint transition. Minting must require a verified finalized escrow lock and the configured manual operator approval; it must be impossible to invoke through ordinary wallet transactions or pool-funding transactions.
4. Add the reverse burn/release state machine. A release requires canonical burn finality on the native chain and a separate manual approval before the BNB escrow releases BTCB.
5. Persist bridge records in canonical consensus state and validate them during block acceptance and full chain replay. Reject duplicate IDs, reorged source locks, amount mismatches, unauthorized issuers and duplicate release attempts.
6. Add two-node consensus tests, replay/reorg tests, supply conservation tests and end-to-end escrow/mint/burn/release tests before considering deployment.
7. Only after the bridge is deployed and audited may the native BTC/BTCB pool be funded from actual BTC and issued BTCB UTXOs.

## Current safety state

The website's native Mainnet BTC/BTCB endpoint is read-only. It reads the pool registry and reserve UTXOs at the same canonical height and tip hash. It deliberately reports no verified bridge backing and keeps swaps and liquidity deposits disabled. It does not infer an asset ID, issue BTCB, or treat an external-chain balance as a native reserve.

This is a release blocker, not a UI configuration problem. Mainnet only; no Testnet. No mint, lock, release, signing, broadcast or Railway deployment is authorized by this document.
