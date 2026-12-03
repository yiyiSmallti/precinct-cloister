#!/usr/bin/env bash
# Run manually in a terminal against an offline notice fixture.
set -Eeuo pipefail
[[ -t 0 && -t 1 && $# == 1 && -x "$1" ]] || { echo 'Pass the installed Claude CLI absolute path from an interactive terminal.' >&2; exit 64; }
case "$1" in /*) ;; *) exit 64 ;; esac
claude_bin=$1
dir=$(cd -- "$(dirname -- "$0")" && pwd)
root=$(mktemp -d "${TMPDIR:-/tmp}/cloister-claude-qa.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
umask 077
mkdir "$root/profile" "$root/work"
node --input-type=module - "$dir" <<'JS' > "$root/mcp.json"
import {join} from 'node:path';
const dir = process.argv[2];
const env = {CLOISTER_AGENT_INBOX_MODULE:join(dir,'receiver.mjs')};
console.log(JSON.stringify({mcpServers:{
  'cloister-dispatch': {
    command:process.execPath,args:[join(dir,'../claude.mjs')],env
  }
}}));
JS
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL CLOISTER_AGENT_INBOX_MODULE
unset CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY
export CLAUDE_CONFIG_DIR="$root/profile"
cd "$root/work"
"$claude_bin" --strict-mcp-config --mcp-config "$root/mcp.json" --setting-sources "" \
  --tools "" --no-chrome --dangerously-load-development-channels server:cloister-dispatch
