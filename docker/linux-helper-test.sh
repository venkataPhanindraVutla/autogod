#!/usr/bin/env bash
# T-410: build and test the Rust helper workspace (omnis-helper-proto, omnis-helper-linux) in a Linux
# container. Unit and binary tests always run; the live suite (PulseAudio null sink, session D-Bus with
# an unlocked keyring, Xvfb + openbox, /proc) runs unless OMNIS_LINUX_LIVE=0.
#
# Mounts: the helper workspace (read-only) and this docker/ directory (read-only). Never the home
# directory, the Keychain or an SSH agent. Cargo's registry and the build output live in named volumes.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
helper="packages/tools/native-os/helpers/rust"
image="omnis-linux-helper-test"

docker build -q -f "$root/docker/linux-helper-test.Dockerfile" -t "$image" "$root/docker" >/dev/null

exec docker run --rm \
  -v "$root/$helper":/src:ro \
  -v "$root/docker":/docker:ro \
  -v omnis-helper-cargo:/usr/local/cargo/registry \
  -v omnis-helper-target:/work/target \
  -e OMNIS_LINUX_LIVE="${OMNIS_LINUX_LIVE:-1}" \
  "$image" bash /docker/linux-helper-container.sh
