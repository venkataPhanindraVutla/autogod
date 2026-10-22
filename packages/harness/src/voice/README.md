# `packages/harness/src/voice`

**Responsibility:** Realtime session minting, the delegate/status/cancel tools, voice approvals and narration. The only harness folder that may name a persona.

**Owning tasks:** T-301

**Import rules:** see `AGENTS.md` and `.cursor/rules/architecture-boundaries.mdc`.

## What it does
- `voice.session` (IPC) mints an ephemeral client secret through `ModelGateway.mintRealtimeSecret` (alias `voice`; model and reasoning effort come from gateway config). Session config: persona delivery (`sessionDelivery`), instructions, the capped entity glossary, server VAD, and exactly three tools. A second call with `previous_session_id` returns a live `session.update` (instructions, speed) when the base voice is unchanged or no audio has played; otherwise it mints a new session carrying the open voice task ids (`replaces` names the old one).
- `voice.tool_call` maps `delegate`, `status`, `cancel` to `task.submit {source:'voice'}`, `task.status`, `task.cancel`. `approve` is the UI's relay of the user's spoken yes (not a model tool): it works only for tier 2, only after that read-back was narrated, and sends the runtime's own read-back to `task.confirm {method:'voice'}`. Tier 3 and tainted confirmations are refused with "use the confirm sheet".
- Task events of voice-started tasks become `voice.narration` stream events (one short line per milestone; recipients, paths, errors and tier-3 text rendered neutral by `renderUtterance`).

## Endpoints (gateway config `realtime`, https://developers.openai.com/api/docs/guides/realtime-webrtc)
- `clientSecretsUrl` default `https://api.openai.com/v1/realtime/client_secrets` (POST, harness only)
- `callsUrl` default `https://api.openai.com/v1/realtime/calls` (POST SDP, UI only, with the ephemeral secret)

## Manual live check (real key)
1. Gateway config: `aliases.voice` set to the Realtime model; export `OMNIS_GATEWAY_CONFIG`, `OMNIS_MODEL_ENDPOINT`, `OMNIS_MODEL_API_KEY`; start `omnisd` (voice is enabled in `daemon/main.ts`).
2. Mount `<VoicePanel>` (`apps/shell/ui/src/voice`) with the real IPC, hold "Hold to talk", say "open the downloads folder": the orb goes listening, thinking, speaking; a task appears with source voice.
3. Say "stop" while it speaks: audio cuts and the task is cancelled.
4. Ask for a tier-2 action (send a message): the read-back is spoken; say "yes" to approve. Ask for a delete: the voice sends you to the confirm sheet and a spoken yes does nothing.
5. Switch persona: same-voice change applies live; a different voice takes effect at the next turn on a new session.
6. Confirm the API key appears nowhere in the UI network panel except as the ephemeral `ek_` secret on the `/calls` request, and verify `reasoning.effort` is accepted by the session (the docs page checked did not document that field).

## Local mode (T-308, ADR-0009)
- `voice.local_config` returns what the helper needs to hear and speak: capped glossary, STT engine, native voice, and the persona's delivery (`localDelivery`: strategy, Kokoro voice, `instruct`, speed) plus the design prompt and its hash. Settings come from the UI.
- `voice.turn` (`local.ts`) runs a short tool-calling loop through `ModelGateway` (`fast`). The gateway takes structured-object input, so the three tools and the reply protocol travel as `{tools, messages, json_schema}`; the model answers `{action:'tool_call', name, arguments}` or `{action:'reply', text}` (at most 4 steps). A call to anything but `delegate|status|cancel` (including `approve` or a harness method name) is answered "That tool does not exist." and never reaches the runtime. Arguments are validated by the same `voice.tool_call` schema. Reply sentences become persona-register segments.
- Approvals are unchanged: narration events (read-backs, tier-3 text, errors) are spoken directly, neutral, with no model call; the UI relays a spoken yes with `voice.tool_call {tool:'approve'}`.
- History is held in memory (12 turns per conversation, 16 conversations) and dropped by `voice.close`. Nothing in this folder logs a transcript or a reply.

## Manual live check, local mode (needs the T-307 helper and a desktop session)
1. Build the helper (`omnis-voice-helper`, see T-307) and run the shell with `OMNIS_VOICE_HELPER=<path to omnis-voice-helper>` (and `OMNIS_SPEECH_SIDECAR=<path>` for persona voices), plus the gateway env from the Realtime check above. `aliases.fast` must name a text model; `aliases.voice` is not needed in local mode.
2. In the shell, Voice settings: mode Local, engine Apple. Without `OMNIS_VOICE_HELPER`, pressing talk shows "voice engine not installed" and the text bar still works.
3. Hold the talk key and say "open the downloads folder": the orb goes listening, thinking, speaking; a task with source `voice` appears; the reply is spoken.
4. Say "stop" while it speaks: playback cuts at once and the task is cancelled.
5. Ask for a tier-2 action (send a message): the read-back is spoken by the macOS voice, word for word; say "yes" to approve. Ask for a delete: the voice sends you to the confirm sheet and a spoken yes does nothing.
6. Voice settings, System voice: the list shows each voice's quality; pick a Premium or Enhanced one if installed. Press Install on Models only if you accept the downloads, then Prepare voices, then Audition: each persona reads three lines and one neutral line.
7. Press the kill chord: the helper dies with the daemon (`pgrep -f omnis-voice-helper` shows a fresh pid after the backoff). Quit from the tray: it is gone.
8. Switch Voice mode to Realtime: the T-301 check above still works.
