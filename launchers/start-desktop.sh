#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
echo "Starting Universal File & Creator Studio Desktop Server..."
node platform/desktop/server.mjs "$@"
