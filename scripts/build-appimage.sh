#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

RUNTIME_BIN="$ROOT_DIR/scripts/cache/runtime-x86_64"
APPIMAGE_OUT="$ROOT_DIR/CosaNostr-x86_64.AppImage"
WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

if [[ ! -f "$RUNTIME_BIN" ]]; then
  echo "[0/5] Downloading AppImage Type 2 runtime-x86_64..."
  mkdir -p "$(dirname "$RUNTIME_BIN")"
  curl -fL --max-time 60 -o "$RUNTIME_BIN" \
    "https://github.com/AppImage/type2-runtime/releases/latest/download/runtime-x86_64"
  chmod +x "$RUNTIME_BIN"
fi

echo "[1/5] Building frontend dist/ bundle..."
npm run build

echo "[2/5] Preparing AppDir structure..."
APPDIR="$WORKDIR/CosaNostr.AppDir"
mkdir -p "$APPDIR/usr/bin" "$APPDIR/usr/lib/cosanostr" "$APPDIR/usr/share/icons/hicolor/512x512/apps"

echo "[3/5] Bundling standalone Node server & assets..."
node -e '
import("esbuild").then(async ({ build }) => {
  await build({
    entryPoints: ["server.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    external: ["vite"],
    minify: true,
    banner: {
      js: "import { createRequire as __cnCreateRequire } from \"node:module\"; const require = __cnCreateRequire(import.meta.url);"
    },
    outfile: process.argv[1],
  });
});
' "$APPDIR/usr/lib/cosanostr/server.mjs"

cp -r "$ROOT_DIR/dist" "$APPDIR/usr/lib/cosanostr/dist"
cp "$ROOT_DIR/package.json" "$APPDIR/usr/lib/cosanostr/package.json"

NODE_BIN="$(command -v node)"
cp "$NODE_BIN" "$APPDIR/usr/bin/node"
chmod +x "$APPDIR/usr/bin/node"

cp "$ROOT_DIR/public/img/icon-512.png" "$APPDIR/cosanostr.png"
cp "$ROOT_DIR/public/img/icon-512.png" "$APPDIR/.DirIcon"
cp "$ROOT_DIR/public/img/icon-512.png" "$APPDIR/usr/share/icons/hicolor/512x512/apps/cosanostr.png"

cat > "$APPDIR/cosanostr.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Cosa Nostr
GenericName=Decentralized Nostr Client
Comment=Nostr client with NIP-65 Outbox routing, HNS/DNSSEC/DANE/ENS identity, and Encrypted DMs
Exec=AppRun %U
Icon=cosanostr
Terminal=false
Categories=Network;InstantMessaging;Social;
StartupWMClass=CosaNostr
X-AppImage-Name=Cosa Nostr
X-AppImage-Version=1.0.0
EOF

cat > "$APPDIR/AppRun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="$HERE/usr/bin/node"
SERVER_JS="$HERE/usr/lib/cosanostr/server.mjs"

HEADLESS=0
REQUESTED_PORT=""
for arg in "$@"; do
  case "$arg" in
    --headless|--server)
      HEADLESS=1
      ;;
    --port=*)
      REQUESTED_PORT="${arg#--port=}"
      ;;
  esac
done

if [[ -n "$REQUESTED_PORT" ]]; then
  PORT="$REQUESTED_PORT"
else
  PORT="$("$NODE_BIN" -e '
    const net = require("node:net");
    const tryPort = (p) => new Promise((resolve) => {
      const s = net.createServer();
      s.once("error", () => resolve(0));
      s.listen(p, "127.0.0.1", () => {
        const addr = s.address();
        const chosen = typeof addr === "object" && addr ? addr.port : 0;
        s.close(() => resolve(chosen));
      });
    });
    (async () => {
      let p = await tryPort(31415);
      if (!p) p = await tryPort(0);
      console.log(p || 31415);
    })();
  ')"
fi

export NODE_ENV=production
export PORT

SERVER_PID=""
cleanup() {
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

"$NODE_BIN" "$SERVER_JS" --port="$PORT" >/tmp/cosanostr-appimage.log 2>&1 &
SERVER_PID=$!

# Wait for local Express + WebSocket proxy to come up
READY=0
for _ in $(seq 1 50); do
  if "$NODE_BIN" -e "fetch('http://127.0.0.1:${PORT}/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
    READY=1
    break
  fi
  sleep 0.15
done

if [[ "$READY" -ne 1 ]]; then
  echo "Cosa Nostr failed to start on port $PORT. Log:" >&2
  cat /tmp/cosanostr-appimage.log >&2 || true
  exit 1
fi

APP_URL="http://127.0.0.1:${PORT}"

if [[ "$HEADLESS" -eq 1 ]] || [[ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]]; then
  echo "Cosa Nostr running at $APP_URL (headless mode; Ctrl+C to stop)"
  wait "$SERVER_PID"
  exit 0
fi

PROFILE_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/cosanostr/desktop-profile"
mkdir -p "$PROFILE_DIR"

BROWSER_BIN=""
for candidate in chromium chromium-browser google-chrome google-chrome-stable brave-browser microsoft-edge vivaldi; do
  if command -v "$candidate" >/dev/null 2>&1; then
    BROWSER_BIN="$(command -v "$candidate")"
    break
  fi
done

if [[ -n "$BROWSER_BIN" ]]; then
  "$BROWSER_BIN" \
    --app="$APP_URL" \
    --user-data-dir="$PROFILE_DIR" \
    --class=CosaNostr \
    --no-first-run \
    --no-default-browser-check \
    "$@" >/dev/null 2>&1 || true
else
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$APP_URL" >/dev/null 2>&1 &
  fi
  echo "Cosa Nostr opened at $APP_URL (press Ctrl+C to quit)"
  wait "$SERVER_PID"
fi
EOF
chmod +x "$APPDIR/AppRun"

echo "[4/5] Packing SquashFS image..."
mksquashfs "$APPDIR" "$WORKDIR/app.squashfs" \
  -root-owned -noappend -comp gzip -b 262144 >/dev/null

echo "[5/5] Combining Type 2 runtime + SquashFS into $APPIMAGE_OUT..."
cat "$RUNTIME_BIN" "$WORKDIR/app.squashfs" > "$APPIMAGE_OUT"
chmod +x "$APPIMAGE_OUT"
ls -lh "$APPIMAGE_OUT"
