#!/usr/bin/env bash
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:$PATH"
cd "$(dirname "$0")/.."

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: Node.js (>= 20) was not found in PATH."
  echo "Install Node.js from https://nodejs.org or via Homebrew (brew install node)."
  read -p "Press Enter to exit..."
  exit 1
fi

(
  for _ in $(seq 1 20); do
    if curl -sf "http://127.0.0.1:4173/api/health" >/dev/null 2>&1; then
      open "http://127.0.0.1:4173"
      exit 0
    fi
    sleep 0.25
  done
  open "http://127.0.0.1:4173"
) &

node platform/desktop/server.mjs
read -p "Server stopped. Press Enter to close..."
