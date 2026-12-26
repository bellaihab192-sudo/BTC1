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
