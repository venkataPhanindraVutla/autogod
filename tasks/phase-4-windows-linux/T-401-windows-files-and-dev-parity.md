# T-401 Windows tool adapters (files and dev)

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave B, after T-411) |
| Depends on | T-400, T-405, T-411 |
| Target path | `packages/tools/files-media`, `packages/tools/dev-infra` |
| Size | M |

## Goal
Windows adapters for the file and dev capabilities, in the adapter seams that T-411 created. Proven by unit tests with an injected Windows platform; the real run is in the final live pass.

## Requirements
1. **files-media.**
   - Search: Everything's `es.exe` when installed, else Windows Search through the helper (`search.query`, added to the Windows helper if needed), else `rg --files`.
   - Hidden flag: `attrib +h` / `attrib -h`.
   - Image: `sharp` (from T-411).
   - Capture: helper (Windows.Graphics.Capture).
   - Player: SMTC through the helper.
2. **dev-infra.**
   - The shell is Git for Windows `bash.exe` through the helper's ConPTY `--pty`. Find it under `%ProgramFiles%\Git\bin\bash.exe` or on PATH. If it is absent, return `E_UNSUPPORTED` with an install hint.
   - Ports: `proc.listeners`, with a Windows protected list (System, svchost, lsass, csrss, wininit, services, and others).
   - Env: user environment variables through the helper (`env.user.read|write`, writing `HKCU\Environment`, with a backup and undo). The PowerShell profile managed block is optional, behind a flag.
   - Installs: `winget` (tier 2; tier 3 for machine scope).
   - `.exe` resolution through `PATHEXT`.
3. **From T-400 and T-411.**
   - **Where the Windows code goes.** T-411 left `os` seams in `createPortHost`, `executeSys` and the shell executor that return `E_UNSUPPORTED` on win32. Fill those in.
   - **`proc.list` on Windows** (from the T-400 README): `uid` is null, `state` is always `R`, `cmdline` is the image path, and `cpu_ticks` is in 1/100 s.
   - **`proc.kill_tree` on Windows:** accepts only `TERM` and `KILL`, and refuses pids 0–4, the helper and its parents, and any tree that is not the user's own.
   - **`--pty` on Windows:** the first stdout line is `{"pty_pid":N}`. There is no fd 3.
   - **Other limits:** `storage.mount` and Bluetooth connect, disconnect and battery are `E_UNSUPPORTED`. `native.space.*` stays `E_UNSUPPORTED`. A keychain secret is limited to 2560 bytes.
   - **Missing helper methods:** if the Windows search or env adapters need helper methods that do not exist yet (`search.query`, `env.user.read|write`), add them to `omnis-helper-windows`, with fake-tested logic and a compile check.
4. **Tests.** Every adapter is tested on the host with an injected `win32` platform and fake runners. Add the manual Windows steps to `tasks/TODO.md` §3.

## Acceptance
- [ ] Adapter tests pass for `win32` through the injected platform.
- [ ] Unsupported items return `E_UNSUPPORTED` with a reason (tests).
- [ ] The macOS and Linux suites stay green.
