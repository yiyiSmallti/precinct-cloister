#!/bin/sh
set -eu
# Resolve the operator-selected file before changing directories.
if [ -n "${CLOISTER_INSTANCE_FILE:-}" ]; then
    node --input-type=module - "$0" <<'JS'
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const installer = pathToFileURL(resolve(process.argv[2]));
const { instance } = await import(new URL('./instance.mjs', installer));
instance();
JS
fi
cd "$(dirname "$0")"
npm ci --prefix npm --workspaces=false --ignore-scripts --no-audit --no-fund
if [ ! -e node_modules ]; then ln -s npm/node_modules node_modules; fi
