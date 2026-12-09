#!/bin/sh
# Install the workspace, MCP npm, and MCP acceptance lockfiles before running.
# Usage: sh e2e/browser-enrollment.sh [evidence.json]
set -eu
umask 077
repo=$(cd "$(dirname "$0")/.." && pwd)
mcp="$repo/services/cloister-mcp"
for dep in "$repo/node_modules/pg" "$mcp/npm/node_modules/express" "$mcp/acceptance/node_modules/tough-cookie"; do
  if [ ! -d "$dep" ]; then
    printf 'Missing dependency directory %s. Run npm ci in the corresponding package.\n' "$dep" >&2
    exit 1
  fi
done
pg_bin=${PG_BINDIR:-}
if [ -z "$pg_bin" ]; then
  pg_bin=$(pg_config --bindir 2>/dev/null) || {
    printf 'Set PG_BINDIR to the PostgreSQL binary directory or put pg_config on PATH.\n' >&2
    exit 1
  }
fi
if [ ! -x "$pg_bin/initdb" ] || [ ! -x "$pg_bin/pg_ctl" ]; then
  printf 'Set PG_BINDIR to the directory containing initdb and pg_ctl.\n' >&2
  exit 1
fi
if [ "$(id -u)" -eq 0 ]; then
  printf 'Run as an unprivileged user so PostgreSQL can initialize its temporary cluster.\n' >&2
  exit 1
fi

# Stage MCP exactly as packaged so sibling service imports resolve against its pinned SDK.
stage=$(mktemp -d /tmp/cloister-enrollment.XXXXXXXX)
cleanup() {
  if [ -f "$stage/pg/postmaster.pid" ]; then
    env -i PATH="$PATH" LC_ALL=C "$pg_bin/pg_ctl" -D "$stage/pg" -m immediate -w stop >/dev/null || return 1
  fi
  rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir -p "$stage/services/cloister-mcp" "$stage/services/gitea-mcp"
ln -s "$mcp/npm/node_modules" "$stage/node_modules"
cp "$mcp/"*.mjs "$stage/services/cloister-mcp/"
cp "$repo/services/gitea-mcp/oauth-store.mjs" "$repo/services/gitea-mcp/instance.mjs" "$repo/services/gitea-mcp/site-fingerprint.mjs" "$stage/services/gitea-mcp/"

env -i PATH="$PATH" LC_ALL=C "$pg_bin/initdb" -D "$stage/pg" -A trust -U enrollment --no-locale --encoding=UTF8 >"$stage/initdb.log" 2>&1 || {
  printf 'Temporary PostgreSQL initialization failed.\n' >&2
  exit 1
}
env -i PATH="$PATH" LC_ALL=C "$pg_bin/pg_ctl" -D "$stage/pg" -l "$stage/postgres.log" \
  -o "-k $stage -p 5432 -c listen_addresses='' -c unix_socket_permissions=0700" -w start >/dev/null || {
  if [ -f "$stage/postgres.log" ]; then
    tail -n 20 "$stage/postgres.log" >&2
  fi
  exit 1
}
env -i PATH="$PATH" CLOISTER_INSTANCE_FILE="$repo/deploy/xjr-cloister/instance.json" \
  node "$repo/e2e/browser-enrollment.mjs" "$stage" "$@"
