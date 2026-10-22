# ADR-0010 — Cross-platform runtime (Windows and Linux)

**Status:** Accepted · **Date:** 2026-10-22 · **Amends:** ARCHITECTURE.md §2.1 (OS access row), T-400…T-411

## Context
Phase 4 brings Omnis to Windows and Linux behind the same capability contract. A survey of the code (2026-10-22) found macOS and Unix assumptions in every layer, not only in the Swift helper:
- **IPC:** Unix sockets, with access control by file mode 0600.
- **Process control:** process groups, signals and the `pgid` leader check (kill switch SIGUSR1/SIGUSR2).
- **Paths:** `/tmp`, `HOME`, `PATH=/usr/bin:/bin` and `startsWith('/')`, which rejects every Windows path.
- **Settings:** an `OMNIS_ROOTS` separator bug.
- **Dev tools:** a darwin-only shell PTY that gates six dev-infra packages.
- **Backends:** macOS-only tool backends (`mdfind`, `screencapture`, `sips`, `osascript`, `chflags`, `lsof`, `brew`, `pmset`).
- **Credentials:** a Keychain-only credential backend.
- **Tests and CI:** Swift-compiling tests that run unguarded on the Ubuntu CI.

The phase-4 plan said C# for the Windows helper. This machine has no .NET SDK. It does have Rust with Windows and Linux targets available, and Docker Desktop running a Linux arm64 engine.

## Decision
1. **One platform layer per language.** Every caller goes through these; ad-hoc `process.platform`, `/tmp` and `HOME` uses are removed.
   - TypeScript: `@omnis/shared/platform`.
   - Rust: the crate `omnis-platform` in `packages/platform-rs`, used by the shell, the watchdog and the Rust helpers.
   - Python: `platformdirs` in the speech sidecar.
2. **Directories.** An env override always wins.

