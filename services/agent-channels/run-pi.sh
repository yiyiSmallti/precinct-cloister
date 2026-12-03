#!/usr/bin/env bash
set -Eeuo pipefail
if [[ $# != 4 || ! -t 0 || ! -t 1 ]]; then
  echo 'Usage: run-pi.sh PROFILE CONVERSATION /absolute/path/to/pi /absolute/workdir' >&2; exit 64
fi
profile=$1 conversation=$2 binary=$3 workdir=$4
if [[ ! "$profile" =~ ^[A-Za-z0-9_-]{1,50}$ || ! "$conversation" =~ ^[A-Za-z0-9_.@:-]{1,200}$ ||
      "$binary" != /* || ! -x "$binary" || "$workdir" != /* || ! -d "$workdir" ]]; then exit 64; fi
dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
if active_dir=$(node "$dir/inbox-bridge.mjs" pi) &&
   [[ "$active_dir" != "$dir" && -x "$active_dir/run-pi.sh" ]]; then
  exec "$active_dir/run-pi.sh" "$@"
fi
unset CLOISTER_AGENT_INBOX_MODULE
export CLOISTER_INBOX_PROFILE="$profile" CLOISTER_INBOX_CONVERSATION="$conversation"
cd -- "$workdir"
exec "$binary" --no-session --no-extensions --no-mcp -e "$dir/pi-extension.mjs"
