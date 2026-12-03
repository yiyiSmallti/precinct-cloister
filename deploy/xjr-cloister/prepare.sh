#!/usr/bin/env bash
set -Eeuo pipefail
set +x
umask 077

root=/srv/cloister
secrets=$root/secrets
compose=(docker compose -f "$root/compose.yaml")
install -d -m 0700 "$secrets" "$root/data" "$root/rollback" "$root/releases"
if [[ ! -d "$root/data/postgres" ]]; then
    install -d -m 0700 "$root/data/postgres"
fi
install -d -o 1000 -g 1000 -m 0700 "$root/data/blobs"

hex_secret() {
    if [[ ! -s "$secrets/$1" ]]; then
        openssl rand -hex 32 > "$secrets/$1"
    fi
}

base64_secret() {
    if [[ ! -s "$secrets/$1" ]]; then
        openssl rand -base64 32 > "$secrets/$1"
    fi
}

keypair() {
    local kind=$1
    if [[ ! -s "$secrets/$kind-private.pem" ]]; then
        openssl genpkey -algorithm ED25519 -out "$secrets/$kind-private.pem"
    fi
    if [[ ! -s "$secrets/$kind-public.pem" ]]; then
        openssl pkey -in "$secrets/$kind-private.pem" -pubout -out "$secrets/$kind-public.pem"
    fi
}

if [[ ! -s "$secrets/postgres-password" && -n "$(ls -A "$root/data/postgres")" ]]; then
    echo 'Existing PostgreSQL data requires its original bootstrap credential' >&2
    exit 1
fi
hex_secret postgres-password
"${compose[@]}" up -d --no-recreate --wait --wait-timeout 120 postgres

psql_local() {
    "${compose[@]}" exec -T --user postgres postgres psql -X -q -v ON_ERROR_STOP=1 -U cloister_bootstrap -d cloister "$@"
}
psql_local <<'SQL'
DO $setup$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'cloister_app') THEN
        CREATE ROLE cloister_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
    END IF;
END $setup$;
ALTER DATABASE cloister OWNER TO cloister_app;
REVOKE CONNECT ON DATABASE cloister FROM PUBLIC;
GRANT CONNECT ON DATABASE cloister TO cloister_app;
SQL

for svc in access project sync bothost orchestrator; do
    role=cloister_$svc
    credential="db-$svc-password"
    # All services use the shared migration owner, but authenticate as distinct logins.
    psql_local -v account="$role" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION', :'account')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'account') \gexec
GRANT cloister_app TO :"account";
ALTER ROLE :"account" IN DATABASE cloister SET role = 'cloister_app';
SQL
    hex_secret "$credential"
    { cat "$secrets/$credential"; cat "$secrets/$credential"; } | psql_local -c "\\password $role" >/dev/null
    chown root:1000 "$secrets/$credential"
    chmod 0640 "$secrets/$credential"
done

hex_secret access-admin-token
hex_secret service-token
base64_secret access-kek
base64_secret gitea-token-key
keypair org
keypair business

# The secret directory is root-only on the host. Containers see only their bind-mounted files.
for file in access-admin-token access-kek service-token gitea-token-key org-private.pem org-public.pem business-public.pem; do
    chown root:1000 "$secrets/$file"
    chmod 0640 "$secrets/$file"
done
chmod 0600 "$secrets/postgres-password" "$secrets/business-private.pem"
printf '%s\n' 'Cloister service credentials and database logins are ready'
