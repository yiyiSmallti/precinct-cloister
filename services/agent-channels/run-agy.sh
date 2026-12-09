#!/usr/bin/env bash
set -Eeuo pipefail
if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo 'Usage: run-agy.sh PROFILE CONVERSATION [PROJECT_ID]' >&2; exit 64
fi
profile=$1 conversation=$2 project_id=${3:-${ANTIGRAVITY_PROJECT_ID:-}}
if [[ ! "$profile" =~ ^[A-Za-z0-9_-]{1,50}$ || ! "$conversation" =~ ^[A-Za-z0-9_.@:-]{1,200}$ ]]; then
  exit 64
fi
dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
if active_dir=$(node "$dir/inbox-bridge.mjs" agy) &&
   [[ "$active_dir" != "$dir" && -x "$active_dir/run-agy.sh" ]]; then
  exec "$active_dir/run-agy.sh" "$@"
fi
unset CLOISTER_AGENT_INBOX_MODULE
export CLOISTER_INBOX_PROFILE="$profile" CLOISTER_INBOX_CONVERSATION="$conversation"
if [[ -n "$project_id" ]]; then
  export CLOISTER_AGY_PROJECT_ID="$project_id"
fi
exec node "$dir/agy.mjs" --channel
