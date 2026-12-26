# Bitcoin Mainnet Android app

This Android application opens the official Bitcoin Mainnet wallet route on the live BTC1 web service.

- Verified Railway service origin: https://btc-official-web-mainnet.up.railway.app/
- Launches directly at `/wallet`.
- The Android package is currently a WebView-based client; the native wallet engine is being integrated incrementally.
- Blocks mixed content and cleartext HTTP, restricts in-app navigation to the verified HTTPS origin, and opens external wallet links outside the WebView.
- No JavaScript signing bridge is enabled yet. Do not treat the app as a completed native wallet.

Build a debug APK with Android SDK 35 and JDK 17:

```bash
cd android
gradle assembleDebug
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk`.

The debug APK is for direct installation/testing. A Play Store release requires a separately managed release keystore and signing process; no signing key is stored in this repository.

## Local encrypted seed vault foundation

`SecureSeedVault.kt` adds an Android Keystore-backed AES-256-GCM storage primitive:
- The AES key is generated in Android Keystore and is not exported by this class.
- Seed bytes are encrypted before being written to the app's no-backup private directory.
- The vault rejects accidental replacement of an existing wallet unless the caller explicitly opts in.
- Decryption returns seed bytes only to the calling process; callers must clear the byte array after use.
- Deletion removes both the encrypted file and its Keystore key and must only follow explicit user confirmation.

This is a storage primitive, not a complete wallet integration. The current WebView wallet does not yet call this class. Do not claim Android key custody until create/import/restore/sign flows use an origin-restricted native interface and have passed device tests.

## Native Ed25519 engine

- `NativeEd25519Signer.kt` uses Bouncy Castle's lightweight API to derive the 32-byte raw public key, sign bytes, verify signatures, and derive the existing `btc` + SHA-256(public key) address.
- RFC 8032 known-answer tests cover the Ed25519 primitive.
- The signer does not persist seeds or expose private key bytes. Its caller must load seed material from `SecureSeedVault` and clear it after use.

## V31 transaction compatibility

The authoritative V31 source is `bellaihab192-sudo/BTC` merge commit `7f6f2ec67f0169f7e48f64cc4b723fa22375edba`, PR #84 (merged). In `node/internal/core/types.go`:
- `Transaction.signingBytes(input)` copies the transaction, clears every input signature, clears public keys on non-selected inputs, clears transaction ID, and JSON-marshals `{tx, input}`.
- `txID` clears ID, JSON-marshals the transaction, then applies SHA-256 twice.
- Addresses are `btc` + lowercase hex(SHA-256(raw Ed25519 public key)).

Added:
- `V31TransactionCodec.kt` to reproduce Go struct field order, JSON `omitempty` behavior, per-input signing bytes, and transaction IDs.
- `NativeV31TransactionSigner.kt` to sign each input in-process with Ed25519 and calculate the V31 transaction ID.
- Fixed compatibility tests for the V31 signing-byte payload, transaction ID, and native Ed25519 signature.

**Important:** these codec and signer classes are not yet connected to `MainActivity`, `SecureSeedVault`, or the wallet page. The WebView still owns its current Web Crypto key lifecycle. No signing bridge, automatic signing, transaction broadcast, or real-money sending is enabled by these classes alone. Next integration work must add explicit native confirmation UI, strict trusted-origin messaging, secure create/import/restore, seed zeroization, and physical-device tests before any broadcast can be considered.


## Native Android wallet bridge integration milestone

The Android app now installs an AndroidX WebMessageListener restricted to the exact HTTPS origin `https://btc-official-web-mainnet.up.railway.app` and rejects messages from subframes or any other origin. It does not use `addJavascriptInterface`.

The wallet page uses this bridge in the Android app for:
- Native wallet creation and restore into the encrypted Android Keystore vault.
- Deriving the public address and key without returning the seed to JavaScript.
- Native encrypted backup export in the existing `btc-wallet-backup-v1` format.
- Login and deposit-address proof signatures after an Android-native confirmation and device biometric/device-credential authentication.
- V31 transaction signing after an Android-native review of recipients, amounts, change outputs and the wallet-reported fee.

The browser version continues to use its existing Web Crypto flow. The Android app identifies itself with a dedicated user-agent marker and refuses wallet creation/import if the secure WebMessageListener feature is unavailable.

**Broadcast remains disabled in the Android native-wallet path.** A transaction can be reviewed and signed locally after explicit confirmation, but the page intentionally does not submit the signed transaction to the node. This gate remains until physical-device testing and an independent V31 end-to-end verification pass. The fee shown in the native review is derived from wallet-provided UTXO data and is labelled as not independently verified by the signing bridge.

Native message and transaction signatures require Android BiometricPrompt authentication (strong biometric, or device credential on supported Android versions). If the device has no supported secure authenticator enrolled, signing is refused.

Still outstanding before any real-money release:
- Complete Android CI for this integration and resolve all compiler/test failures.
- Test create, restore, backup round-trip, login proof and transaction signing on the target physical phone.
- Validate native signatures against a live V31 node verifier and independently generated cross-language vectors.
- Complete review of seed zeroization, activity lifecycle, backup recovery and app-release signing.
- Keep broadcast disabled until all of the above pass.
