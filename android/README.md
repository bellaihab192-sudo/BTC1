# Bitcoin Mainnet Android app

This is a lightweight Android WebView shell for the official BTC1 Mainnet web application.

- Loads only the verified Railway origin: https://btc-official-web-mainnet.up.railway.app/
- Keeps JavaScript and DOM storage enabled for the web wallet UI.
- Blocks mixed content and cleartext HTTP.
- Does not inject a JavaScript bridge, store seed phrases, or access private keys.
- Opens external wallet/deep links outside the WebView so the wallet app can handle them.
- Supports the web app's file picker for token/logo uploads.

Build a debug APK with Android SDK 35 and JDK 17:

```bash
cd android
gradle assembleDebug
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk`.

The debug APK is suitable for direct installation/testing. A Play Store release requires a separately managed release keystore and signing process; no signing key is stored in this repository.