| | Data dir (`OMNIS_DATA_DIR`) | Runtime dir (`OMNIS_RUNTIME_DIR`) |
|---|---|---|
| macOS | `~/.omnis` (unchanged) | `os.tmpdir()/omnis` (unchanged) |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/omnis` | `$XDG_RUNTIME_DIR/omnis`, else `/tmp/omnis-<uid>` (mode 0700, owner-checked) |
| Windows | `%LOCALAPPDATA%\Omnis` | `%LOCALAPPDATA%\Omnis\run` |

   - Granted-root and path checks use `path.isAbsolute` (and `Path::is_absolute`). They never test for a leading `/`.
   - List-valued env vars (`OMNIS_ROOTS`) are JSON arrays, not separator-joined strings.
3. **IPC.**
   - **Address for endpoint `n`** (`omnisd`, `bridge`): `<runtime>/<n>.sock` on Unix. On Windows it is `\\.\pipe\omnis-<user>-<n>`, where `<user>` is sanitised to `[A-Za-z0-9_-]`.
   - **Authentication on every platform:** the host generates a 32-byte random token per launch and passes it to the daemon as `OMNIS_IPC_TOKEN`. Every connection must send `{"jsonrpc":"2.0","method":"ipc.hello","params":{"token"}}` first, or it is closed. The token never reaches the webview.
   - **Why:** Windows named pipes give read access to Everyone by default, and on Unix the token adds a second check after the file mode, which stays 0600.
   - The browser bridge relay uses the same scheme with its own token (`OMNIS_BRIDGE_SECRET` already exists).
4. **Process control.**
   - **Unix:** unchanged on macOS and Linux (process groups and signals). The launcher's leader check reads the pgid through the platform layer instead of `ps`.
   - **Windows:**
     - The shell runs the daemon and the voice helper each in its own Job Object with `KILL_ON_JOB_CLOSE`. Quit closes the jobs.
     - **Kill switch:**
       1. The shell sends the daemon an authenticated internal IPC call, `daemon.halt`. It is not in the UI allowlist and has a 300 ms timeout; it aborts all tasks.
       2. The shell signals the watchdog through the named event `Local\omnis-<user>-watchdog-halt`.
       3. The watchdog terminates every descendant of the daemon (Toolhelp snapshot), except the daemon itself. The launcher restarts tool servers with backoff, as it does after the Unix kill.
       4. If the daemon does not acknowledge `daemon.halt`, the shell terminates the daemon's job.
     - **Tool-side tree kills** (`process.kill(-pid)` in tools) go through `killTree()` in the platform layer: the group kill on Unix, a Toolhelp tree terminate on Windows.
   - The watchdog's global hotkey stays `global-hotkey`. On Linux under Wayland global hotkeys are not available, so the tray item and the shell chord are the kill switch there (documented limit).
5. **Native helpers for Windows and Linux are Rust.** The workspace is `packages/tools/native-os/helpers/rust`:
   - `omnis-helper-proto`: the wire format of the Swift helper README: line JSON, `ToolResult`, error codes `E_UNSUPPORTED|E_DENIED|E_TIMEOUT|E_PARTIAL`, string params, fixtures through `OMNIS_<GROUP>_FIXTURE`.
   - `omnis-helper-linux`: D-Bus through `zbus`, plus CLI tools.
   - `omnis-helper-windows`: Win32 and WinRT through the `windows` crate.

   Both build a binary `omnis-native-helper` (`.exe` on Windows) that implements the same method names as the Swift helper. Additions:
   - **`helper.capabilities`:** returns the supported method names. The native-os server treats a method that is absent from the list as `E_UNSUPPORTED`. The Swift helper lacks this method, which the server reads as "all".
   - **`proc.list` and `proc.listeners`:** process list and listening ports, so the dev tools no longer need `lsof` and `ps`.
   - **`--pty -- <program> <args…>`:** through `portable-pty` (ConPTY on Windows). It keeps the Swift helper's fd-3 pid report on Unix; on Windows the pid is reported as the first stdout line, `{"pty_pid":N}`.
   - **`keychain.get|set|delete|exists`:** Windows Credential Manager; Linux Secret Service. Same `omnis.` namespace guard. The harness and comms credential backends therefore work unchanged.
   - **`permissions.probe`:** answers `not_applicable` for permissions that have no OS equivalent. The UI shows these as "not needed on this system".
   - **Helper discovery:** the env var is `OMNIS_NATIVE_HELPER`, with `OMNIS_MACOS_HELPER` kept as an alias. Child envs get the platform's base env from the platform layer: `SystemRoot`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `TEMP`, `PATHEXT` and `ComSpec` on Windows, in place of `PATH=/usr/bin:/bin`.
6. **Dev shell.**
   - Linux uses `bash` through the native helper's `--pty`.
   - Windows uses Git for Windows' `bash.exe` through ConPTY, so the existing parsed bash policy applies unchanged. If Git Bash is missing, `dev.shell.*` returns `E_UNSUPPORTED` with an install hint.
   - PowerShell command execution is out of scope: no PowerShell policy parser exists, and an unparsed shell is not allowed.
7. **Tool backends.** Each tool selects a platform adapter at start-up through the platform layer. Where an adapter does not exist yet, the tool returns `E_UNSUPPORTED` with a reason.
   - Search: Windows Search (`search-ms` via the helper) or `es.exe` (Everything) when installed; Linux `plocate`/`locate` then `fd`/`rg --files`.
   - Screen capture: helper methods (Windows.Graphics.Capture; Linux xdg-desktop-portal Screenshot).
   - Image edit: the same operations through `sharp` (libvips) on all platforms, replacing `sips`.
   - Player: SMTC (Windows) and MPRIS via `playerctl` (Linux).
   - Hidden flag: `attrib` (Windows), dot-prefix rename (Linux).
   - Packages: `winget`; `apt` and `dnf` through `pkexec` (tier 3).
8. **Manifest.**
   - `config/tool-servers.json` entries gain `platforms: ["darwin","linux","win32"]`. The launcher skips servers whose list excludes the current platform.
   - Default roots use known folders from the platform layer (Desktop, Documents, Downloads), not `~/` literals.
9. **Voice.**
   - Local voice on Windows and Linux (T-420) is the Rust `omnis-voice-helper`.
     - Audio: `cpal` for capture and playback.
     - Echo cancellation: on Windows the communications endpoint; on Linux the PulseAudio echo-cancel source.
     - Neutral voice: OneCore `Windows.Media.SpeechSynthesis` on Windows, speech-dispatcher over SSIP on Linux.
     - Sidecar engines, ONNX: Parakeet TDT v3 int8 (`sherpa-onnx`) and Kokoro (`kokoro-onnx`).
     - The ADR-0009 appendix A protocol is unchanged.
   - Qwen3-TTS is Apple-only for now. Elsewhere, personas use Kokoro voices and speed.
   - Neutral segments never use the sidecar on any OS: with no OS voice, the helper emits `error native_tts_unavailable` and does not fall back to a model voice.
   - `voice.mode` defaults to `local` on Windows and Linux when the voice helper and sidecar are installed, otherwise `realtime`.
   - WebRTC in WebKitGTK may be missing on some Linux distributions; Realtime mode then offers text only.
10. **Testing.**
    - Swift-compiling suites are `skipIf(process.platform !== 'darwin')`.
    - `pnpm test:linux` runs lint, typecheck, the whole vitest suite and the Rust Linux helper tests inside a `node:22-bookworm` container, built from `docker/linux-test.Dockerfile`. Linux CI (`ubuntu-latest`) must be green.
    - Windows code is compile-checked here with `cargo check --target x86_64-pc-windows-msvc`. Platform-layer logic is unit-tested with an injected platform. A real Windows run is part of the final live pass; GitHub Actions `windows-latest` is an option the owner decides on.

## Consequences
- One language (Rust) for the Windows and Linux helpers, the shell and the watchdog. The helpers can be compile-checked here, and the Linux one can be fully tested in Docker.
- Windows behaviour is only proven by compile checks and unit tests until a Windows machine or CI run is available. This is recorded in the live checklist.
- **macOS behaviour is unchanged** except for two things:
  - the IPC hello token;
  - the helper env var alias.

  Gate-3 and B13/B14 tests stay green.
