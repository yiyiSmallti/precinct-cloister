#!/usr/bin/env bash
# Run as root on xjrckj. The archive on stdin contains only the listed runtime sources and npm lockfile.
set -Eeuo pipefail
umask 077
root=/srv/cloister/mcp
test -s "$root/secret/oauth-key"
test "$(wc -c <"$root/secret/oauth-key")" -eq 32
install -d -m 0700 "$root/releases" "$root/rollback"
exec 9>"$root/release.lock"
flock 9
stage=$(mktemp -d "$root/releases/.build.XXXXXXXX")
trap 'rm -r -- "$stage"' EXIT
cat > "$stage/source.tar.gz"
tag=$(sha256sum "$stage/source.tar.gz" | cut -c1-20)
mkdir "$stage/src"
tar --no-same-owner -xzf "$stage/source.tar.gz" -C "$stage/src"
docker build -q --target configured --build-arg CLOISTER_INSTANCE_CONFIG=deploy/xjr-cloister/instance.json -f "$stage/src/services/cloister-mcp/Dockerfile" -t "xjr-cloister/mcp:$tag" "$stage/src"
backup=$(mktemp -d "$root/rollback/service.XXXXXXXX")
for file in compose.yaml image.env; do if [[ -e "$root/$file" ]]; then cp -p "$root/$file" "$backup/"; fi; done
compose(){ docker compose --env-file "$root/image.env" -f "$root/compose.yaml" "$@"; }
restore(){
  if [[ -f "$backup/image.env" ]]; then
    cp -p "$backup/image.env" "$backup/compose.yaml" "$root/"
    compose up -d --wait
  elif [[ -f "$root/image.env" && -f "$root/compose.yaml" ]]; then
    compose down
  fi
}
trap restore ERR
install -m 0600 "$stage/src/deploy/xjr-cloister/mcp/compose.yaml" "$root/compose.yaml"
printf 'MCP_IMAGE=%s\nMCP_UID=%s\nMCP_GID=%s\n' "$tag" "$(id -u cloister-mcp)" "$(id -g cloister-mcp)" > "$root/image.env"
compose up -d --wait --wait-timeout 75
mv "$stage/source.tar.gz" "$root/releases/$tag.tar.gz"
trap - ERR
printf 'Cloister MCP image %s, rollback directory %s\n' "$tag" "$backup"
