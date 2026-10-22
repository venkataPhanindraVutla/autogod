# T-411 Linux tool adapters

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave B) |
| Depends on | T-403, T-405 |
| Target path | `packages/tools/files-media`, `packages/tools/dev-infra`, `packages/tools/docs`, `packages/tools/browser/user-bridge`, `packages/tools/comms/meetings` (opener) |
| Size | L |

## Goal
On Linux, the tool capabilities that are grade A by ADR-0010 work through Linux backends. Everything else returns `E_UNSUPPORTED` with a reason. This is proven in the Linux container.

## Requirements
Each tool picks a platform adapter through `@omnis/shared/platform`. The macOS adapters stay exactly as they are.

1. **files-media.**
   - Search: `plocate`, then `locate`, then `fd`/`rg --files`, plus content search with `rg` (unchanged).
   - Hidden flag: rename to or from a leading dot (tier 1, with undo).
   - Image edit: replace `sips` with `sharp` on all platforms, keeping the same operations and read-back. This needs a new dependency, `sharp`; the integrator approves it in this task.
   - Capture: xdg-desktop-portal Screenshot over D-Bus via the helper (`media.screen.capture`); add it to the Linux helper if it is not already there.
   - Recording: `E_UNSUPPORTED` for now.
   - Player: MPRIS via `playerctl`.
   - Clipboard check: via the helper.
2. **dev-infra.**
   - The shell executor runs `bash` through the native helper's `--pty`, removing the darwin-only guard.
   - Ports use `proc.listeners` and `proc.list`, with a Linux protected list (systemd, init, sshd, dbus-daemon, and others).
   - Env managed blocks work for bash and zsh profiles (unchanged).
   - System installs use `apt-get` or `dnf` through `pkexec`, at tier 3.
   - Docker and cloud use `baseEnv()`.
3. **docs.** Find LibreOffice as `soffice` or `libreoffice` on PATH. Build the `-env:UserInstallation` URI with `pathToFileURL`, which is correct on all platforms.
4. **Browser bridge.** Add the Linux manifest directories for Chromium and Brave alongside Chrome and Edge.
5. **Meetings.** The opener port uses `xdg-open` for `zoommtg://`, `msteams://` and https meeting URLs.
6. **Leftovers from T-403.**
   - The browser bridge relay gets the same `ipc.hello {token}` check as the daemon, using `OMNIS_BRIDGE_SECRET` through the credential broker.
   - The `browser` manifest root `~/.omnis/browser` becomes a `data:browser` token, resolved under `dataDir()`. Add `data:` tokens to the launcher next to `known:`.
   - Make the `dev-infra/env/src/profile.ts` `PATH_ENTRY` rule platform-aware: bash and zsh profiles keep `/`.
7. **Tests.** Adapters are unit-tested with fakes. A Linux container suite (`OMNIS_LINUX_LIVE=1`) runs real `rg`, `plocate`, `bash` through the helper's PTY, `soffice` if it is installed in the image, and `sharp`.

## Acceptance
- [ ] The grade-A file, dev and doc golden tasks pass in the Linux container (list them).
- [ ] Unsupported items return `E_UNSUPPORTED` with an OS reason (tests).
- [ ] The macOS suite is unchanged and green.
