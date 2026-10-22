# B12 builder rules (phase 3)

Follow `AGENTS.md`, `.cursor/rules/*.mdc`, `tasks/B9-builder-rules.md` and `tasks/B10-builder-rules.md`; this file wins where they differ.

## Waves
- Wave A (now): T-020, T-300, T-302, T-303.
- Wave B (now; T-020 merged): T-301, T-305, T-304, T-306. The IPC method and event schemas live in `packages/harness/src/ipc` (`IPC_METHODS`, `TaskEventSchema`, `callMethod`, `subscribeTasks`); apps import only that folder.

## Toolchain on this machine
- Node is x86_64 under Rosetta; Command Line Tools are arm64-only. Compile Swift only through the `swiftc()` helper in `packages/tools/native-os/server/src/test-helper-binary.ts` (SDK and arch selection). Never call `/usr/bin/swiftc` directly from tests.
- The shell PTY runs through the helper (`--pty`); do not reintroduce `/usr/bin/python3`.
- The full suite must be green (currently 1171 passed). Run it before committing; if a test outside your area fails, re-run it alone and report it by exact name.

## Allowed new dependencies
| Task | Packages |
|---|---|
| T-305 | Rust: `tauri` 2.x, `tauri-plugin-global-shortcut`, `tauri-plugin-notification`, `serde`, `serde_json`, `tokio`, and `tauri-build`; npm: `@tauri-apps/api`, `@tauri-apps/cli`, `@tauri-apps/plugin-global-shortcut`, `@tauri-apps/plugin-notification` |
| all others | none |

## Safety rules specific to phase 3
- Persona is never an input to policy, taint, executor, runtime or recipes.
- Voice approval: never tier 3; tier 2 only with the exact read-back.
- The OpenAI key never leaves the harness; the UI gets only short-lived client secrets.
- Triggers and recipes never auto-approve tier ≥2 and never lower a tier.
- Tests never touch the real microphone, speakers, screen, Keychain, network or home directory.

## Integrator-owned (unchanged)
Root config, `pnpm-lock.yaml`, `eslint/*`, `packages/capability-spec/src/*`, `Bridge.swift`, `helper-collision.test.ts`, `packages/harness/package.json`, `tasks/STATUS.md`. Report the change you need. Never use `git stash`.
