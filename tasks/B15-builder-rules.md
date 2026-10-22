# B15 builder rules (phase 4: Windows and Linux, ADR-0010)

Follow `AGENTS.md`, `.cursor/rules/*.mdc`, and the B12, B13 and B14 rules; this file wins where they differ.

## Waves
- **Wave A (now, in parallel):**
  - T-403: TypeScript platform layer, IPC token, portable paths, Linux container suite.
  - T-404: Rust shell and watchdog portability.
  - T-410: Rust helper workspace and Linux helper.
- **Wave B (after wave A merges):**
  - T-405: native-os server cross-platform wiring.
  - T-400: Windows helper.
  - T-411: Linux tool adapters.
  - T-401: Windows tool adapters.
  - T-402: Windows browser, comms and docs.
- **Wave C:**
  - T-406: phase-4 golden evals in the Linux container and the gate-4 report.
  - T-420: cross-platform local voice.

## Shared contract
- `packages/platform-rs/tests/contract.json` is integrator-owned. T-403 and T-404 must both pass every case. If a case looks wrong, report it; do not change it.
- On Windows, `is_absolute` requires a drive letter plus a separator, or a UNC prefix. A root-relative path such as `/Users/x` is not absolute.
- Both sides use the exact strings in ADR-0010 for:
  - the IPC hello: `ipc.hello {token}`;
  - `OMNIS_IPC_TOKEN`;
  - `daemon.halt`;
  - the pipe names: `\\.\pipe\omnis-<user>-<n>`;
  - the watchdog event: `Local\omnis-<user>-watchdog-halt`;
  - `OMNIS_ROOTS` as a JSON array.

## Toolchain
- **Docker Desktop** runs a Linux arm64 engine. Linux tests run in containers (`node:22-bookworm`, `rust:1-bookworm`). Pulling images and running `apt-get` inside containers is allowed. Containers never mount the home directory, the Keychain or SSH agents; mount only the repo copy or a temp dir.
- **Rust targets:** `rustup target add x86_64-pc-windows-msvc` (and `aarch64-unknown-linux-gnu` if needed) is allowed. Windows code is compile-checked only (`cargo check`). No Windows binaries are run here.
- **macOS:** builds still need `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk`. Node on the host is x86_64 under Rosetta; `swiftc` goes only through the shared helper.
- **Full suite:** the macOS suite (currently 1678 passed) must stay green.

## Allowed new dependencies
| Task | Packages |
|---|---|
| T-403 | none (Node built-ins only) |
| T-404 | Rust: `dirs`, `getrandom`, `windows-sys` (target-specific: Job Objects, Toolhelp, events, pipes), tokio feature additions |
| T-410 | Rust: `serde`, `serde_json`, `zbus`, `oo7` or `secret-service`, `portable-pty`, `nix`, `thiserror` |
| T-405 | none |
| T-400 | Rust: `windows` (target-specific), `portable-pty` (ConPTY), `windows-sys` if lighter for a group |
| T-411 | npm: `sharp` (image ops on all platforms, replacing `sips`). The builder runs `pnpm install` and reports the lockfile change. |

## Safety
- No secret in argv or env for any helper method. Secrets travel on stdin or through an OS API.
- `daemon.halt` is internal: hello-authenticated only and never in `allowed-methods.json`.
- macOS behaviour must not change apart from the IPC hello and the helper env alias.
- Never use `git stash`. Commit on your branch only; do not merge.
