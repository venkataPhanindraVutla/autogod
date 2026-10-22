# ADR-0009 — Local voice input and output

**Status:** Accepted · **Date:** 2026-10-22 · **Amends:** ARCHITECTURE.md §5 (voice transport), T-301

## Context
T-301 runs voice through OpenAI Realtime: audio goes to OpenAI, and one model listens, talks and calls the three tools. The owner wants the speaking voice to be open source (persona voices), every other spoken line to use the macOS system voice, and listening to be on-device, either open source or a native macOS option.

Research on 2026-10-22 (three agents; sources in the session record) found:
- **Listening:**
  - macOS 26 ships `SpeechAnalyzer`. `DictationTranscriber` is the module that honours `AnalysisContext.contextualStrings`, our glossary.
  - The best open-source option is Parakeet TDT 0.6B v3 (CC-BY-4.0, about 0.2 s for a short clip on M-series).
- **Speaking:**
  - Qwen3-TTS (Apache-2.0) is the only commercial-licence model whose voice can be designed from a text description.
  - The 1.7B models take style instructions. They were measured at RTF ≈0.8 on an M5 Pro, so live use on this M2 Air (16 GB) is doubtful. The 0.6B Base model can clone a reference clip.
  - Kokoro-82M (Apache-2.0) is fast but has no style control.
- **Toolchain on this machine:**
  - SwiftPM is broken in the Command Line Tools install (dyld symbol error in `swift-package`), and Homebrew is the x86_64 install. So the Swift-package libraries (TTSKit, speech-swift, FluidAudio) cannot be built here.
  - `uv` and an aarch64 CPython are installed. The Tauri shell is native arm64.

## Decision
1. **Audio stays on the Mac.** Default voice mode is `local`. OpenAI receives only transcript text, through `ModelGateway` (`store:false`).
2. **Listening engines** (setting `voice.stt`):
   - `apple` (default) uses `SpeechAnalyzer` in the Swift helper. `DictationTranscriber` is used when a glossary is present and `SpeechTranscriber` otherwise; the bench decides whether to keep that split.
   - `parakeet` uses Parakeet TDT 0.6B v3 via `parakeet-mlx` in the speech sidecar. Its CC-BY-4.0 attribution goes in About.
   - The bench result (below) sets the shipped default.
