#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[OuranaMail] Node.js was not found on your Mac."
  echo "Install Node.js 24 LTS via Homebrew (brew install node) or from https://nodejs.org/"
  echo ""
  read -r -p "Press Enter to close..."
  exit 1
fi

exec node scripts/launch.mjs "$@"
