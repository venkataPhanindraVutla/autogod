# T-301 Voice front-of-house

| Field | Value |
|---|---|
| Phase | Phase 3 (wave B) |
| Depends on | T-004, T-020, T-302 |
| Target path | `packages/harness/src/voice`, `apps/shell/ui/src/voice` |
| Size | L |

## Goal
Speak to Omnis: push-to-talk opens a Realtime session over WebRTC from the UI; the voice model chats, delegates work to the harness through three tools, narrates progress briefly, and can be interrupted.

## Requirements
1. **Session minting (harness):** an IPC method `voice.session {persona_context}` mints an ephemeral client secret through `ModelGateway` (alias `voice`; the OpenAI Realtime client-secrets endpoint), with session config: persona delivery from `sessionDelivery`, instructions, the entity glossary (app, contact, folder and project names from config/memory, capped), server VAD, and exactly three tools: `delegate(task_text)`, `status(task_id)`, `cancel(task_id)`. The long-lived key never leaves the harness; the secret expires in ≤60 s.
2. **Tool handling:** the UI forwards tool calls to the harness (`voice.tool_call`), which maps them to `task.submit {source:'voice'}`, `task.status`, `task.cancel` (T-020) and returns short results. Voice cannot call any other harness method.
3. **Approvals by voice:** for a tier-2 confirmation the harness produces the canonical read-back; the voice model must speak it and the user's spoken confirmation is passed as `task.confirm {method:'voice', readback}`. Tier 3 is never approvable by voice: the voice says to use the confirm sheet.
4. **Narration:** harness events become at most one short sentence per milestone; routine steps are silent; recipients, paths, amounts and tier-3 text go through `renderUtterance` (neutral register).
5. **Barge-in and cancel:** user speech interrupts playback (Realtime interruption); "stop"/"cancel" stops speech and cancels the current task through `task.cancel`.
6. **UI client (`apps/shell/ui/src/voice`):** WebRTC peer connection with the ephemeral secret, mic capture only while push-to-talk is held (or the session is open), orb state (idle, listening, thinking, speaking), data-channel tool-call relay to IPC. The PTT key event arrives from the Tauri host (T-305 provides it; until then a UI button).
7. **Fallback:** if Realtime is unavailable, the text bar works; batch transcription (`transcribe` alias) plus TTS is out of scope for this task.
8. Tests: fake gateway, fake data channel, fake IPC; no audio device and no network.

## Acceptance
- [ ] Session config contains only the three tools, persona delivery and the glossary; the client secret is short-lived and the API key never appears in IPC payloads (tests).
- [ ] Cancel stops speech and the task (test).
- [ ] A voice attempt to approve tier 3 is rejected; tier 2 without the read-back is rejected (tests through IPC).
- [ ] Persona switch reconfigures delivery only and changes no policy outcome. Instructions and speed change live through `session.update`; a different base voice cannot be changed once the session has produced audio, so a voice change closes the session and mints a new one at the next turn boundary, carrying the open task ids (tests for both paths).
- [ ] Model is the `voice` alias (configured as `gpt-realtime-2.1`, reasoning effort low); no model name appears in code.
- [ ] Lint, typecheck, full suite pass; README lists the manual live check with a real key.
