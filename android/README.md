# Bitcoin Mainnet Android app

This Android application opens the official Bitcoin Mainnet wallet route on the live BTC1 web service.

- Verified Railway service origin: https://btc-official-web-mainnet.up.railway.app/
- Launches directly at `/wallet`, where the official native-network BTC wallet UI is available.
- The wallet page creates/restores its own local wallet and communicates with the Mainnet node through the official backend.
- The Android package is currently a WebView-based client, not a fully native wallet implementation. Wallet cryptography currently runs in the wallet page's Web Crypto context; Android Keystore-backed signing has not yet been implemented.
- Blocks mixed content and cleartext HTTP, restricts in-app navigation to the verified HTTPS origin, and opens external wallet links outside the WebView.
- Does not inject a JavaScript bridge or send private keys to the server by design.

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

This is a storage primitive, not a complete wallet integration. The current WebView wallet does not yet call this class. Native derivation, transaction signing, PSBT signing, biometric/device-auth policy, and physical-device verification remain outstanding. No signing or broadcast is enabled by this change.


## Native Ed25519 engine milestone

- Added `NativeEd25519Signer.kt`, a device-process Ed25519 primitive using Bouncy Castle's lightweight API.
- The primitive accepts a 32-byte seed, derives the 32-byte raw public key, signs caller-supplied bytes, verifies 64-byte signatures, and derives the existing `btc` + SHA-256(public key) address format.
- Added RFC 8032 known-answer tests plus tampered-message/signature rejection tests.
- The signer does not persist seeds and does not expose private key bytes. The caller must load seed material from `SecureSeedVault` and clear it after use.
- This is not yet connected to the wallet WebView, does not yet replace Web Crypto, and does not authorize sending or broadcasting transactions.

## Native-chain signing compatibility checkpoint

The current native BTC wallet code in `wallet.html` creates/imports an Ed25519 keypair with Web Crypto. Its native transaction signature payload is the UTF-8 encoding of `JSON.stringify({tx: unsigned, input: i})`, and each input is signed independently. The address is `btc` followed by the SHA-256 digest of the raw Ed25519 public key. This is the independent BTC network's current wallet format; it must not be replaced with Bitcoin Mainnet's secp256k1/PSBT format.

The Android Keystore vault is currently a standalone storage primitive and is **not yet connected** to the WebView key lifecycle. The wallet page still holds its active signing key in Web Crypto memory. Do not claim Android hardware-backed key custody until an origin-restricted native bridge is implemented and the create/import/restore/sign flows use it.

The Android CI workflow now launches an API 35 emulator and runs `connectedDebugAndroidTest` against the vault tests before building the debug APK. This tests storage behavior on an emulator; it is not a real-money transaction test and does not authorize transaction broadcast.
