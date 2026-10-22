#!/usr/bin/env bash
# Runs lint, typecheck and the whole vitest suite inside a Linux container (ADR-0010 §10).
#
# Only a copy of the repo is mounted: no node_modules, no .git, no home directory, no Keychain, no
# SSH agent. The copy is installed with the frozen lockfile inside the container.
#
#   docker/linux-test.sh                          # lint + typecheck + test
#   docker/linux-test.sh test                     # just the vitest suite
#   docker/linux-test.sh vitest run packages/shared   # any pnpm command (after the install)
#
# T-406: the suite includes the phase-4 golden run (packages/harness/src/daemon/phase4-linux-golden.test.ts): the real
# daemon, launcher, tool servers and Linux helper, driving every Linux golden task. It needs OMNIS_LINUX_LIVE=1 (the
# default). OMNIS_PHASE4_PUBLISH=1 copies its per-task results to tasks/reports/gate-4-linux-run.json; OMNIS_PHASE4_DEBUG=1
# prints every tool result. The image also carries stand-ins for docker and aws (docker/linux-test-standins).
#
# T-411: unless OMNIS_LINUX_LIVE=0, the Rust Linux helper is built first (in the helper test image, the way
# docker/linux-helper-test.sh does) and handed to the suite as OMNIS_NATIVE_HELPER. With OMNIS_LINUX_LIVE=1
# the suites that drive real tools run: bash through the helper's --pty, plocate, fd, rg, soffice, sharp.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
image="omnis-linux-test"
copy="$(mktemp -d "${TMPDIR:-/tmp}/omnis-linux-test.XXXXXX")"
trap 'rm -rf "$copy"' EXIT

docker build -q -t "$image" -f "$root/docker/linux-test.Dockerfile" "$root/docker" >/dev/null

# tar, not rsync: present everywhere, and --exclude keeps build output and VCS data out of the copy.
tar -C "$root" \
  --exclude='node_modules' --exclude='.git' --exclude='target' --exclude='dist' \
  --exclude='.turbo' --exclude='.claude' --exclude='coverage' --exclude='*.tsbuildinfo' \
  -cf - . | tar -C "$copy" -xf -

live="${OMNIS_LINUX_LIVE:-1}"
test_cmd="pnpm test"

# T-405 and T-411: build the Rust Linux helper first, in the Rust image of linux-helper-test.sh (same
# cargo cache volumes), from the helper workspace (read-only). Only the binary comes out, into the copy.
# The native-os contract suite always gets it (OMNIS_LINUX_HELPER_BIN); with OMNIS_LINUX_LIVE=1 (the
# default) the live tool suites also drive it as OMNIS_NATIVE_HELPER: bash through --pty, plocate, fd,
# rg, soffice, sharp.
helper_src="packages/tools/native-os/helpers/rust"
helper_image="omnis-linux-helper-test"
docker build -q -t "$helper_image" -f "$root/docker/linux-helper-test.Dockerfile" "$root/docker" >/dev/null
mkdir -p "$copy/.linux-helper"
docker run --rm \
  -v "$root/$helper_src":/src:ro \
  -v "$copy/.linux-helper":/out \
  -v omnis-helper-cargo:/usr/local/cargo/registry \
  -v omnis-helper-target:/work/target \
  "$helper_image" bash -c '
    set -euo pipefail
    mkdir -p /work && cd /work
    tar -C /src --exclude=./target -cf - . | tar -xf -
    CARGO_TARGET_DIR=/work/target CARGO_TERM_COLOR=never cargo build --locked -p omnis-helper-linux --bin omnis-native-helper
    install -m 755 /work/target/debug/omnis-native-helper /out/omnis-native-helper
    chmod 755 /out'

if [ "${1:-}" = "test" ]; then
  steps="$test_cmd"
elif [ "$#" -gt 0 ]; then
  steps="pnpm $*"
else
  steps="pnpm lint && pnpm typecheck && $test_cmd"
fi

# T-406: the phase-4 golden run writes its per-task results into the copy; OMNIS_PHASE4_PUBLISH=1 copies them
# to tasks/reports/gate-4-linux-run.json afterwards. OMNIS_PHASE4_DEBUG=1 prints every tool result.
live_env="export OMNIS_LINUX_HELPER_BIN=/repo/.linux-helper/omnis-native-helper OMNIS_PHASE4_REPORT=/repo/.phase4-out/linux.json"
[ -n "${OMNIS_PHASE4_DEBUG:-}" ] && live_env="$live_env OMNIS_PHASE4_DEBUG=$OMNIS_PHASE4_DEBUG"
if [ "$live" = "1" ]; then
  live_env="$live_env OMNIS_LINUX_LIVE=1 OMNIS_NATIVE_HELPER=/repo/.linux-helper/omnis-native-helper"
fi

cat >"$copy/.linux-test-inner.sh" <<INNER
set -euo pipefail
cd /repo
$live_env
pnpm install --frozen-lockfile
$steps
INNER

# The named volume caches the pnpm store between runs; it holds downloaded packages only.
# /tmp is a tmpfs, as on a CI runner: sqlite-heavy tests are an order of magnitude slower on the VM's overlay disk.
set +e
docker run --rm --init \
  --tmpfs /tmp:rw,exec,mode=1777 \
  --volume "$copy:/repo" \
  --volume omnis-linux-test-pnpm-store:/home/omnis/.local/share/pnpm \
  --user root "$image" \
  bash -c 'chown -R omnis:omnis /repo /home/omnis/.local 2>/dev/null; exec su omnis -c "bash /repo/.linux-test-inner.sh"'
status=$?
set -e
if [ "${OMNIS_PHASE4_PUBLISH:-0}" = "1" ] && [ -f "$copy/.phase4-out/linux.json" ]; then
  cp "$copy/.phase4-out/linux.json" "$root/tasks/reports/gate-4-linux-run.json"
fi
exit "$status"
