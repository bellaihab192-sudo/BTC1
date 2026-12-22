# BNB Mainnet BTC Bridge/Escrow

## Status
Source scaffold only. This is not deployed, audited, funded, or enabled. No BNB transaction has been submitted.

## Contract model
- The contract is deployed on BNB Smart Chain Mainnet (chain ID 56) against the existing BEP-20 BTC token (8 decimals).
- The escrow must be funded with actual BEP-20 BTC inventory before it can release tokens.
- A threshold validator quorum attests fresh BTC-native reserve snapshots and finalized BTC deposit outpoints. The contract releases no more tokens than the attested BTC reserve and rejects replayed outpoints.
- Users can lock BEP-20 BTC in escrow and request a native BTC payout. The liability is reduced only after validators attest the finalized Bitcoin transaction.
- The Solidity contract does not verify Bitcoin SPV proofs or BTC headers itself. The validator network is a trust assumption and must independently verify source-chain finality, UTXO inclusion/unspent status, confirmations, and payout settlement.

## Deployment blockers
1. Set the actual existing BEP-20 BTC token address. The constructor checks that it reports 8 decimals.
2. Set the exact native BTC chain identifier used by the deployed BTC mainnet.
3. Establish and independently verify the 5,000,000 BTC reserve UTXOs and their custody policy on the native chain. A displayed/database balance is not proof of custody.
4. Select independent validator keys and threshold governance; do not put private keys in Railway variables or source control.
5. Fund the escrow with actual BEP-20 BTC inventory and verify its on-chain balance.
6. Compile, run unit/integration tests, perform independent Solidity security review, and only then deploy from a dedicated deployment signer with BNB for gas.
7. Verify the deployed bytecode, constructor parameters, token address, validator set, reserve snapshot, escrow balance, and events on BscScan.

## Mainnet safety
- BNB mainnet chain ID must be 56 (testnet is 97).
- Do not enable PancakeSwap trading merely because the contract is deployed. Create/fund the actual pool separately and verify both token reserves on-chain.
- Do not claim that the 5,000,000 BTC reserve is backing this contract until the native-chain UTXOs and the bridge validator attestations are independently verified.
