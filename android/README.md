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

For transaction review, recipients, amounts, change outputs and the wallet-reported fee are displayed. The fee arithmetic is checked against the wallet-provided input/output totals, but those input totals are not independently authenticated by the native signer.

**The Android native-wallet path does not broadcast signed transactions.** It can produce a locally signed transaction after approval, but the page deliberately stops before submitting it to the node. No real-money send is enabled by this integration.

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
- Verify the generated signatures against a live V31 node verifier and independently generated cross-language vectors.
- Review lifecycle interruption, biometric cancellation, seed handling and backup recovery.
- Keep transaction broadcast disabled until all gates pass.


Current native transaction-signing scope is deliberately limited to ordinary native-BTC transfers with no AMM or liquidity metadata. The Android wallet UI reports the locally generated TXID but does not submit the signed transaction to `/tx`.

The native signing bridge rejects AMM, liquidity-pool, LP-token and other non-standard transaction metadata; those flows require a separate native review and are not signed by this release candidate.

Native wallet creation and backup restoration also require a separate Android confirmation dialog before any seed is generated or imported into the Keystore vault.


Current safety gate: `sign_transaction` is intentionally rejected in the Android bridge until native Mainnet UTXO ownership/value/fee verification is implemented and tested against the live V31 node. The Ed25519 and V31 signing primitives remain available to unit tests only; they are not exposed as a production signing capability.