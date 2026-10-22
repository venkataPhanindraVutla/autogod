# T-028 Dictate voice mode: local transcription straight into the agent (owner request)

| Field | Value |
|---|---|
| Phase | Live-run change (owner request, 2026-10-22) |
| Depends on | T-307, T-308, T-305 |
| Target path | `apps/shell/ui/src/voice/*`, `apps/shell/ui/src/host/VoiceHost.tsx`, `apps/shell/ui/src/ipc/controller.ts` (and `App.tsx` wiring), `apps/shell/ui/src/settings` / `VoiceSettings.tsx` (mode picker), `apps/shell/src-tauri/src/settings.rs` (mode validation and defaults) |
| Size | M |

## Goal
The owner wants voice to be dictation only. Push-to-talk records, the local transcriber (`omnis-voice-helper`, engine `apple` or `parakeet`) produces text, and that text goes to the agent exactly like text typed in the command bar. No model call happens for voice: no Realtime session, no `voice.turn`, and no speech output.

## Requirements
1. **New mode.** `voice.mode` gains `dictate`, so the modes are `local | realtime | dictate`.
   - **Settings in Rust** (`settings.rs`): `validate_voice` accepts `dictate`. `voice_defaults` returns `dictate` instead of `local` wherever it returned `local`. Where the voice helper is not installed, keep today's fallback.
   - **UI settings** (`localSettings.ts` `normalizeSettings` and the types): keep `dictate`. An unknown value still normalises as today, but a stored `dictate` must survive.
2. **Dictate client.** Add a client, for example `createDictateVoiceClient` next to `localClient.ts`, that re-uses the helper link from the local client:
   - **Push-to-talk press:** send `stop` to flush playback, then listen with the configured STT engine and contextual strings, as the local client does.
   - **Release, final transcript:**
     - Trimmed and empty: back to idle.
     - The stop phrase: cancel the active task, the same as the local client's `stop()`.
     - Anything else: hand the text to the shell controller's submit path, which already sends `task.answer` when the active task has a question and `task.submit` otherwise. The source is `voice`.
     - Extend `ShellActions.submit` and the controller with an optional `source: 'text' | 'voice'`, default `'text'`. Check that `voice` is in `TASK_SOURCES` in `packages/harness/src/ipc/methods.ts`, and do not change the harness.
   - **Never:** call `voice.turn`, `voice.tool_call` with `approve`, or Realtime, and never send `speak` or produce audio. Approvals in dictate mode happen only on the confirm sheet.
   - **Orb states:** `idle`, then `listening`, then `thinking` while the submit call is in flight, then `idle`. Errors go to `onError` ("Voice is unavailable; the text bar still works.").
   - Transcripts are never logged or stored, the same as the local client.
3. **Wiring.** `VoicePanel`/`VoiceHost` picks the dictate client when `mode === 'dictate'`. The dictate client needs the controller's submit action; pass it in from `App.tsx`. Narration events are ignored in dictate mode.
4. **Settings UI.** The voice mode picker shows "Dictate (on-device, text only)" first, then the existing two options.
5. **Tests** (fake helper link and fake bridge only):
   - The final transcript leads to `task.submit` with `source: 'voice'`.
   - When the active task has a question, the transcript leads to `task.answer`.
   - An empty transcript makes no call.
   - The stop phrase cancels.
   - No `voice.turn`, `voice.tool_call` approve or `speak` command is ever sent.
   - Rust: `dictate` is accepted, the default is `dictate` where it used to be `local`, and an unknown mode is still rejected.
   - The existing local and realtime tests stay green. Update any test that asserted `local` as the default.

## Acceptance
- [ ] `pnpm lint`, `pnpm typecheck`, `pnpm test` and `cargo test` in `apps/shell/src-tauri` are green.
- [ ] Live, the integrator checks: hold to talk, then a spoken request appears as a task in the timeline, with no network voice traffic.
