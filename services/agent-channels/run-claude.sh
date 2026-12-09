#!/usr/bin/env bash
set -Eeuo pipefail
if [[ $# != 4 || ! -t 0 || ! -t 1 ]]; then
  echo 'Usage: run-claude.sh PROFILE CONVERSATION /absolute/path/to/claude /absolute/workdir' >&2; exit 64
fi
profile=$1 conversation=$2 binary=$3 workdir=$4
if [[ ! "$profile" =~ ^[A-Za-z0-9_-]{1,50}$ || ! "$conversation" =~ ^[A-Za-z0-9_.@:-]{1,200}$ ||
      "$binary" != /* || ! -x "$binary" || "$workdir" != /* || ! -d "$workdir" ]]; then exit 64; fi
dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
if active_dir=$(node "$dir/inbox-bridge.mjs" claude) &&
   [[ "$active_dir" != "$dir" && -x "$active_dir/run-claude.sh" ]]; then
  exec "$active_dir/run-claude.sh" "$@"
fi
umask 077
root=$(mktemp -d "${TMPDIR:-/tmp}/cloister-claude-channel.XXXXXXXX")
trap 'rm -rf -- "$root"' EXIT
mkdir "$root/profile"
unset CLOISTER_AGENT_INBOX_MODULE
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL
unset CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY
export CLOISTER_INBOX_PROFILE="$profile" CLOISTER_INBOX_CONVERSATION="$conversation"
export CLAUDE_CONFIG_DIR="$root/profile" CLOISTER_CLAUDE_GATE="$root/claimed"
node --input-type=module - "$dir" "$root" <<'JS'
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
const [, , dir, root] = process.argv;
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const {CLOISTER_INBOX_PROFILE,CLOISTER_INBOX_CONVERSATION,CLOISTER_CLAUDE_GATE} = process.env;
const instanceFile = process.env.CLOISTER_INSTANCE_FILE;
const write = (name, data) => writeFileSync(join(root,name),JSON.stringify(data),{mode:0o600,flag:'wx'});
write('mcp.json',{mcpServers:{'cloister-dispatch':{
  command:process.execPath, args:[join(dir,'claude.mjs')],
  env:{CLOISTER_INBOX_PROFILE,CLOISTER_INBOX_CONVERSATION,CLOISTER_CLAUDE_GATE,
    ...(instanceFile && {CLOISTER_INSTANCE_FILE:instanceFile})}
}}});
write('settings.json',{hooks:{PreToolUse:[{matcher:'*',hooks:[{
  type:'command',
  command:[process.execPath,join(dir,'claude-gate.mjs'),CLOISTER_CLAUDE_GATE].map(quote).join(' ')
}]}]}});
JS
cd -- "$workdir"
"$binary" --strict-mcp-config --mcp-config "$root/mcp.json" --setting-sources "" \
  --settings "$root/settings.json" --permission-mode default --no-chrome \
  --dangerously-load-development-channels server:cloister-dispatch
