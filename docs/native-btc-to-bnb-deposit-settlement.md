# Native BTC Mainnet deposit -> BNB Mainnet manual settlement

## Current wallet flow
1. The authenticated user registers a native V31 wallet address by signing a one-time account-bound Ed25519 challenge in the browser. The private key never leaves the browser. The source network identifier is `btc-mainnet-v10`; this is the project's native BTC network, not Bitcoin Core's external `bc1`/legacy address space.
2. The user manually enters the BTC amount, chooses BTCB, native BNB, or USDT, selects a registered source address, and enters a BNB Mainnet recipient address.
3. `POST /api/account/cross-chain-deposits` checks account ownership, the selected asset's exact expected contract address/decimals/payout mode, its on-chain verification flag, and a separately recorded positive inventory proof. It also checks `eth_chainId == 56`, obtains a live BNB block number, and stores a five-minute quote record pinned to that block.
4. The fixed rates are user-configured policy values (1 native BTC = 1 BTCB, 92 BNB, or 4,600 USDT). They are not a live PancakeSwap market quote. Integer base units are used throughout. The API rejects order creation until the destination token identity and funded inventory have both been independently verified.
5. The read-only V31 observer checks the exact source address and exact source amount, waits for the configured six native-chain confirmations, and rechecks canonical block identity. A reorg or loss of finality freezes the order. The observer does not create settlement jobs.
6. The user can explicitly approve an order only after it reaches `native_confirmed` and the quote remains valid. Approval records an audit event only; it does not enqueue a payout or move funds.

## Current safety boundary
- Mainnet only. The source chain is the project's V31 native BTC Mainnet (`btc-mainnet-v10`), not Bitcoin Core Mainnet.
- No automatic lock, burn, mint, signing, broadcast, swap, BNB payout, or reserve movement is implemented or enabled by this workflow.
- The BNB asset catalogue is seeded as `pending`. No order can be created until contract identity and funded inventory are independently verified and recorded at canonical BNB blocks.
- The inventory proof records the holder address, positive token/native balance, and verification block. The order route checks the recorded inventory is positive; before any future payout worker is enabled, it must additionally reconcile the current balance against each order's exact output amount and reserve policy.
- BNB is native BNB and must be paid as native currency; BTCB and USDT are ERC-20 outputs. WBNB may be used as an internal swap route later, but it is not a customer payout selection here.
- The observer is read-only and must verify node identity, genesis, `mainnet_active`, canonical transaction/block identity and reorg state. A confirmation count alone is not a proof of finality.
- The 2,000,000 BTC allocation ceiling is a policy cap, not proof of spendable native reserve or BNB-side inventory.

## Required before real settlement
1. Run live BNB verification for the exact BTCB, USDT and native BNB payout sources at a pinned block, including contract bytecode, `symbol()`, `decimals()`, and actual balance at the designated custody holder.
2. Verify the native V31 observer against the live node identity, exact outputs, canonical block hashes and reorg cases.
3. Build a separate audited settlement worker with explicit per-order approval, idempotency, signer/KMS or multisig governance, nonce management, gas/fee limits, pause controls, retries and reconciliation.
4. Before signing, re-read source finality, quote expiry, destination token identity, recipient, current inventory, exact available balance, and policy limits. Do not treat internal AMM reserves or native-chain BTC reserves as BNB payout inventory.
5. Deploy and enable the settlement worker only after integration tests and operator approval. A BNB transaction must be confirmed on BNB Mainnet before an order is marked completed.

## Database
Migrations 021 and 022 create the BNB asset catalogue, per-user native deposit address registry, cross-chain order ledger, settlement job/audit tables, and one-time address proof challenges. The migration runner and PostgreSQL CI apply both migrations. These tables are accounting and workflow records; they do not themselves hold or transfer funds.


## Read-only BNB inventory verifier

Run `bun run verify:bnb-inventory` only after configuring `BNB_MAINNET_RPC_URL`, `DATABASE_URL`, and `BNB_PAYOUT_INVENTORY_HOLDER_ADDRESS` with the actual funded BNB Mainnet custody holder. The verifier pins all `eth_getCode`, `eth_call`, and balance reads to one canonical head block after checking `eth_chainId == 56`. It checks the configured BTC/BTCB/WBNB/USDT token addresses, bytecode, `symbol()`, `decimals()`, ERC-20 `balanceOf(holder)`, and native BNB `eth_getBalance(holder)`. It writes the observed contract and inventory verification state to `bnb_mainnet_assets`; zero balances remain inventory-pending. It never signs, broadcasts, locks, swaps, or transfers. Do not configure the native BTC reserve wallet here unless that exact address is also the actual BNB Mainnet payout holder.


## PancakeSwap V2 native BTC -> BNB quote path
- The Exchange page now has a separate quote panel for the project's native `btc-mainnet-v10` BTC asset.
- The server converts native satoshis to the verified official BTC BEP-20 token precision, then requests `getAmountsOut` from the PancakeSwap V2 Router for the exact BTC -> WBNB path.
- The quote is accepted only when the Factory resolves the configured BTC/WBNB Pair `0xf0245493f058725c44e05515ce85d89467572093`, and a block-pinned liquidity snapshot confirms the Pair contract, both positive reserves, and token balances at the exact same canonical BNB block hash.
- WBNB output is displayed as the equivalent native BNB output that PancakeSwap V2's `swapExactTokensForETH` route would unwrap. The quote includes a slippage-adjusted minimum.
- This is explicitly quote-only. The 1:1 native BTC to official BTC BEP-20 representation is a bridge release target, not an active conversion. The escrow scaffold is not deployed, audited, or funded; the observer does not enqueue settlement; and no transaction is signed or broadcast. The execution control therefore remains disabled.
- The PancakeSwap pool quote is market-derived and is not the user's separate fixed 92 BNB policy rate.
