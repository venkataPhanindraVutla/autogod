# B14 builder rules (macOS polish)

Follow `AGENTS.md`, `.cursor/rules/*.mdc`, `tasks/B12-builder-rules.md` and `tasks/B13-builder-rules.md`; this file wins where they differ.

## Waves
- Wave A (after B13 merges): T-501 and T-503 in parallel. Both add panels to `apps/shell/ui/src/panels`. Keep new panels in their own files and touch `Shell.tsx` only to mount them.
- Wave B (after wave A merges): T-504.

## Allowed new dependencies
| Task | Packages |
|---|---|
| T-501 | Rust: `tauri-plugin-dialog` (folder picker), `tauri-plugin-opener` (fixed System Settings URLs). npm: `@tauri-apps/plugin-dialog`, `@tauri-apps/plugin-opener` |
| T-503 | none |
| T-504 | dev: `axe-core`, `jsdom`, `@testing-library/react`, `@testing-library/user-event` |

## Safety rules
- Settings and permission changes come from click or key only, never from voice.
- No personal content in diagnostics. The ledger viewer is read-only and never un-redacts.
- The permission probe never prompts. Opening System Settings uses a closed map of URLs.
