# Bitcoin Mainnet Android wallet

The Android app opens the official wallet route at:

- Origin: `https://btc-official-web-mainnet.up.railway.app`
- Route: `/wallet`
- Android SDK: 35
- JDK: 17
- Gradle: 8.9

The application still renders the official wallet UI in WebView, but Android wallet key custody and signing are routed through Kotlin native code. Browser users continue to use the browser's existing Web Crypto wallet path.

## Native security boundary

`MainActivity.kt` installs AndroidX `WebMessageListener` for the exact HTTPS origin and only the `/wallet` main-frame route. Messages from subframes, other hosts, non-HTTPS pages, and other paths are rejected. The app does not use `addJavascriptInterface`.

The Android app adds the `BTCMainnetAndroid/1` user-agent marker. If the secure WebMessageListener feature is unavailable, wallet creation, import and sending are disabled in the app instead of silently falling back to browser-held keys.

## Key storage and wallet lifecycle

- `SecureSeedVault.kt` encrypts a 32-byte Ed25519 seed with AES-256-GCM. Its AES key is non-exportable from Android Keystore; encrypted seed data is stored in the app's no-backup private directory.
- `NativeEd25519Signer.kt` derives raw Ed25519 public keys, signs and verifies messages, and derives the native address as `btc` + lowercase hex(SHA-256(raw public key)).
- Native wallet creation generates the seed in Kotlin and stores it in the vault.
- Android backup export encrypts the seed in native code using PBKDF2-HMAC-SHA256 (310,000 iterations) and AES-256-GCM, preserving the existing `btc-wallet-backup-v1` file format.
- Android restore decrypts that backup inside Kotlin. The seed is not returned to JavaScript.
- Seed arrays and derived backup key bytes are cleared after use. This is best-effort in managed memory; it is not a claim that every temporary provider copy can be guaranteed erased.

## V31 transaction format and signing

Authoritative source: `bellaihab192-sudo/BTC`, merge commit `7f6f2ec67f0169f7e48f64cc4b723fa22375edba`, PR #84.

In `node/internal/core/types.go`:
- `Transaction.signingBytes(input)` clones the inputs, clears all signatures, clears public keys for non-selected inputs, clears the transaction ID, then JSON-marshals `{tx, input}`.
- `txID` clears ID, JSON-marshals the transaction and applies SHA-256 twice.
- Native addresses are `btc` + lowercase hex(SHA-256(raw Ed25519 public key)).

Android implementation:
- `V31TransactionCodec.kt` reproduces Go field order, JSON `omitempty`, signing payload and transaction-ID calculation.
- `NativeV31TransactionSigner.kt` signs each input using Ed25519 in the Android process.
- RFC 8032 and fixed transaction serialization/signature/ID vectors are included in unit tests.

## User approval and current broadcast gate

Before a message or transaction signature:
1. The native Android dialog displays the message or transaction details.
2. The user must explicitly approve.
3. Android BiometricPrompt requires a strong biometric, or device credential on supported Android versions.
4. Only the signature/public data or signed transaction is returned to the wallet page; the seed is never returned.

Before transaction review, Android fetches `/api/v1/network/identity` and requires the exact V31 BTC identity, `mainnet_active`, a valid genesis hash, and at least one active and synchronized peer. Android then fetches `/api/v1/wallet/balance` itself over HTTPS from the fixed official wallet origin; it does not accept a UTXO list or input total supplied by JavaScript. `MainnetUtxoVerifier.kt` checks the exact V31 network ID (`btc-mainnet-v10`), wallet address, live response status, every outpoint, ownership, native asset ID, positive value, reserve tags, duplicate inputs, pending/reserved exclusion through `spendable_utxos`, 100-block coinbase maturity, output totals and the fee derived from node-reported input values. The native dialog displays the node height and computed fee before biometric approval.

This is authenticated HTTPS node/API data, not a cryptographic UTXO inclusion proof. A compromised or misconfigured official API could still lie; production hardening should add independently verifiable state proofs or a separately operated trusted node endpoint. A transaction may also become stale after review, so the consensus node must revalidate all inputs when submitted.

**Broadcast remains disabled.** Android can now produce a native signature only after the native UTXO checks, explicit Android confirmation and device authentication. The wallet page still does not submit that signed transaction to `/tx`; no live send is enabled by this integration.

## Build and release

Debug APK build:

```bash
cd android
gradle assembleDebug
```

Expected output: `android/app/build/outputs/apk/debug/app-debug.apk`.

A debug APK is for installation/testing only. A Play Store release requires a separately managed release keystore. No release signing key is stored in this repository.

## Remaining release gates

- Android CI must pass for the native bridge and biometric integration.
- Test wallet creation, restore, backup round-trip, login proof and transaction signing on the target physical Android phone.
- Verify the generated signatures and native UTXO review against a live V31 node, including stale/spent-input races and cross-language vectors.
- Review lifecycle interruption, biometric cancellation, seed handling and backup recovery.
- Keep transaction broadcast disabled until all gates pass.


Current native transaction-signing scope is deliberately limited to ordinary native-BTC transfers with no AMM or liquidity metadata. The Android wallet UI reports the locally generated TXID but does not submit the signed transaction to `/tx`.

The native signing bridge rejects AMM, liquidity-pool, LP-token and other non-standard transaction metadata; those flows require a separate native review and are not signed by this release candidate.

Native wallet creation and backup restoration also require a separate Android confirmation dialog before any seed is generated or imported into the Keystore vault.


Current safety gate: `sign_transaction` requires a native HTTPS fetch and complete Mainnet UTXO verification before showing the Android approval dialog. The feature remains a release candidate until CI, live-node integration and physical-device checks pass. Broadcast remains disabled.

## External Bitcoin Mainnet address compatibility (BIP84)

The Android wallet now derives a separate native SegWit Bitcoin Mainnet receive address using BIP32/secp256k1 and the BIP84 path `m/84'/0'/0'/0/0`. It derives this key deterministically from the existing 32-byte wallet seed, so an existing Android backup continues to recover the same V31 identity and the same external Bitcoin address.

The existing V31 Ed25519 public key, `btc...` address, signing format, transaction history, and V31 ledger are unchanged. The new `bc1q...` address is a distinct Bitcoin Core Mainnet key/address; it does not transfer, mirror, or re-label any V31 balance or reserve UTXO. Both addresses are displayed separately in the Android wallet.

This is address derivation only. The Bitcoin Core deposit watcher, confirmation/reorg accounting, and external balance display must be integrated and verified separately before the external address is advertised as a monitored exchange deposit address. No funds are moved and no transaction is broadcast by this change.

A published BIP84 test vector (mnemonic `abandon` repeated 11 times followed by `about`, passphrase `TREZOR`) verifies the derived first receiving address `bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu`.
