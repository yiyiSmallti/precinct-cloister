#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)
if lsof -nP -iTCP:18086 -sTCP:LISTEN >/dev/null; then
  echo 'Access test requires free loopback port 18086' >&2
  exit 1
fi
stage=$(mktemp -d /tmp/cloister-directory.XXXXXXXX)
export PGHOST="$stage/socket" PGPORT=54861
mkdir "$PGHOST"
cleanup(){
  if test -f "$stage/db/postmaster.pid"; then pg_ctl -D "$stage/db" -w stop >/dev/null; fi
  rm -r -- "$stage"
}
trap cleanup EXIT
initdb -D "$stage/db" --auth=trust --no-sync >"$stage/init.log" 2>&1
pg_ctl -D "$stage/db" -l "$stage/postgres.log" -o "-c listen_addresses='' -k $PGHOST -p $PGPORT" -w start >/dev/null
createdb directory_check
node "$here/directory-check.mjs" "$repo"
