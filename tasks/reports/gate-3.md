# Gate 3 — Voice, personas, media, recipes

**Status: automated criteria met at `main` `a434677` (2026-10-22). Live sign-off pending one manual voice run with a real OpenAI key (steps below).**

**Sign-off run:** frozen install, lint and typecheck clean; `vitest run` three consecutive times: 1441 passed, 0 failed, 3 skipped (opt-in live tests) each run; watchdog `cargo test` 7/7; `apps/shell/src-tauri` `cargo test` 22/22 (built with `SDKROOT` set to the macOS 26 SDK on this machine).

## Criteria

| Criterion | Result | Evidence |
|---|---|---|
| Voice end-to-end on a composite task | Met on fakes; live run pending | Voice `delegate` → `task.submit {source:'voice'}` → runtime → plan → confirmations → events → narration (`harness/src/voice/voice.test.ts`, `apps/shell/ui/src/voice/voice.test.ts`, `apps/shell/ui/src/host/host.test.ts`). Composite graphs CMP-001…004 aligned with tool code (`phase3-composites.test.ts`, `phase2-alignment.test.ts`). Every golden tier-2/3 node through the real runtime with voice approvals (`runtime/golden-voice-rules.test.ts`). |
| Persona switch does not change any policy outcome | Met | `harness/src/policy/persona-invariance.test.ts`: the whole golden set (phase 1, 2, 3 and composites) through `evaluateGraph` for all ten personas: identical tiers, confirmations and voice eligibility; agents, runtime and IPC reject a persona field; tier-3 utterances neutral in every persona. |
| Voice cannot approve tier 3 | Met | Runtime, voice service and golden-set tests; a model `approve` function call is refused by the relay. |
| CMP-001 and CMP-003 pass | Met | Aligned with no pending ids; CMP-001 join requires a single-event armed trigger (T-304); CMP-003 trims, replaces audio and ends at a draft; a Publish click is tier 3 (ADR-0008). |

## Manual live sign-off (needs your OpenAI key)
1. Build the helper and set `OMNIS_MACOS_HELPER` to it, launch the app, and enter the key in Settings → API key (stored in the Keychain as `omnis.cred.openai`; `OMNIS_MODEL_API_KEY` still works as a dev override). Set `OMNIS_GATEWAY_CONFIG` to a config whose `aliases.voice` is `gpt-realtime-2.1`.
2. `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk cargo build --manifest-path apps/watchdog/Cargo.toml`; `export OMNIS_WATCHDOG_BIN=apps/watchdog/target/debug/omnis-watchdog`.
3. From `apps/shell`: `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk ./ui/node_modules/.bin/tauri dev`. Tray icon appears; `Cmd+Shift+Space` opens the window.
4. Hold `Ctrl+Alt+Space`, say "find the PDFs I downloaded this week and summarise them in a doc" (composite: files search → docs create). Watch the timeline; the orb narrates milestones.
5. Ask for a tier-2 action ("send that doc to <your own address>"): the read-back is spoken; say "yes". Then ask to delete a file: the voice must send you to the confirm sheet, and a spoken yes must do nothing.
6. Say "stop" mid-sentence: audio cuts and the task is cancelled. Press `Ctrl+Opt+Shift+Backspace`: everything halts.
7. Switch persona (e.g. Velvet → Bold): delivery changes; repeat step 5 and confirm the same confirmations appear.
8. In the webview network panel, confirm only the ephemeral `ek_` secret appears (on `/v1/realtime/calls`) and that the session accepted `reasoning.effort`.

Record the outcome here; then gate 3 is PASSED.
