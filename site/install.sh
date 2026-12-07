#!/usr/bin/env bash
# OuranaMail macOS & Linux One-Line Installer
# Usage: curl -fsSL https://mail.aicqd.com/install.sh | bash
# Skip auto-start: curl -fsSL https://mail.aicqd.com/install.sh | bash -s -- --no-autostart
set -euo pipefail

NO_AUTOSTART="${OURANAMAIL_NO_AUTOSTART:-0}"
for arg in "$@"; do
  case "$arg" in
    --no-autostart)
      NO_AUTOSTART="1"
      ;;
  esac
done

VERSION="0.1.6"
ZIP_URL="https://mail.aicqd.com/download/ouranamail-v${VERSION}.zip"
CHECKSUMS_URL="https://mail.aicqd.com/download/checksums.txt"
INSTALL_DIR="${OURANAMAIL_INSTALL_DIR:-$HOME/ouranamail}"
TMP_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo ""
echo "=== OuranaMail v${VERSION} Installer (macOS / Linux) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.13+ (recommended: Node 24 LTS) is required."
  echo "macOS: brew install node   |   Linux/All: https://nodejs.org/"
  exit 1
fi

if ! command -v unzip >/dev/null 2>&1; then
  echo "unzip is required to extract OuranaMail. Please install unzip and re-run."
  exit 1
fi

echo "[1/4] Downloading OuranaMail v${VERSION} from mail.aicqd.com..."
curl -fsSL "$ZIP_URL" -o "$TMP_DIR/ouranamail.zip"
curl -fsSL "$CHECKSUMS_URL" -o "$TMP_DIR/checksums.txt"

echo "[2/4] Verifying SHA-256 checksum..."
EXPECTED="$(grep "ouranamail-v${VERSION}\.zip" "$TMP_DIR/checksums.txt" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP_DIR/ouranamail.zip" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
else
  ACTUAL="$(shasum -a 256 "$TMP_DIR/ouranamail.zip" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
fi

if [ -z "$EXPECTED" ] || [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "ERROR: SHA-256 verification failed! Expected: $EXPECTED  Actual: $ACTUAL"
  exit 1
fi
echo "      Checksum verified ($ACTUAL)"

echo "[3/4] Extracting to $INSTALL_DIR (preserving .env and data/)..."
mkdir -p "$TMP_DIR/extracted" "$INSTALL_DIR"
unzip -q "$TMP_DIR/ouranamail.zip" -d "$TMP_DIR/extracted"
INNER_DIR="$(find "$TMP_DIR/extracted" -mindepth 1 -maxdepth 1 -type d | head -n 1)"

# Remove stale build artifacts before copying new source (never touch .env or data/)
rm -rf "$INSTALL_DIR/apps/server/dist" "$INSTALL_DIR/apps/web/dist" "$INSTALL_DIR/.ouranamail-build.json"

cp -R "$INNER_DIR"/. "$INSTALL_DIR"/
chmod +x "$INSTALL_DIR/Start-OuranaMail.command" "$INSTALL_DIR/start-linux.sh" "$INSTALL_DIR/scripts/launch.mjs" "$INSTALL_DIR/scripts/supervisor.mjs"

cd "$INSTALL_DIR"
if [ "$NO_AUTOSTART" = "1" ]; then
  echo "[4/4] Starting OuranaMail in background (auto-start skipped via --no-autostart)..."
  node scripts/launch.mjs restart
else
  echo "[4/4] Enabling background auto-start on login and restarting OuranaMail..."
  node scripts/launch.mjs service install
  node scripts/launch.mjs --no-autostart
fi

if [ "$(uname -s)" = "Darwin" ]; then
  echo "      Next time, double-click: $INSTALL_DIR/Start-OuranaMail.command"
else
  echo "      Next time, run: $INSTALL_DIR/start-linux.sh"
fi
