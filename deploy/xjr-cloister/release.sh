#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

root=/srv/cloister
selected=("$@")
if (( ${#selected[@]} == 0 )); then
    selected=(access project sync bothost)
fi
for service in "${selected[@]}"; do
    case "$service" in access|project|sync|bothost) ;; *) echo "Invalid service: $service" >&2; exit 64 ;; esac
done

install -d -m 0700 "$root/releases" "$root/rollback"
staging=$(mktemp -d "$root/releases/.incoming.XXXXXXXX")
trap 'rm -rf -- "$staging"' EXIT
cat > "$staging/source.tar.gz"
hash=$(sha256sum "$staging/source.tar.gz" | cut -c1-20)
install -d "$staging/source"
tar --exclude='._*' --exclude='*/._*' -xzf "$staging/source.tar.gz" -C "$staging/source"
dist="$staging/source/deploy/xjr-cloister"

# Serialize releases so a slower, older build cannot override a later rollout.
exec 9>"$root/release.lock"
flock 9

# Each image gets the exact source archive's ID, including current uncommitted project changes.
# The first switch on a release-managed site needs a verified, member-aware
# rollback image. The legacy per-service path does not establish that receipt.
if [[ -f "$root/update/config.json" && -f "$staging/source/services/access/migrations/010_member_admission.sql" ]] &&
    grep -Eq '^[[:space:]]+CLOISTER_WEB_LOGIN_PROVIDER: "?gitea"?[[:space:]]*$' "$dist/compose.yaml"; then
    if [[ " ${selected[*]} " == *" project "* ]]; then
        ready=$(docker exec --user postgres xjr-cloister-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U cloister_bootstrap -d cloister \
            -c "SELECT to_regclass('member_admission_baseline') IS NOT NULL")
        if [[ "$ready" == t ]]; then
            ready=$(docker exec --user postgres xjr-cloister-postgres-1 psql -XAt -v ON_ERROR_STOP=1 -U cloister_bootstrap -d cloister \
                -c "SELECT EXISTS (SELECT FROM member_admission_baseline)")
        fi
        if [[ "$ready" != t ]]; then
            echo 'Use the installed member-aware updater and a formal Release for the first Gitea member-admission cutover.' >&2
            exit 1
        fi
    fi
fi

pids=()
for service in "${selected[@]}"; do
    (
        profile=()
        if [[ "$service" == project && -f "$dist/instance.json" ]]; then
            profile=(--target configured --build-arg CLOISTER_INSTANCE_CONFIG=deploy/xjr-cloister/instance.json)
        fi
        docker build --quiet "${profile[@]}" --file "$staging/source/services/$service/Dockerfile" \
            --tag "xjr-cloister/$service:$hash" "$staging/source" > "$staging/$service.build.log" 2>&1
    ) &
    pids+=("$!")
done
failed=0
for index in "${!pids[@]}"; do
    if wait "${pids[$index]}"; then
        printf '%s %s\n' "${selected[$index]}" "$(tail -n 1 "$staging/${selected[$index]}.build.log")"
    else
        tail -n 35 "$staging/${selected[$index]}.build.log" >&2
        failed=1
    fi
done
(( failed == 0 ))

backup=$(mktemp -d "$root/rollback/services.XXXXXXXX")
for file in compose.yaml images.env launch.sh; do
    test ! -e "$root/$file" || cp -a "$root/$file" "$backup/$file"
done
printf 'Service rollback: %s\n' "$backup"
compose=(docker compose --env-file "$root/images.env" -f "$root/compose.yaml")
docker exec --user postgres xjr-cloister-postgres-1 pg_dump -U cloister_bootstrap -d cloister -Fc > "$backup/cloister.dump"

if [[ -e "$root/images.env" ]]; then
    cp "$root/images.env" "$staging/images.env"
else
    touch "$staging/images.env"
fi
for service in "${selected[@]}"; do
    name="CLOISTER_${service^^}_IMAGE"
    sed -i "/^$name=/d" "$staging/images.env"
    printf '%s=%s\n' "$name" "$hash" >> "$staging/images.env"
done

restore() {
    code=$?
    trap - ERR
    echo 'Deployment failed. Restoring prior service configuration.' >&2
    "${compose[@]}" stop "${selected[@]}" >/dev/null 2>&1 || true
    for file in compose.yaml images.env launch.sh; do
        if [[ -e "$backup/$file" ]]; then
            cp -a "$backup/$file" "$root/$file"
        else
            rm -f -- "$root/$file"
        fi
    done
    if [[ -e "$backup/images.env" ]]; then
        prior=()
        for service in "${selected[@]}"; do
            if grep -q "^CLOISTER_${service^^}_IMAGE=" "$backup/images.env"; then prior+=("$service"); fi
        done
        if (( ${#prior[@]} )); then
            "${compose[@]}" up -d --no-deps --wait --wait-timeout 110 "${prior[@]}" || true
        fi
    fi
    exit "$code"
}
trap restore ERR

install -m 0600 "$dist/compose.yaml" "$root/compose.yaml"
install -m 0755 "$dist/launch.sh" "$root/launch.sh"
install -m 0600 "$staging/images.env" "$root/images.env"
"${compose[@]}" config --quiet
"${compose[@]}" up -d --no-deps --wait --wait-timeout 110 "${selected[@]}"
for service in "${selected[@]}"; do
    case "$service" in
        project) port=18085 ;;
        access) port=18086 ;;
        sync) port=18087 ;;
        bothost) port=18088 ;;
    esac
    curl --noproxy '*' --fail --silent --show-error --max-time 5 "http://127.0.0.1:$port/v1/health" >/dev/null
done
mv -- "$staging/source.tar.gz" "$root/releases/$hash.tar.gz"
trap - ERR
printf 'Deployed source %s (%s)\n' "$hash" "${selected[*]}"
