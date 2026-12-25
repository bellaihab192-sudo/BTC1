# Native Bitcoin Mainnet BTC/BTCB pool — implementation contract

## Scope
Create the BTC/BTCB market on the project's official Bitcoin Mainnet (V31), not on BNB Smart Chain. This is a native-network pool and must be registered in the native AMM/pool catalogue, Swap UI, liquidity UI and Gross Chain aggregator.

BTCB on the native network is a wrapped representation of Binance-Peg BTCB on BNB Smart Chain (chain ID 56). It is not the BNB token contract copied into the native chain and it must not be presented as native BTCB until the representation and backing mechanism are deployed and verified.

## Asset and backing model
- Native BTC is the project's native asset.
- Native BTCB is a distinct bridged asset with immutable origin metadata: BNB Smart Chain, chain ID 56, origin contract `0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c`.
- Minting native BTCB is permitted only after a matching BTCB amount is locked in the designated BNB Mainnet escrow/custody contract and the lock transaction reaches the configured finality threshold.
- Burning native BTCB is required before releasing the corresponding BTCB from BNB escrow.
- Each lock/mint and burn/release order has a unique cross-chain ID, exact base-unit amount, source/destination addresses, source tx hash, confirmations, status, operator approval and append-only audit events.
- No synthetic mint, reserve credit, or UI-only balance is permitted. Do not treat a stated exchange ratio as a market quote.

## Pool and reserve display
Before accepting a liquidity deposit, read the native Mainnet pool state at one pinned canonical block:
- pool existence and pool identifier;
- BTC and BTCB reserves in integer base units;
- actual spendable/locked balances attributable to the pool;
- token/asset identifiers, decimals and precision;
- pending deposits, withdrawals and reserved amounts separately;
- block height/hash and read timestamp.

Display actual reserve, available balance, pending amount and reserved amount separately. If one side is funded and the other is zero, keep the pool visible as `waiting_counter_asset`; do not reject or mislabel it as funded liquidity. It is not swap-eligible until both sides satisfy the AMM's executable-liquidity rules. Reject stale snapshots, negative/overflow values, mismatched asset IDs, noncanonical blocks and balance/reserve inconsistencies.

## User flow
1. Connect the native BTC Mainnet wallet and show the connected account/network.
2. Select BTC/BTCB and enter deposit amounts.
3. Fetch a fresh pinned-block reserve snapshot and calculate the deposit ratio from pool state and AMM rules; show fees and minimum shares/output.
4. Show the exact amounts, destination pool and network. User reviews and signs the native-chain deposit.
5. After canonical confirmation, update pool reserves and the user's liquidity position from chain state; never optimistically credit confirmed liquidity.
6. Withdrawal burns/redeems the user's LP position only after explicit wallet confirmation and updates balances after canonical confirmation.

## Swap and aggregator
- Add BTC↔BTCB direct route to native Mainnet Swap and Gross Chain.
- Quote using native AMM reserves and integer arithmetic; include fee, price impact, minimum output and quote expiry.
- Keep BNB PancakeSwap routes in a separate BNB Mainnet route namespace. Never mix a BNB-side BTC/BTCB pair with the native BTC/BTCB pool.
- Disable execution when pool state is stale, either reserve is insufficient, backing status is not verified, or the route is paused.

## Required implementation and tests
- First identify the existing V31 native AMM asset, pool, reserve and transaction APIs; reuse those interfaces rather than introducing a second ledger.
- Add explicit origin metadata and backing-state model for native BTCB.
- Add a native pool registration/discovery endpoint and wire it to Swap, liquidity and aggregator.
- Add integration tests for pair identity, both token orderings, decimals, one-sided funding, reserve/balance mismatch, stale block, reorg, duplicate deposit, insufficient balance, quote expiry, slippage and withdrawal accounting.
- Add cross-chain state-machine tests for lock→finality→manual mint approval and burn→finality→manual release approval, including replay protection and idempotency.
- Keep bridge mint/release, liquidity deposits and swaps disabled until deployed contracts, live balances, finality and two-sided reserve accounting are independently verified.

## Explicit non-goals
This document does not assert that a native BTCB representation, bridge escrow, native pool, reserves or live trading currently exist. It does not authorize a mint, lock, deposit, withdrawal, signing, broadcast, payout or Railway deployment. Mainnet only; no Testnet.
