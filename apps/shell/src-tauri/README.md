# `apps/shell/src-tauri`

**Responsibility:** Rust core of the shell (Tauri 2): tray, global shortcuts, daemon and watchdog supervision, notifications, and the IPC bridge to the web UI.

**Owning tasks:** T-014, T-305, T-502

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## What it does

| Module | Role |
|---|---|
| `allowlist.rs` | The only methods the webview can reach: T-020's `IPC_METHODS` plus `voice.session` and `voice.tool_call`. Anything else is `E_METHOD_NOT_ALLOWED`, before a socket opens. `allowed-methods.json` is generated from `IPC_METHODS` by `ui/src/allowlist.test.ts`; a Rust test compares the two lists. |
| `ipc.rs` | JSON-RPC over the daemon's unix socket (`<tmpdir>/omnis/omnisd.sock`). `ipc_call(method, params)` Tauri command; daemon `event` frames are re-emitted to the webview on `omnis://event`. Needs-you events also raise a notification with fixed text while the window is hidden. |
| `supervisor.rs` | Starts `omnisd` as a process-group leader, then `omnis-watchdog --pgid <omnisd pid> --heartbeat <tmpdir>/omnis/heartbeat --lock <tmpdir>/omnis/input.lock` (the paths the launcher and tools use). If either dies, both are stopped and restarted with exponential backoff (1 s to 30 s). Quit stops the watchdog first, then the daemon group. |
| `shortcuts.rs` | Chord routing. Command bar toggles the window; push-to-talk emits `omnis://ptt` with `press` or `release` (key repeat collapsed); the kill chord sends `SIGUSR1` to the watchdog (kills the group, releases the input lock) and `SIGUSR2` to `omnisd` (aborts every running node) back to back, no delay. The watchdog keeps its own `Ctrl+Opt+Shift+.` hook. |
| `settings.rs` | `~/.omnis/settings.json` (`roots`, `org_domains`, `tier2_mode`) becomes `OMNIS_ROOTS`, `OMNIS_ORG_DOMAINS`, `OMNIS_TIER2_MODE` for the daemon. Data dir is `~/.omnis`, override `OMNIS_DATA_DIR`. |

Default chords: command bar `Cmd+Shift+Space`, push-to-talk `Ctrl+Alt+Space`, kill `Ctrl+Opt+Shift+Backspace`.

Security: the CSP allows the app origin, Tauri IPC and `https://api.openai.com` (Realtime WebRTC). The webview capability is `core:event:default` only: no shell, fs or opener.

## Build and test

```bash
pnpm --filter @omnis/shell-ui build        # optional: fills ui/dist (build.rs creates it empty otherwise)
export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk   # this machine only
cargo build --manifest-path apps/shell/src-tauri/Cargo.toml
cargo test  --manifest-path apps/shell/src-tauri/Cargo.toml
```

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

## Ledger export (T-503)

`reveal.rs` backs the `reveal_export(path)` command. The ledger panel calls `ledger.export` (the daemon picks the path under `<data dir>/exports`) and then asks the host to show that file in Finder with `/usr/bin/open -R`. The host canonicalizes the path first and accepts only a regular file named `ledger-*.jsonl` or `diagnostics-*.jsonl` directly inside the exports folder; symlinks and `..` that leave it are refused. The webview supplies no program or arguments.
