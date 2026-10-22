#!/usr/bin/env bash
# Runs lint, typecheck and the whole vitest suite inside a Linux container (ADR-0010 §10).
#
# Only a copy of the repo is mounted: no node_modules, no .git, no home directory, no Keychain, no
# SSH agent. The copy is installed with the frozen lockfile inside the container.
#
#   docker/linux-test.sh                          # lint + typecheck + test
#   docker/linux-test.sh test                     # just the vitest suite
#   docker/linux-test.sh vitest run packages/shared   # any pnpm command (after the install)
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

# packages/tools/native-os/server is left out until T-405: its tests compile the Swift helper and
# are not skipped on Linux yet. T-405 removes this exclude together with adding its skips.
test_cmd="pnpm test --exclude 'packages/tools/native-os/server/**'"

if [ "${1:-}" = "test" ]; then
  steps="$test_cmd"
elif [ "$#" -gt 0 ]; then
  steps="pnpm $*"
else
  steps="pnpm lint && pnpm typecheck && $test_cmd"
fi

cat >"$copy/.linux-test-inner.sh" <<INNER
set -euo pipefail
cd /repo
pnpm install --frozen-lockfile
$steps
INNER

# The named volume caches the pnpm store between runs; it holds downloaded packages only.
# /tmp is a tmpfs, as on a CI runner: sqlite-heavy tests are an order of magnitude slower on the VM's overlay disk.
docker run --rm \
  --tmpfs /tmp:rw,exec,mode=1777 \
  --volume "$copy:/repo" \
  --volume omnis-linux-test-pnpm-store:/home/omnis/.local/share/pnpm \
  --user root "$image" \
  bash -c 'chown -R omnis:omnis /repo /home/omnis/.local 2>/dev/null; exec su omnis -c "bash /repo/.linux-test-inner.sh"'
