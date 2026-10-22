#!/usr/bin/env bash
# Runs inside the linux-helper-test image (see linux-voice-test.sh). First as root for the build and the
# protocol tests, then as `tester` for the live suite.
set -euo pipefail

mkdir -p /work
cd /work
tar -C /src --exclude=./target -cf - . | tar -xf -
export CARGO_TARGET_DIR=/work/target CARGO_TERM_COLOR=never

echo "== cargo test -p omnis-voice (unit and protocol tests with fake devices; the live suite skips itself here)"
OMNIS_LINUX_VOICE_LIVE=0 cargo test -p omnis-voice --locked

if [ "${OMNIS_LINUX_VOICE_LIVE:-1}" != "1" ]; then
  echo "== live suite skipped (OMNIS_LINUX_VOICE_LIVE=${OMNIS_LINUX_VOICE_LIVE})"
  exit 0
fi

echo "== live suite (as tester)"
# Build the test binaries as root (the target dir is root-owned), then hand everything to tester.
cargo test -p omnis-voice --locked --test live --no-run
chown -R tester:tester /work
install -d -o tester -g tester -m 700 /tmp/xdg-tester
runuser -u tester -- env \
  HOME=/home/tester \
  XDG_RUNTIME_DIR=/tmp/xdg-tester \
  CARGO_HOME=/usr/local/cargo \
  CARGO_TARGET_DIR=/work/target \
  PATH="$PATH" \
  OMNIS_LINUX_VOICE_LIVE=1 \
  bash /docker/linux-voice-session.sh
