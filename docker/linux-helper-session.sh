#!/usr/bin/env bash
# Starts the services the live suite needs, as an unprivileged user inside a session bus, then runs
# `cargo test --test live`. Each service failing to start stops the run with its log.
set -euo pipefail

fail() {
  echo "SETUP FAILED: $1" >&2
  for log in "${@:2}"; do
    echo "--- $log" >&2
    tail -n 20 "$log" >&2 || true
  done
  exit 1
}

wait_for() { # <seconds> <command...>
  local limit="$1"
  shift
  for _ in $(seq 1 $((limit * 10))); do
    if "$@" >/dev/null 2>&1; then return 0; fi
    sleep 0.1
  done
  return 1
}

# Secret Service: an unlocked login keyring.
eval "$(printf 'omnis-live-test' | gnome-keyring-daemon --unlock --daemonize --components=secrets 2>/tmp/keyring.log)" ||
  fail "gnome-keyring-daemon did not start" /tmp/keyring.log

# Audio: PulseAudio with a null sink and a null source.
pulseaudio --start --exit-idle-time=-1 --log-target=file:/tmp/pulse.log || fail "pulseaudio did not start" /tmp/pulse.log
wait_for 10 pactl info || fail "pulseaudio does not answer" /tmp/pulse.log
pactl load-module module-null-sink sink_name=omnis_test sink_properties=device.description=OmnisTest >/dev/null
pactl load-module module-null-source source_name=omnis_mic >/dev/null

# Display: Xvfb and a window manager.
Xvfb :99 -screen 0 1280x800x24 >/tmp/xvfb.log 2>&1 &
export DISPLAY=:99
wait_for 10 xprop -root || fail "Xvfb did not start" /tmp/xvfb.log
openbox >/tmp/openbox.log 2>&1 &
wait_for 10 wmctrl -m || fail "openbox did not start" /tmp/openbox.log

# An application the apps.* tests can find, launch and quit.
export XDG_DATA_HOME=/tmp/xdg-data
mkdir -p "$XDG_DATA_HOME/applications"
cat >"$XDG_DATA_HOME/applications/omnis-xterm.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Omnis XTerm
Exec=xterm
DESKTOP

cd /work
cargo test --offline --locked -p omnis-helper-linux --test live -- --test-threads=1
