#!/bin/sh
# Use the service's pinned SDK and the workspace's Project/Access dependencies.
set -eu
umask 077
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
stage=$(mktemp -d /tmp/cloister-auth-acceptance.XXXXXXXX)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/services/cloister-mcp" "$stage/services/gitea-mcp"
ln -s "$repo/node_modules" "$stage/node_modules"
ln -s "$repo/e2e" "$stage/e2e"
ln -s "$here/npm/node_modules" "$stage/services/node_modules"
cp "$here"/*.mjs "$stage/services/cloister-mcp/"
cp "$repo/services/gitea-mcp/oauth-store.mjs" "$repo/services/gitea-mcp/instance.mjs" "$repo/services/gitea-mcp/site-fingerprint.mjs" "$stage/services/gitea-mcp/"
CLOISTER_INSTANCE_FILE="${CLOISTER_INSTANCE_FILE:-$repo/deploy/xjr-cloister/instance.json}" \
  node "$stage/services/cloister-mcp/auth-acceptance.mjs"
