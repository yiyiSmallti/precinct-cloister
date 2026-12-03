#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

server=/etc/nginx/conf.d/tomcat-apps.conf
fragment=/etc/nginx/snippets/xjr-cloister.conf
anchor='    include /etc/nginx/snippets/xjr-gitea.conf;'
include='    include /etc/nginx/snippets/xjr-cloister.conf;'
root=/srv/cloister
mode=${1:-install}
case "${2:-application}" in
    application) ;;
    release-hook)
        anchor="$include"
        fragment=/etc/nginx/snippets/xjr-cloister-update.conf
        include='    include /etc/nginx/snippets/xjr-cloister-update.conf;'
        ;;
    *) exit 64 ;;
esac
case "$mode" in install|remove) ;; *) exit 64 ;; esac
exec 9>"$root/nginx.lock"
flock 9
nginx -t
backup=$(mktemp -d "$root/rollback/nginx.XXXXXXXX")
cp -a "$server" "$backup/server.conf"
if [[ -e "$fragment" ]]; then
    cp -a "$fragment" "$backup/fragment.conf"
fi

restore() {
    code=$?
    trap - ERR
    cp -a "$backup/server.conf" "$server"
    if [[ -e "$backup/fragment.conf" ]]; then
        cp -a "$backup/fragment.conf" "$fragment"
    else
        rm -f -- "$fragment"
    fi
    nginx -t && systemctl reload nginx
    exit "$code"
}
trap restore ERR

if [[ "$mode" = install ]]; then
    install -m 0644 /dev/stdin "$fragment"
fi
python3 - "$server" "$anchor" "$include" "$mode" <<'PY'
import os
import pathlib
import sys
import tempfile

file, anchor, include, mode = sys.argv[1:]
path = pathlib.Path(file)
content = path.read_text()
if content.splitlines().count(anchor) != 1 or content.splitlines().count(include) > 1:
    raise SystemExit("Expected exactly one existing TLS site anchor")
updated = content.replace(include + "\n", "")
if mode == "install":
    updated = updated.replace(anchor + "\n", anchor + "\n" + include + "\n")
if updated != content:
    st = path.stat()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".cloister-site-", delete=False) as f:
        os.fchmod(f.fileno(), st.st_mode & 0o777)
        os.fchown(f.fileno(), st.st_uid, st.st_gid)
        f.write(updated.encode())
    os.replace(f.name, path)
PY

nginx -t
systemctl reload nginx
if [[ "$mode" = remove ]]; then
    rm -f -- "$fragment"
fi
trap - ERR
printf 'NGINX rollback: %s\n' "$backup"
