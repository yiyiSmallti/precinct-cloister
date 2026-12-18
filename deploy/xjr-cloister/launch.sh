#!/bin/sh
set -eu

service=$1
db_password=$(cat /run/cloister/db-password)
export DATABASE_URL="postgresql://cloister_${service}:${db_password}@postgres:5432/cloister"
unset db_password

case "$service" in
    access)
        CLOISTER_KEK=$(cat /run/cloister/access-kek)
        CLOISTER_ADMIN_TOKEN=$(cat /run/cloister/access-admin-token)
        export CLOISTER_KEK CLOISTER_ADMIN_TOKEN
        ;;
    project|sync|bothost)
        CLOISTER_SERVICE_TOKEN=$(cat /run/cloister/service-token)
        export CLOISTER_SERVICE_TOKEN
        ;;
    *) exit 64 ;;
esac

# The organization's only administrators (member IDs, comma separated); every other account is an ordinary member.
# All services read roles, so all of them get it.
export CLOISTER_ORG_ADMINS=rc001

# The org bot reads and comments on Issues through the internal Project service.
if [ "$service" = bothost ]; then
    export CLOISTER_PROJECT_URL="${CLOISTER_PROJECT_URL:-http://project:8085}"
fi

if [ "$service" = project ]; then
    if [ -n "${GITEA_URL:-}" ]; then
        head -c 1 "$GITEA_READONLY_PAT_FILE" >/dev/null ||
            { echo 'Gitea readonly PAT is not readable' >&2; exit 78; }
    fi
    if [ "${CLOISTER_WEB_LOGIN_PROVIDER:-}" = gitea ]; then
        for credential in "$CLOISTER_WEB_GITEA_CLIENT_ID_FILE" "$CLOISTER_WEB_GITEA_CLIENT_SECRET_FILE" "$CLOISTER_WEB_GITEA_MEMBERS_FILE"; do
            head -c 1 "$credential" >/dev/null || { echo 'Gitea Web OAuth configuration is not readable' >&2; exit 78; }
        done
    fi
fi
if [ -r "/run/cloister/optional.env" ]; then
    set -a
    # shellcheck disable=SC1091
    . /run/cloister/optional.env
    set +a
fi

if [ "$service" = access ] && [ -f /run/cloister/access-gateway ]; then
    CLOISTER_GATEWAY_SECRET=$(cat /run/cloister/access-gateway)
    [ -n "$CLOISTER_GATEWAY_SECRET" ] || exit 78
    export CLOISTER_GATEWAY_SECRET
    export CLOISTER_GATEWAY_URL="https://xjrckj.com:18081/v1/access/org-model"
fi

exec node "services/$service/src/main.ts"
