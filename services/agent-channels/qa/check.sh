#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
node qa/check-claude.mjs
node qa/check-bridge.mjs
python3 -B qa/check-pi.py
