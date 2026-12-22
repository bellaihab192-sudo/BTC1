# BNB Mainnet BTC Bridge/Escrow

## Status
Source scaffold only. This is not deployed, audited, funded, or enabled. No BNB transaction has been submitted.

## Contract model
- The contract targets BNB Smart Chain Mainnet (chain ID 56) and the configured BEP-20 BTC token; the constructor requires 8 decimals.
- The escrow must hold actual BEP-20 BTC inventory before it can release tokens.
- A threshold validator quorum attests fresh BTC-native reserve snapshots and finalized BTC deposit outpoints. The contract rejects replayed outpoints and limits outstanding liabilities to the attested spendable reserve.
- A withdrawal request commits to a nonzero Bitcoin output-script hash. The hash is stored per request and included in the EIP-712 payout attestation, so validators must attest a payout to that same destination.
- Pending withdrawal amounts are reserved against outstanding liabilities to prevent multiple open requests from oversubscribing the same backing.
- The Solidity contract does not verify Bitcoin SPV proofs or BTC headers itself. Validators must independently verify source-chain finality, UTXO inclusion and unspent status, confirmations, exact payout output script, and payout settlement.

## Deployment blockers
1. Live-read the configured token's bytecode, name, symbol, and decimals on BNB Mainnet.
2. Set the exact native BTC chain identifier used by the deployed BTC mainnet.
3. Establish and independently verify the 5,000,000 BTC reserve UTXOs and custody policy on the native chain. A displayed/database balance is not proof of custody.
4. Select independent validator keys and threshold governance; never put private keys in source control or ordinary app variables.
5. Fund the escrow with actual BEP-20 BTC inventory and verify its on-chain balance.
6. Compile and test the Solidity contract, add adversarial integration tests, and obtain an independent security review before deployment.
7. Deploy only from a dedicated signer with BNB for gas; verify bytecode, constructor parameters, token address, validator set, reserve snapshot, escrow balance, and events on BscScan.

## Mainnet safety
- BNB mainnet chain ID must be 56 (testnet is 97).
- Do not enable PancakeSwap trading merely because the escrow is deployed. Create/fund the actual pool separately and verify both token reserves on-chain.
- Do not claim that the 5,000,000 BTC reserve backs this contract until native-chain UTXOs, spendability, custody, and validator attestations are independently verified.
