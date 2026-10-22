# T-308 Local voice front-of-house (daemon turn loop, personas, shell wiring)

| Field | Value |
|---|---|
| Phase | Phase 3 follow-up (ADR-0009) |
| Depends on | ADR-0009, T-301, T-302, T-305 |
| Target path | `packages/harness/src/voice`, `packages/harness/src/ipc` (new methods), `packages/persona-catalog`, `apps/shell/ui/src/voice`, `apps/shell/ui` settings, `apps/shell/src-tauri/src` |
| Size | L |
| Runs in parallel with | T-307 (use a fake helper that speaks ADR-0009 appendix A) |

## Goal
Voice in `local` mode:
1. The push-to-talk transcript comes from the helper.
2. The daemon decides what to say and calls the three tools.
3. The helper speaks: persona lines in the persona voice, everything neutral in the macOS voice.

The Realtime path keeps working as `voice.mode = 'realtime'`.

## Requirements
1. **IPC `voice.local_config {persona_context}`.** Returns `{glossary, stt_engine, native_voice, persona:{id, strategy, ref_voice?, instruct?, kokoro_voice?, speed}, mode}`. Use `resolvePersona`, the context fallbacks, `cleanGlossary`, and the settings below.
2. **IPC `voice.turn {conversation_id, transcript, persona_context}`.** A short tool-calling conversation through `ModelGateway` with the `fast` alias.
   - **Prompt:** the same front-of-house instructions as T-301, plus the persona's text style.
   - **Tools:** exactly `delegate`, `status`, `cancel`. Execute them through the existing mapping (`task.submit {source:'voice'}`, `task.status`, `task.cancel`).
   - **Reply:** `{segments}` from `renderUtterance`.
   - **History:** at most 12 turns per conversation, in memory only, dropped on close. Never logged with content.
   - **Approvals:** the model gets no approve tool. Approvals stay on `voice.tool_call {tool:'approve'}` with the T-301 rules.
3. **Persona catalog.**
   - Add `local_voice: {design_prompt, kokoro_voice}` per persona. Data, not code.
   - `design_prompt` describes a synthetic adult female voice and its delivery. Example for Velvet: low, warm, slow, intimate voice quality; never sexual content.
   - Custom personas get one built from the validated custom style.
   - Extend `validateCustomStyle` and the schema checks so design prompts reject sexual content, roleplay, relationship framing and real-person or celebrity names.
   - Add `localDelivery(persona, sliders, options)` next to `sessionDelivery`.
   - Persona stays out of policy, runtime, executor, taint and recipes. Extend `persona-invariance.test.ts` to cover `voice.turn` and `voice.local_config`.
4. **Tauri shell.**
   - **Supervision:** supervise `$OMNIS_VOICE_HELPER --voice` (binary `omnis-voice-helper` from T-307) as a process-group leader, with restart backoff like the daemon. The kill switch and quit stop it together with the daemon. Pass `OMNIS_SPEECH_SIDECAR` through.
   - **Commands:** `voice_io_send(cmd)` accepts only appendix A commands, with field validation (glossary caps, text ≤2,000 chars per segment, ≤20 segments).
   - **Events:** helper events are forwarded to the webview as `voice-io`.
   - **Allowlist:** regenerate it for the new IPC methods.
5. **UI.** `createLocalVoiceClient` has the same surface as `createVoiceClient`. `VoicePanel` picks the client by `voice.mode`.
   - Press: `stop`, then `listen.start(engine, glossary)`.
   - Release: `listen.stop`.
   - On `listen.final`:
     - a stop phrase cancels;
     - if a voice approval is pending, relay `approve` and speak the reply neutrally;
     - otherwise call `voice.turn` and `speak` the returned segments.
   - Narration: `speak` the segments directly, with no model call.
   - Orb states map from helper events.
6. **Settings and audition.**
   - **Settings:** voice mode (local/realtime); STT engine (apple/parakeet); native voice (list from `voices.native`); persona strategy (designed/instruct/kokoro/native); models section with sizes and an explicit Install button that sends `models.install`; "Prepare voices", which runs `persona.prepare` for each persona.
   - **Audition:** plays three fixed lines for each persona through the current engine, plus a neutral line in the native voice.
7. **Tests.** Fake gateway, fake helper and fake IPC; no audio and no network.
   - Rust: supervisor restart and kill, command validation.
   - UI: the press/release/final flows, approval relay, narration speaking without a model.
   - Harness: `voice.turn` tool mapping, tier-3 refusal, history cap, no transcript content in logs.

## Acceptance
- [ ] `voice.turn` exposes only the three tools; a model attempt to approve or call anything else is refused (tests).
- [ ] Voice never approves tier 3; tier 2 still needs the exact read-back, which is spoken from its text in the neutral register (tests).
- [ ] Persona invariance extended to the local path (test).
- [ ] Helper supervised and stopped by the kill switch (Rust test).
- [ ] Realtime mode unchanged (existing tests green).
- [ ] Lint, typecheck, full suite green; READMEs updated with the manual live check in local mode.
