#!/bin/sh
# Builds a minimal sandbox root filesystem for e2e from the host's Node: node + its shared libraries +
# the test runner and the stand-in daily engine. Stands in for the real sandbox image (Node + dsh + bundle + runner, SPEC 3.4) where no
# registry is reachable. Usage: build-rootfs.sh <out-dir>
set -eu
out="$1"
here="$(cd "$(dirname "$0")" && pwd)"
node="$(readlink -f "$(command -v node)")"
rm -rf "$out"
mkdir -p "$out/usr/local/bin" "$out/opt/cloister" "$out/etc" "$out/workspace" "$out/home/dsh" "$out/tmp" "$out/proc" "$out/dev" "$out/sys" "$out/run"
cp "$node" "$out/usr/local/bin/node"
for lib in $(ldd "$node" | grep -o '/[^ ]*'); do
  mkdir -p "$out$(dirname "$lib")"
  cp -L "$lib" "$out$lib"
done
cp "$here/runner.js" "$out/opt/cloister/runner.js"
cp "$here/daily-engine.js" "$out/opt/cloister/daily-engine.js"
printf 'root:x:0:0:root:/root:/sbin/nologin\ndsh:x:1000:1000:dsh:/home/dsh:/sbin/nologin\n' > "$out/etc/passwd"
printf 'root:x:0:\ndsh:x:1000:\n' > "$out/etc/group"
echo "$out"
