# Native BTC Mainnet deposit -> BNB Mainnet payout

## Customer flow
1. The authenticated customer chooses BTCB, BNB, or USDT and supplies a BNB Mainnet recipient address.
2. The service verifies the selected BNB token contract on chain ID 56, obtains a live PancakeSwap/Gross Chain quote, and records the quote block, exact output, minimum output after slippage, route, and expiry.
3. The service assigns a per-user native-chain deposit address from the separately reviewed wallet/address service and stores it in `native_btc_deposit_addresses`; this migration does not generate keys. The customer sends native BTC to that address. The observer must match the exact output address/value on `btc-mainnet-v10`, then wait for the configured finality threshold. Mempool detection alone never qualifies.
4. Once the native deposit is proof-verified and sufficiently confirmed, one database transaction locks the order, prevents replay/double assignment, and enqueues exactly one BNB settlement job.
5. A separately deployed BNB Mainnet signer/settlement worker claims the job, checks quote expiry, current pool reserves, minimum output, inventory and the 2,000,000 BTC allocation cap, then executes the approved BNB-side route. BNB payout routes through WBNB and unwraps to native BNB; BTCB and USDT are ERC-20 outputs.
6. The order is complete only after the BNB transaction is included and reaches the BNB confirmation threshold. The customer sees both chain transaction IDs and confirmation states.

## Asset semantics
- BTC is the project's official BEP-20 representation candidate. Its catalogue address is unverified and must be checked against the intended official deployment before enabling it.
- BTCB is Binance-Peg BTCB, not the project's own token.
- BNB is native BNB; PancakeSwap routes through WBNB and unwraps before payout.
- USDT is the BNB Smart Chain USDT token candidate.
- Token addresses, bytecode, symbol(), and decimals() must be live-verified on chain ID 56. The migration intentionally seeds every entry as pending.

## Safety and accounting
- Native deposit is the customer's source payment. The BNB payout is a separate transaction; the two chains do not provide atomic cross-chain confirmation.
- A quote is a time-limited estimate, not a guaranteed fill. Store quote block, route and minAmountOut; reject stale quotes or insufficient current output.
- Use integer base units only; never calculate token quantities with JavaScript floating-point arithmetic.
- Native outpoint uniqueness, per-order idempotency, row locks and one unique settlement job prevent duplicate payouts. Orders are explicitly bound to the per-user source deposit address and the node's `btc-mainnet-v10` network identity.
- A reorg before native finality must make the order non-payable. A post-finality reorg requires a freeze/reconciliation incident, not an automatic second payout.
- BNB payout is not complete when merely submitted; wait for BNB inclusion and configured confirmations.
- The worker must use an isolated signer/KMS or multisig policy, never a private key in source code or ordinary logs. Include nonce management, gas limits, fee caps, pause controls, retry policy and audit events.
- The 2,000,000 BTC allocation is a hard ceiling, not proof of spendable native reserve or BNB inventory. Do not execute unless verified backing and actual BNB-side inventory cover the payout.
- This migration creates the cross-chain order, settlement queue and audit model only. It does not enable deposits, start a worker, sign or broadcast transactions, move funds, or deploy to Railway.

## Required integration
Wire the native BTC Mainnet observer to cross_chain_deposit_orders, expose authenticated quote/create/status routes, and implement the BNB settlement worker against the queue. Reuse the existing PancakeSwap V2 quote/encoding modules and BNB Mainnet RPC, but require verified token metadata and live pool balances before execution. Keep payouts disabled until observer finality, signer governance, inventory reconciliation, reorg recovery and BNB integration tests pass.
