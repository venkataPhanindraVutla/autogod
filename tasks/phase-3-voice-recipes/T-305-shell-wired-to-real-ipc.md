# T-305 Tauri shell host and live UI

| Field | Value |
|---|---|
| Phase | Phase 3 (wave B) |
| Depends on | T-012, T-014, T-017, T-020 |
| Target path | `apps/shell/src-tauri`, `apps/shell/ui` (except `src/voice`, owned by T-301) |
| Size | L |

## Goal
A real desktop app: the Tauri host starts the daemon and watchdog, bridges IPC to the web UI, owns the global hotkeys, and the UI shows live tasks instead of mocks.

## Requirements
1. **Host (`src-tauri`, Rust, Tauri 2):** tray icon and menu; command-bar window toggled by a global shortcut; push-to-talk shortcut forwarded to the UI as press/release events; kill-switch shortcut forwarded to the watchdog (the watchdog keeps its own hook too). Starts `omnisd` as a process-group leader (setsid) and the watchdog with the same heartbeat and lock paths (T-017), restarts the daemon with backoff, stops both on quit. The kill-switch shortcut also sends `SIGUSR2` to `omnisd` (T-020 wires it to abort every running node). The daemon's data dir is `~/.omnis` (override `OMNIS_DATA_DIR`); the host passes `OMNIS_ROOTS`, `OMNIS_ORG_DOMAINS`, `OMNIS_TIER2_MODE` from settings.
2. **IPC bridge:** Tauri commands `ipc_call(method, params)` and an event channel forwarding daemon `event` frames over the unix socket. Only the methods in T-020 and `voice.*` are forwarded (allowlist); anything else is rejected in Rust.
3. **UI:** the command bar submits `task.submit`; the timeline renders `task.*` events; the confirm sheet shows the whole-graph preview and node confirmations with tiers, taint sources and read-back, and confirms with `method: 'click'` or `'key'` only; the takeover panel uses `task.resume_human` / `task.cancel`. Fixtures stay for tests and a `?mock=1` dev mode only; production paths import no fixtures (lint or test check).
4. **Allowed dependencies:** Rust crates `tauri` (2.x), `tauri-plugin-global-shortcut`, `tauri-plugin-notification`, `serde`, `serde_json`, `tokio`; npm `@tauri-apps/api`, `@tauri-apps/cli`, `@tauri-apps/plugin-global-shortcut`, `@tauri-apps/plugin-notification`. Nothing else.
5. **Security:** CSP restricts the webview to the app origin plus the Realtime endpoint for WebRTC; no remote content; no shell or fs Tauri APIs enabled in the webview.
6. Tests: UI tests on a fake IPC bridge; Rust unit tests for the allowlist, process-group start and shortcut forwarding (no real global hotkeys in CI). `cargo build` must succeed; running the app is a manual check in the README.

## Acceptance
- [ ] Production build has no fixture imports (check).
- [ ] The same components render live events from a fake daemon (tests).
- [ ] Confirm sheet never sends `method: 'voice'` (test).
- [ ] Rust allowlist rejects an unknown method (test).
- [ ] `cargo build` and `cargo test` pass for `src-tauri`; README manual check: launch, submit a text task against the stub server, confirm, see it finish.
- [ ] Lint, typecheck, full suite pass.
