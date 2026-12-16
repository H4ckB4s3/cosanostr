#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

APK_OUT="$ROOT_DIR/CosaNostr-debug.apk"
KEYSTORE="$ROOT_DIR/android/debug.keystore"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

if [[ ! -f "$APK_OUT" ]]; then
  echo "Base APK not found at $APK_OUT" >&2
  exit 1
fi

echo "[1/5] Building production web bundle..."
npm run build

echo "[2/5] Syncing dist/* into android/app/src/main/assets/www/..."
rm -rf "$ROOT_DIR/android/app/src/main/assets/www"
mkdir -p "$ROOT_DIR/android/app/src/main/assets/www"
cp -r "$ROOT_DIR/dist/"* "$ROOT_DIR/android/app/src/main/assets/www/"

echo "[3/5] Updating assets/www inside APK..."
cp "$APK_OUT" "$WORKDIR/unsigned.apk"
zip -q -d "$WORKDIR/unsigned.apk" "assets/www/*" "META-INF/*.SF" "META-INF/*.RSA" "META-INF/*.DSA" "META-INF/MANIFEST.MF" 2>/dev/null || true

mkdir -p "$WORKDIR/pkg/assets/www"
cp -r "$ROOT_DIR/dist/"* "$WORKDIR/pkg/assets/www/"

(
  cd "$WORKDIR/pkg"
  # Store already-compressed binary media uncompressed (-0) and deflate text/js/css
  find assets/www -type f \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.webp' -o -iname '*.woff2' \) -print0 | xargs -0 -r zip -q -0 "$WORKDIR/unsigned.apk"
  find assets/www -type f ! \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.webp' -o -iname '*.woff2' \) -print0 | xargs -0 -r zip -q "$WORKDIR/unsigned.apk"
)

echo "[4/5] Aligning APK with zipalign..."
zipalign -p -f 4 "$WORKDIR/unsigned.apk" "$WORKDIR/aligned.apk"

if [[ ! -f "$KEYSTORE" ]]; then
  echo "Generating Android debug keystore at $KEYSTORE..."
  keytool -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass android \
    -alias androiddebugkey \
    -keypass android \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10950 \
    -dname "CN=Android Debug,O=Android,C=US" >/dev/null 2>&1
fi

echo "[5/5] Signing and verifying APK..."
apksigner sign \
  --ks "$KEYSTORE" \
  --ks-key-alias androiddebugkey \
  --ks-pass pass:android \
  --key-pass pass:android \
  --v1-signing-enabled true \
  --v2-signing-enabled true \
  --v3-signing-enabled true \
  --out "$APK_OUT" \
  "$WORKDIR/aligned.apk"

rm -f "$APK_OUT.idsig"
mkdir -p "$ROOT_DIR/android/app/build/outputs/apk/debug"
cp "$APK_OUT" "$ROOT_DIR/android/app/build/outputs/apk/debug/app-debug.apk"

zipalign -c -v 4 "$APK_OUT" >/dev/null
apksigner verify --verbose --print-certs "$APK_OUT"
ls -lh "$APK_OUT"
