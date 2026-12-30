# BNB Mainnet BTC Bridge/Escrow

## Status
Source scaffold only. This is not deployed, audited, funded, or enabled. No BNB transaction has been submitted.

## Contract model
- The contract targets BNB Smart Chain Mainnet (chain ID 56) and the configured BEP-20 BTC token; the constructor accepts 8–18 decimals and records the actual precision.
- All bridge liabilities and attestations remain denominated in satoshis (8 decimals). BEP-20 transfer amounts are scaled by `10^(tokenDecimals-8)`, so an 18-decimal token transfers `10^10` raw units per satoshi without changing reserve accounting.
- The escrow must hold actual BEP-20 BTC inventory before it can release tokens.
- A threshold validator quorum attests fresh BTC-native reserve snapshots and finalized BTC deposit outpoints. The contract rejects replayed outpoints and limits outstanding liabilities to the attested spendable reserve. In addition, this deployment has a hard-coded aggregate liability ceiling of 2,000,000 BTC (`200,000,000,000,000` satoshis); the cap applies across all released deposits and is reduced only after a validator-attested finalized native BTC payout.
- A withdrawal request commits to a nonzero Bitcoin output-script hash, records its requester, and expires after seven days. The hash is stored per request and included in the EIP-712 payout attestation, so validators must attest a payout to that same destination.
- Withdrawal state is terminal and one-way: `Pending -> Confirmed` or `Pending -> Cancelled`. A cancelled request cannot later be confirmed; a confirmed request cannot be refunded.
- Cancellation is available only after expiry and requires a fresh threshold EIP-712 attestation. Validators must independently check native-chain history and mempool/relay status and attest that no payout was broadcast or settled. The EVM cannot prove a negative or independently establish Bitcoin mempool completeness; cancellation therefore remains dependent on the validator trust model and needs adversarial review.
- A successful cancellation marks the request terminal before refunding the original requester. Pending liability is reduced once, and replayed cancellation is rejected.
- Pending withdrawal amounts are reserved against outstanding liabilities to prevent multiple open requests from oversubscribing the same backing.
- The Solidity contract does not verify Bitcoin SPV proofs or BTC headers itself. Validators must independently verify source-chain finality, UTXO inclusion and unspent status, confirmations, exact payout output script, and payout settlement.

## Deployment blockers
1. Live-read the configured token's bytecode, name, symbol, and decimals on BNB Mainnet; confirm its precision is within 8–18 and matches the deployed contract's scale.
2. Set the exact native BTC chain identifier used by the deployed BTC mainnet.
3. Establish and independently verify the native-chain UTXOs and custody policy. The requested 2,000,000 BTC allocation is a ceiling, not proof that 2,000,000 BTC is spendable or already transferred. A displayed/database balance is not proof of custody. The remaining 3,000,000 BTC is outside this bridge allocation.
4. Select independent validator keys and threshold governance; never put private keys in source control or ordinary app variables.
5. Fund the escrow with actual BEP-20 BTC inventory and verify its on-chain balance.
6. Run the new cancellation and replay tests in CI; add adversarial integration tests for payout/cancellation races, validator equivocation, mempool visibility, and token transfer edge cases.
7. Obtain an independent security review before deployment.
8. Deploy only from a dedicated signer with BNB for gas; verify bytecode, constructor parameters, token address, validator set, reserve snapshot, escrow balance, and events on BscScan.

## Mainnet safety
- BNB mainnet chain ID must be 56 (testnet is 97).
- Do not enable PancakeSwap trading merely because the escrow is deployed. Create/fund the actual pool separately and verify both token reserves on-chain.
- The contract enforces a maximum bridge liability of 2,000,000 BTC. Do not claim that this allocation is funded until native-chain UTXOs, spendability, custody, corresponding BNB-side token inventory, and validator attestations are independently verified.
