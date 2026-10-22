#!/usr/bin/env bash
# Starts the services the voice live suite needs, as an unprivileged user, then runs
# `cargo test -p omnis-voice --test live`. speech-dispatcher is NOT started here: the helper starts it
# on first use, the way libspeechd does, and that path is part of what is being tested.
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

# Audio: PulseAudio with a null sink and a null source, both the defaults. The alsa pulse plugin
# (libasound2-plugins) routes cpal's ALSA "default" device to them.
pulseaudio --start --exit-idle-time=-1 --log-target=file:/tmp/pulse.log || fail "pulseaudio did not start" /tmp/pulse.log
wait_for 10 pactl info || fail "pulseaudio does not answer" /tmp/pulse.log
pactl load-module module-null-sink sink_name=omnis_test sink_properties=device.description=OmnisTest >/dev/null
pactl load-module module-null-source source_name=omnis_mic >/dev/null
pactl set-default-sink omnis_test
pactl set-default-source omnis_mic

cd /work
cargo test --offline --locked -p omnis-voice --test live -- --test-threads=1
