# `apps/shell/src-tauri`

**Responsibility:** Rust core of the shell (Tauri 2): tray, global shortcuts, daemon and watchdog supervision, notifications, and the IPC bridge to the web UI.

**Owning tasks:** T-014, T-305, T-502

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## What it does

| Module | Role |
|---|---|
| `allowlist.rs` | The only methods the webview can reach: T-020's `IPC_METHODS` plus `voice.session` and `voice.tool_call`. Anything else is `E_METHOD_NOT_ALLOWED`, before a socket opens. `allowed-methods.json` is generated from `IPC_METHODS` by `ui/src/allowlist.test.ts`; a Rust test compares the two lists. |
| `ipc.rs` | JSON-RPC over the daemon's endpoint from `omnis_platform::ipc_address("omnisd")` (a unix socket on Unix, `\\.\pipe\omnis-<user>-omnisd` on Windows). Every connection sends `ipc.hello {token}` first; the token is generated per launch, passed to the daemon as `OMNIS_IPC_TOKEN`, and never reaches the webview. `ipc_call(method, params)` Tauri command; daemon `event` frames are re-emitted to the webview on `omnis://event`. Needs-you events also raise a notification with fixed text while the window is hidden. |
| `supervisor.rs` | Starts `omnisd` as a process-group leader, then `omnis-watchdog --pgid <omnisd pid> --heartbeat <tmpdir>/omnis/heartbeat --lock <tmpdir>/omnis/input.lock` (the paths the launcher and tools use). If either dies, both are stopped and restarted with exponential backoff (1 s to 30 s). Quit stops the watchdog first, then the daemon group. |
| `winproc.rs` | Windows process control behind traits (`JobSys`, `HaltOps`) so it is tested on every host: Job Object with KILL_ON_JOB_CLOSE, `CREATE_NEW_PROCESS_GROUP` plus no console window, and the kill-switch order (`daemon.halt` with a 300 ms timeout, then the watchdog's named event, then terminate the daemon's job if the halt was not acknowledged). Real Win32 calls are in `winproc::sys`. |
| `shortcuts.rs` | Chord routing. Command bar toggles the window; push-to-talk emits `omnis://ptt` with `press` or `release` (key repeat collapsed); the kill chord sends `SIGUSR1` to the watchdog (kills the group, releases the input lock) and `SIGUSR2` to `omnisd` (aborts every running node) back to back, no delay. The watchdog keeps its own `Ctrl+Opt+Shift+.` hook. |
| `settings.rs` | `~/.omnis/settings.json` (`roots`, `org_domains`, `tier2_mode`; the webview may also patch `onboarded`, `onboarding_step`, `mic_explained` and the validated voice keys `voice_mode`, `voice_stt_engine`, `voice_strategy`, `voice_native_voice`, `voice_prepared`, `voice_migrated`) becomes `OMNIS_ROOTS` (a JSON array), `OMNIS_ORG_DOMAINS`, `OMNIS_TIER2_MODE` for the daemon. Data dir comes from `omnis-platform` (`~/.omnis` on macOS, `$XDG_DATA_HOME/omnis` on Linux, `%LOCALAPPDATA%\\Omnis` on Windows; override `OMNIS_DATA_DIR`). |

Default chords: command bar `Cmd+Shift+Space`, push-to-talk `Ctrl+Alt+Space`, kill `Ctrl+Opt+Shift+Backspace`.

Security: the CSP allows the app origin, Tauri IPC and `https://api.openai.com` (Realtime WebRTC). The webview capability is `core:event:default` only: no shell, fs or opener.

## Build and test

```bash
pnpm --filter @omnis/shell-ui build        # optional: fills ui/dist (build.rs creates it empty otherwise)
export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk   # this machine only
cargo build --manifest-path apps/shell/src-tauri/Cargo.toml
cargo test  --manifest-path apps/shell/src-tauri/Cargo.toml
```

Windows is compile-checked only: `cargo check --target x86_64-pc-windows-msvc` (tauri-build needs a resource compiler on a non-Windows host: `llvm-rc`, or point `RC` at one; `icons/icon.ico` must exist). On Linux the shell needs the WebKitGTK 4.1 development packages (`libwebkit2gtk-4.1-dev` and friends).

Tests use fake binaries (shell scripts) for the process-group start, restart, kill-switch signalling and quit, a fake unix socket for the bridge, and call the routing function directly. No real global hotkey is registered.

## Manual check (needs a desktop session)

Environment for `omnisd` as in `packages/harness/src/daemon/main.ts` (`OMNIS_GATEWAY_CONFIG`, `OMNIS_MODEL_ENDPOINT`, `OMNIS_MODEL_API_KEY`, optionally `OMNIS_TOOL_SERVERS`), pointing at the stub gateway and stub tool server.

