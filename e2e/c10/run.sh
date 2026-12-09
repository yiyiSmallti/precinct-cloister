#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
project="c10-$(openssl rand -hex 6)"
report_dir="${C10_REPORT:-e2e/report}"
mkdir -p "$report_dir"
compose() {
  if docker compose version >/dev/null 2>&1; then docker compose -p "$project" -f e2e/c10/compose.yaml "$@"
  else docker-compose -p "$project" -f e2e/c10/compose.yaml "$@"; fi
}
temp_dir=$(mktemp -d)
archive="$temp_dir/work.tgz"
cleanup(){ rm -rf "$temp_dir"; compose down -v --remove-orphans >/dev/null; }
trap cleanup EXIT
compose up -d --wait
driver=$(compose ps -q driver)
runner=$(compose ps -q runner)
docker cp e2e/c10/runner.mjs "$runner:/runner.mjs"
docker exec "$runner" touch /go
# Stream only the inputs, even when the daemon is a Colima VM without a host path mount.
COPYFILE_DISABLE=1 tar -czf "$archive" node_modules package.json services/access services/project services/gitea-mcp/instance.mjs services/sync services/bothost services/orchestrator/migrations contracts e2e/c10.ts e2e/c10/setup.ts
docker cp "$archive" "$driver:/tmp/work.tgz"
docker exec "$driver" sh -c 'mkdir -p /work; tar --warning=no-unknown-keyword -xzf /tmp/work.tgz -C /work; rm /tmp/work.tgz'
docker exec "$driver" sh -c 'umask 077; mkdir /private; openssl rand -hex 24 > /private/bootstrap'
docker exec "$driver" cat /private/bootstrap | compose exec -T --user git gitea sh -c 'read -r pw; gitea admin user create --username reviewer --email reviewer@c10.invalid --password "$pw" --admin --must-change-password=false >/dev/null'
docker exec "$driver" node e2e/c10.ts
docker cp "$driver:/report/c10.json" "$report_dir/c10.json"
echo "C10 report $report_dir/c10.json"
