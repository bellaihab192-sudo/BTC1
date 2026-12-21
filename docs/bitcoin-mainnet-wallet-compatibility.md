# Bitcoin Mainnet wallet compatibility

The wallet compatibility derivation module supports standard Bitcoin Mainnet account-level extended public keys and address scripts:

| Type | Purpose | Address form |
| --- | ---: | --- |
| Legacy P2PKH | 44' | `1...` |
| Nested SegWit P2SH-P2WPKH | 49' | `3...` |
| Native SegWit P2WPKH | 84' | `bc1q...` |
| Taproot P2TR | 86' | `bc1p...` |

The service derives public child addresses only. It does not generate, receive, store, or return user private keys. The matching seed and account private key must remain in the user's self-custody wallet. Account xpubs must be exported from the corresponding account path `m/purpose'/0'/0'`; the service derives the external receive branch (0) or internal change branch (1).

This module does not make the independent BTC-native chain a Bitcoin Mainnet chain and does not make BTC-native ledger balances spendable on Bitcoin Mainnet. External Bitcoin withdrawals continue to require verified Mainnet UTXOs in the official Bitcoin Core wallet and the existing withdrawal reservation/PSBT controls.

## PSBT lifecycle

The existing Bitcoin Core adapter uses `walletcreatefundedpsbt`, `walletprocesspsbt`, and `finalizepsbt`. It verifies exact reserved inputs, destination script and amount, and fee before a finalized raw transaction is persisted. Broadcasting remains separately disabled by default. No live signing or broadcast is enabled by this derivation module.