3. **Speaking:**
   - Every segment `renderUtterance` marks `neutral` is spoken by the macOS system voice (`AVSpeechSynthesizer`). That covers tier-3 text, errors, recipients, paths, amounts and the tier-2 read-back. The read-back is therefore spoken from the exact text and never passes through a model.
   - Persona segments use Qwen3-TTS in the speech sidecar.
     - Default strategy is `designed`. At setup, Qwen3-TTS VoiceDesign 1.7B renders one reference clip per persona from its design prompt (`<OMNIS_SPEECH_HOME>/voices/<persona>-<hash>.wav`, default `~/.omnis/speech/voices/`). Live speech uses the 0.6B Base model cloning that clip.
     - Strategy `instruct` (1.7B CustomVoice with the persona's style instruction, live) is allowed only if the bench shows it meets the latency budget on the user's Mac.
     - Kokoro-82M is the per-utterance fallback when Qwen is not installed, not warm or over budget. The native voice is the last resort.
   - Every designed voice is synthetic and owned by us. Cloning recordings of real people stays out of scope, and the validator rejects design prompts that name a real person.
4. **Front-of-house brain:** the daemon handles it, not the UI.
   - A new IPC method `voice.turn {transcript, persona_context}` runs a short conversation with the `fast` alias. It offers the same three tools, which it executes directly (they map to `task.*` as today), and it returns reply text as segments.
   - Narration events are spoken directly, with no model call.
   - Approvals keep the T-301 rules unchanged: a transcript is relayed via `voice.tool_call {tool:'approve'}`, voice never approves tier 3, and tier 2 needs the exact read-back.
5. **Processes:**
   - A separate Swift binary, `omnis-voice-helper` (`packages/tools/native-os/helpers/macos-voice/Sources/`), runs a long-lived `--voice` mode. It is compiled with `swiftc` against the macOS 26 SDK and imports AVFAudio and Speech directly (`SpeechAnalyzer` is Swift-only, so it cannot use the main helper's libSystem-only runtime loading; verified to compile and run here). The main helper stays libSystem-only. The shell finds the binary through `OMNIS_VOICE_HELPER`. The voice binary does mic capture (AVAudioEngine with voice processing for echo cancellation), native STT, native TTS and one ordered playback queue.
   - The helper spawns and owns the speech sidecar `omnis-speech`. That is an arm64 Python process in a `uv` environment under `~/.omnis/speech`, with models under `~/.omnis/models`. It returns PCM to the helper for playback.
   - The Tauri shell supervises the helper (restart with backoff, killed by the kill switch) and exposes allowlisted commands to the UI.
   - Node never spawns Python.
6. **Models:**
   - Downloaded only after consent in Settings, from pinned Hugging Face repos and revisions with SHA-256 checks (`apps/speech-sidecar/models.lock.json`).
   - Never committed. Never fetched by tests.
7. **The Realtime path stays** as `voice.mode = 'realtime'` until a later ADR removes it. Gate-3 tests keep covering it.

## Latency budget (warm, measured on the user's Mac by the bench)
| Step | Budget |
|---|---|
| PTT release → final transcript | ≤ 300 ms |
| Narration text → first audio | ≤ 500 ms |
| PTT release → first audio of a chat reply | ≤ 1.5 s |
| Persona engine time-to-first-audio | ≤ 450 ms, else the sentence falls back to Kokoro/native |

## Bench and audition
`pnpm voice:bench` is manual and opt-in (`OMNIS_VOICE_LIVE=1`). It writes `tasks/reports/voice-bench.md`.
- **STT:** WER and latency for `apple` vs `parakeet` on a set of 40 phrases the owner records: names from the glossary, paths, email addresses, amounts, "yes", "no" and "stop".
- **TTS:** time-to-first-audio, RTF and peak RSS for each persona strategy.

The Settings audition plays the same three lines in each persona per engine. The owner picks voices by ear.

## Consequences
- Audio never leaves the machine, and the read-back is spoken verbatim.
- Voice now works with the OpenAI text API alone. The Realtime model and ephemeral secrets are only needed in `realtime` mode.
- Costs:
  - We own barge-in and echo handling. PTT press always flushes playback.
  - We ship a Python sidecar and about 3–4 GB of optional model downloads.
  - Persona styling is fixed per designed clip rather than steered per sentence.
- Personas still change delivery only. Policy, taint, runtime and recipes never see them, and the persona-invariance tests extend to `voice.turn`.

## Appendix A — helper `--voice` protocol (JSON lines over stdio; integrator-owned)
All messages carry `id` (the caller's request id; events about a request echo it). Audio never crosses this protocol; only the helper touches devices.

Framing:
- A command line is `{"id", "cmd", ...fields}`.
- A direct reply is `{"id", "ok": true|false, ...fields}`, with no `event` key; failures add `code` and `message`.
- An event line is `{"id"?, "event": "<name>", ...fields}`. `id` echoes the request it belongs to and is absent for unsolicited events such as `speech.detected`.
- The shell adds one synthetic event of its own, `{"event":"helper.exited"}`.

**Commands (shell → helper)**
| `cmd` | Fields | Reply / events |
|---|---|---|
| `status` | — | `{ok, stt_engines:[...], sidecar:'absent'\|'starting'\|'ready'\|'failed', models:{name:installed\|missing}}` |
| `listen.start` | `engine:'apple'\|'parakeet'`, `locale`, `glossary: string[]` (≤200, each ≤60 chars) | events `listen.partial {text}`, then `listen.final {text, engine, ms}` after `listen.stop` |
| `listen.stop` | — | `listen.final` |
| `speak` | `segments:[{text, register:'persona'\|'neutral'}]`, `persona:{id, strategy:'designed'\|'instruct'\|'kokoro'\|'native', ref_voice?, instruct?, kokoro_voice?, speed}`, `native_voice`, `volume` | events `speak.started`, `speak.segment {index, engine, ttfa_ms, fallback_reason?}`, `speak.done` |
| `stop` | — | flushes playback and pending synthesis; `{ok}` |
| `voices.native` | — | `{voices:[{id, name, language, quality}]}` |
| `persona.prepare` | `persona_id`, `design_prompt` | events `prepare.progress`, `prepare.done {ref_voice}` |
| `models.install` | `names: string[]` (consent already given in UI) | events `models.progress`, `models.done` |

**Events (helper → shell)**
- `speech.detected`: VAD; used for barge-in when the session is held open.
- `error {code, message}`: no transcript or audio content in messages.

## Appendix B — helper ↔ sidecar
Envelope: commands are `{cmd, id?, ...}`; replies and events are `{event, id|segment_id, ...}`; errors are `{event:"error", code, message}`.

JSON lines over the sidecar's stdio. PCM is base64 16-bit mono at the model's rate, sent in chunks of ≤100 ms.
- Commands: `synth {segment_id, text, strategy, ref_voice?, instruct?, kokoro_voice?, speed}` → `pcm {segment_id, rate, data, final}`; `cancel {segment_id?}`; `transcribe {pcm, rate, glossary}` → `transcript {text, ms}`; `design {persona_id, prompt}` → `designed {path}`; `install {names}`; `status`.
- The sidecar never reads the microphone or plays audio itself.

## Appendix C — accepted additions (T-307, T-308)
- `listen.start` replies with `engine` and `module` (`speech` or `dictation`).
- `speak.done` carries `interrupted: true` after a stop or barge-in.
- `speak.segment.fallback_reason` is present only when a fallback happened. Values: `sidecar_absent`, `sidecar_not_ready`, `ref_voice_missing`, `model_missing`, `ttfa_exceeded`, `sidecar_crashed`.
- `prepare.progress` carries `stage`. `models.progress` carries `name` and `fraction`.
- `models.install` accepts `apple-stt` and `apple-stt:<locale>`, which the helper handles itself. It also accepts the sidecar keys in `models.lock.json`.
- The helper has extra one-shot modes, `--record <path> <seconds>` and `--transcribe <wav> [glossary.txt]`, used by the bench.
- New IPC: `voice.close {conversation_id}` drops that conversation's history. `voice.local_config` also takes optional `settings` and also returns `design_prompt` and `design_prompt_hash`.
- From T-420, in the Rust `omnis-voice-helper` (Windows and Linux):
  - `listen.start` with engine `apple` fails with `stt_unavailable`, and `status.stt_engines` lists `parakeet` or nothing.
  - The helper reads the sidecar's `status.engines` and skips unavailable engines at once (`fallback_reason: model_missing`).
  - New error codes: `native_tts_unavailable` (no OS voice; the neutral text is still never sent to the sidecar) and `voice_processing_unavailable` (no echo cancellation; reported once).
  - Fake mode emits `fake.audio` events for tests.