1. `cargo build --manifest-path apps/watchdog/Cargo.toml` and set `OMNIS_WATCHDOG_BIN` to `apps/watchdog/target/debug/omnis-watchdog` (the host also looks next to its own executable, then on `PATH`).
2. from `apps/shell`: `SDKROOT=... ./ui/node_modules/.bin/tauri dev` (or `cargo run` in `src-tauri` after a UI build). The tray icon appears; press `Cmd+Shift+Space` to show the window.
3. Type a text task and press Enter. The timeline shows `task.*` events. For a tier-3 step the confirm sheet opens with the whole plan, targets, tier and read-back; click Confirm (or activate it with the keyboard). The task finishes in the timeline.
4. Press the kill chord: the running task shows as aborted (`kill_switch`) and the stack restarts.
5. Tray, Quit: `omnisd` and `omnis-watchdog` are gone (`pgrep -f omnis`).

## Voice helper (T-308, ADR-0009)

`voice_io.rs` supervises `$OMNIS_VOICE_HELPER --voice` (the `omnis-voice-helper` binary from T-307) as a process-group leader with the same restart backoff as the daemon, passing `OMNIS_SPEECH_SIDECAR` through. The kill switch kills its group at once (it restarts under backoff) and quit stops it with the daemon (`Supervisor::attach_voice`). Helper stdout lines that are JSON objects reach the webview as the `voice-io` event; a `{"event":"helper.exited"}` line is added when it dies. The webview's only door is the `voice_io_send(cmd)` command, which accepts the appendix A commands only, with caps (glossary 200 entries of at most 60 characters, segments 20 of at most 2,000 characters, `ref_voice` an absolute `.wav` path without `..`). With `OMNIS_VOICE_HELPER` unset the command fails with `voice engine not installed`.

## Onboarding and permissions (T-501)

| Module | Role |
|---|---|
| `permissions.rs` | `permissions_status` runs `$OMNIS_MACOS_HELPER` for one bridge request, `permissions.probe` (no params, so it cannot name an Automation target), and returns `accessibility`, `screen_recording`, `microphone`, `automation`, each `granted`, `denied`, `restricted` or `not_determined`. It reads only and never prompts. The helper gets an empty environment (plus `OMNIS_PERMISSION_FIXTURE` if set) and a 5 s timeout. `open_privacy_pane(name)` maps the four names to fixed `x-apple.systempreferences:` URLs (`privacy_url`); any other string is `E_INVALID_COMMAND` and nothing is opened. |
| `settings.rs` | Adds `onboarded`, `onboarding_step` (0 to 4) and `mic_explained`. `settings_get` and `settings_patch` let the webview change only `roots` and those three keys (a patch with any other key is rejected); roots must be absolute paths without `..`. Unknown keys in `settings.json` are kept, the write is a temp file plus rename, and a broken file is never overwritten. New roots reach the daemon when the host next starts it. |
| `lib.rs` | Commands `settings_get`, `settings_patch`, `shortcut_config` (the chord constants, so the UI never hard-codes them), `pick_folder` (`tauri-plugin-dialog`, called from Rust so the webview needs no dialog capability) and `open_privacy_pane` (`tauri-plugin-opener`, called from Rust only). The webview capability is still `core:event:default`. |

Manual check (fresh data dir, needs a desktop session, as in the manual check above):

1. `export OMNIS_DATA_DIR=$(mktemp -d)`, build the macOS helper (see `packages/tools/native-os/helpers/macos-swift/README.md`) and set `OMNIS_MACOS_HELPER` to it. Leave `OMNIS_PERMISSION_FIXTURE` unset to read the real grants. Start the shell as above.
2. The window opens on **Setup, step 1 of 5**. The kill switch line shows the chord from `shortcut_config`.
3. Next: the API key step shows the key field. Next: Add folder opens the native picker; the folder is listed and written to `$OMNIS_DATA_DIR/settings.json`; Remove takes it out. Next: the voice step shows the T-308 panel; nothing downloads until you press Install. Next: the permissions overview lists the four grants with their status. No macOS prompt appears anywhere in setup.
4. Quit and start again with the same `OMNIS_DATA_DIR`: setup resumes at the step you left. Skip setup, then press "Setup and permissions": it reopens at the saved step. Finish sets `onboarded: true` and it does not reappear.
5. Hold `Ctrl+Alt+Space` for the first time: the card "Omnis listens only while you hold the key" appears and nothing is captured. Click Got it, press again: macOS asks for the microphone (from the voice helper). Deny it, press again: the card says Microphone is off, with Open System Settings (opens Privacy, Microphone) and Check again.
6. Run a task that needs a permission you have not granted (for example a `gui.*` step without Accessibility). When it fails with `E_DENIED` the card appears with the reason. Grant it in System Settings, come back, press Check again: the card closes.

## Ledger export (T-503)

`reveal.rs` backs the `reveal_export(path)` command. The ledger panel calls `ledger.export` (the daemon picks the path under `<data dir>/exports`) and then asks the host to show that file in Finder with `/usr/bin/open -R`. The host canonicalizes the path first and accepts only a regular file named `ledger-*.jsonl` or `diagnostics-*.jsonl` directly inside the exports folder; symlinks and `..` that leave it are refused. The webview supplies no program or arguments.
