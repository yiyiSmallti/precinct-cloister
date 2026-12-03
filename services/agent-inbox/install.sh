#!/bin/sh
set -eu
cd "$(dirname "$0")"
npm ci --prefix npm --workspaces=false --ignore-scripts --no-audit --no-fund
if [ ! -e node_modules ]; then ln -s npm/node_modules node_modules; fi
mkdir -p bin
if [ "$(uname -s)" = Darwin ] && { [ ! -x bin/keychain ] || [ keychain.swift -nt bin/keychain ]; }; then
  xcrun swiftc -O keychain.swift -framework Security -o bin/keychain
fi
