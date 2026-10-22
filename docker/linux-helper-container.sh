#!/usr/bin/env bash
# Runs inside the linux-helper-test image (see linux-helper-test.sh). First as root for the build and
# the unit and binary tests, then as `tester` for the live suite.
set -euo pipefail

mkdir -p /work
cd /work
tar -C /src --exclude=./target -cf - . | tar -xf -
export CARGO_TARGET_DIR=/work/target CARGO_TERM_COLOR=never

echo "== cargo test --workspace (unit, binary and framing tests; the live suite skips itself here)"
OMNIS_LINUX_LIVE=0 cargo test --workspace --locked

if [ "${OMNIS_LINUX_LIVE:-1}" != "1" ]; then
  echo "== live suite skipped (OMNIS_LINUX_LIVE=${OMNIS_LINUX_LIVE})"
  exit 0
fi

echo "== live suite (as tester, inside a session bus)"
chown -R tester:tester /work
install -d -o tester -g tester -m 700 /tmp/xdg-tester
runuser -u tester -- env \
  HOME=/home/tester \
  XDG_RUNTIME_DIR=/tmp/xdg-tester \
  CARGO_HOME=/usr/local/cargo \
  CARGO_TARGET_DIR=/work/target \
  PATH="$PATH" \
  OMNIS_LINUX_LIVE=1 \
  dbus-run-session -- bash /docker/linux-helper-session.sh
