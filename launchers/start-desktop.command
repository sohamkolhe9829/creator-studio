#!/usr/bin/env bash
cd "$(dirname "$0")/.."
(sleep 1 && open "http://127.0.0.1:4173") &
node platform/desktop/server.mjs
