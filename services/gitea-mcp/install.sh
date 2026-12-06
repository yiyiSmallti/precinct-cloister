#!/bin/sh
set -eu
cd "$(dirname "$0")"
npm ci --prefix npm --workspaces=false --ignore-scripts --no-audit --no-fund
if [ ! -e node_modules ]; then ln -s npm/node_modules node_modules; fi
