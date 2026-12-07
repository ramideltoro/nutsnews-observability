#!/bin/bash
set -euo pipefail
if [[ $EUID -ne 0 || $# -ne 1 ]]; then
  echo 'Use as root with the checked-out release directory.' >&2
  exit 2
fi
release=$1
base=/opt/nutsnews-observability
config=/etc/nutsnews-observability
getent group nutobs >/dev/null || groupadd --system nutobs
for user in nutobs-monitor nutobs-web; do
  id "$user" >/dev/null 2>&1 || useradd --system --gid nutobs --home-dir /nonexistent --shell /usr/sbin/nologin "$user"
done
install -d -o root -g root -m 0755 "$base" "$base/src"
install -d -o root -g root -m 0700 "$config"
install -m 0644 "$release"/src/*.mjs "$base/src/"
install -m 0644 "$release"/deploy/*.service /etc/systemd/system/
systemctl daemon-reload
