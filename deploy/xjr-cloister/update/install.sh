#!/usr/bin/env bash
# Install the trusted updater separately from the application it watches.
set -Eeuo pipefail
umask 077
test "$(id -u)" = 0
cd -- "$(dirname -- "$0")"
root=/srv/cloister/update
install -d -m 0755 -o root -g root "$root"
install -d -m 0700 -o root -g root "$root/state" "$root/secret" "$root/verification"
exec 9>"$root/state/update.lock"
flock 9
modules=(controller.py github_hook.py source.py source_verify.py activate.py _runtime.py _migrations.py _compat.py receiver_feed.py)
python3 -IB - "${modules[@]}" <<'PY'
import sys
from pathlib import Path
for name in sys.argv[1:]:
    p=Path(name)
    compile(p.read_bytes(), str(p), 'exec')
PY
backup=$(mktemp -d /srv/cloister/rollback/updater.XXXXXXXX)
for name in "${modules[@]}" package-receivers.py; do
    if [[ -e "$root/$name" ]]; then cp -p "$root/$name" "$backup/$name"; fi
done
for unit in cloister-update.service cloister-update.timer cloister-release-hook.service; do
    if [[ -e "/etc/systemd/system/$unit" ]]; then cp -p "/etc/systemd/system/$unit" "$backup/$unit"; fi
done
restore_bootstrap() {
    trap - ERR
    for name in "${modules[@]}" package-receivers.py; do
        if [[ -f "$backup/$name" ]]; then cp -p "$backup/$name" "$root/$name"; else rm -f -- "$root/$name"; fi
    done
    for unit in cloister-update.service cloister-update.timer cloister-release-hook.service; do
        if [[ -f "$backup/$unit" ]]; then cp -p "$backup/$unit" "/etc/systemd/system/$unit"; else rm -f -- "/etc/systemd/system/$unit"; fi
    done
    systemctl daemon-reload
}
trap restore_bootstrap ERR
for name in "${modules[@]}"; do install -o root -g root -m 0644 "$name" "$root/$name"; done
install -o root -g root -m 0644 ../package-receivers.py "$root/package-receivers.py"
for unit in cloister-update.service cloister-update.timer cloister-release-hook.service; do
    install -o root -g root -m 0644 "$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload
trap - ERR
printf 'Installed Cloister updater; previous files in %s\n' "$backup"
