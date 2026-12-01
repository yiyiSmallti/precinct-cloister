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
worker=$(compose ps -q worker)
driver=$(compose ps -q driver)
runner=$(compose ps -q runner)
docker cp services/project/worker/cloister-cli.mjs "$worker:/usr/local/bin/cloister-cli"
docker cp services/project/worker/cloister-cli.mjs "$worker:/usr/local/bin/git-remote-cloister"
mkdir -p "$temp_dir/internal" "$temp_dir/cmd/c10"
cp -R services/orchestrator/internal/gateway services/orchestrator/internal/tokens "$temp_dir/internal/"
cp e2e/c10/gateway.go "$temp_dir/cmd/c10/main.go"
cp services/orchestrator/go.mod "$temp_dir/go.mod"
arch=$(docker exec "$driver" node -p "process.arch === 'x64' ? 'amd64' : process.arch")
(cd "$temp_dir" && GOOS=linux GOARCH="$arch" CGO_ENABLED=0 go build -o gateway ./cmd/c10)
docker cp "$temp_dir/gateway" "$driver:/tmp/c10-gateway"
docker cp services/project/worker/report-tool.mjs "$worker:/report-tool.mjs"
docker cp e2e/c10/worker.mjs "$worker:/c10-worker.mjs"
docker cp e2e/c10/runner.mjs "$runner:/runner.mjs"
docker exec "$worker" touch /go
docker exec "$runner" touch /go
# Stream only the inputs, even when the daemon is a Colima VM without a host path mount.
COPYFILE_DISABLE=1 tar -czf "$archive" node_modules package.json services/access services/project services/sync services/bothost services/orchestrator/migrations contracts e2e/c10.ts e2e/c10/setup.ts
docker cp "$archive" "$driver:/tmp/work.tgz"
docker exec "$driver" sh -c 'mkdir -p /work; tar --warning=no-unknown-keyword -xzf /tmp/work.tgz -C /work; rm /tmp/work.tgz'
docker exec "$driver" sh -c 'umask 077; mkdir /private; openssl rand -hex 24 > /private/bootstrap'
docker exec "$driver" cat /private/bootstrap | compose exec -T --user git gitea sh -c 'read -r pw; gitea admin user create --username reviewer --email reviewer@c10.invalid --password "$pw" --admin --must-change-password=false >/dev/null'
docker exec "$driver" node e2e/c10.ts
docker cp "$driver:/report/c10.json" "$report_dir/c10.json"
echo "C10 report $report_dir/c10.json"
