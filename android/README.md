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
