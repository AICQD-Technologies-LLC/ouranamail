#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[OuranaMail] Node.js was not found on your system."
  echo "Install Node.js 24 LTS from https://nodejs.org/ or your package manager, then re-run ./start-linux.sh"
  echo ""
  exit 1
fi

exec node scripts/launch.mjs "$@"
