# Cosa Nostr — Native Android APK (Phone & Tablet)

Pure-Kotlin standalone Android app (`social.cosanostr`) bundling the React frontend inside `assets/www/` with native Android bridges for:

- **Hardware Keystore Vault**: `EncryptedSharedPreferences` backed by Android `MasterKey` (`AES256_GCM`).
- **Native HNS / DNS / DNSSEC / DANE / ENS Engine**: Direct UDP/TCP DNS queries (supporting custom `IP:port` such as `127.0.0.1:5350`), NIP-05 lookup with DANE TLSA pinning, and pure-Kotlin Keccak-256 ENS resolution via `NativeDnsEngine.kt` + `OkHttp` WebSockets.
- **Background Relay Notifications**: `NostrRelayService` foreground service with canonical NIP-01 SHA-256 event verification.
- **Phone & Tablet UX**: Responsive tablet split-pane DMs, safe-area padding, hardware Back button navigation, Android Share sheet, haptics, QR scanner camera permission, and external `nostrconnect://` / `lightning:` intents.

## Build Debug APK

```bash
npm run build
rm -rf android/app/src/main/assets/www
mkdir -p android/app/src/main/assets/www
cp -r dist/* android/app/src/main/assets/www/
gradle -p android assembleDebug --console=plain
```

The signed debug APK is generated at `android/app/build/outputs/apk/debug/app-debug.apk`.
