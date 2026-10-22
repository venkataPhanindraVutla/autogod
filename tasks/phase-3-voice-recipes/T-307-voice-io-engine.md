# T-307 Voice I/O engine (helper `--voice` mode and speech sidecar)

| Field | Value |
|---|---|
| Phase | Phase 3 follow-up (ADR-0009) |
| Depends on | ADR-0009, T-300 (helper), T-302 (renderUtterance registers) |
| Target path | `packages/tools/native-os/helpers/macos-voice/Sources/` (new binary `omnis-voice-helper`), `apps/speech-sidecar/` (new) |
| Size | L |
| Runs in parallel with | T-308 (shared contract: ADR-0009 appendices A and B) |

## Goal
A long-lived helper process that listens and speaks entirely on the Mac:
- **Listening:** Apple `SpeechAnalyzer` in the helper, or Parakeet in the sidecar.
- **Neutral lines:** spoken by the macOS system voice.
- **Persona lines:** spoken by Qwen3-TTS (designed reference clip + 0.6B Base clone), falling back to Kokoro, then to the native voice.

## Requirements
1. **`omnis-voice-helper --voice` (separate Swift binary, `swiftc` only, macOS 26 SDK, direct `import AVFAudio`/`import Speech`; no SwiftPM; the main helper is untouched).**
   - **Protocol:** JSON lines on stdin/stdout, exactly appendix A of ADR-0009.
   - **One audio graph:** `AVAudioEngine`, input with voice processing enabled (echo cancellation), and one ordered playback queue fed by native TTS buffers (`AVSpeechSynthesizer.write`) and sidecar PCM.
   - **`stop`:** flushes the queue and cancels pending synthesis within 50 ms.
   - **`listen.start`:** a new `listen.start` while speaking flushes playback first (barge-in).
2. **STT `apple`:**
   - Uses `SpeechAnalyzer` (macOS 26) with `DictationTranscriber` when a glossary is given (`AnalysisContext.contextualStrings`); otherwise `SpeechTranscriber`. Feed buffers in `bestAvailableAudioFormat()`.
   - A forum report says the streaming input path can fail. If it does on 26.6, buffer the utterance and analyze it on `listen.stop`.
   - Install locale assets through `AssetInventory` only on `models.install`. If assets are missing, `listen.start` returns `error {code:'stt_assets_missing'}`.
3. **STT `parakeet`:** the helper buffers 16 kHz PCM and sends `transcribe` to the sidecar on `listen.stop`.
4. **Speak routing, per segment:**
   - `neutral` always goes to the native voice. `native_voice` is an id from `voices.native`; if it is empty, use the best installed voice for the locale.
   - `persona` goes through the persona's strategy chain: `designed`/`instruct` → `kokoro` → `native`.
   - A segment falls back when the sidecar is not ready, the model is missing, or time-to-first-audio exceeds 450 ms. Fallback is decided before any audio of that segment plays; there is no mid-segment switch.
   - Report each segment's `engine`, `ttfa_ms` and `fallback_reason`.
5. **Sidecar (`apps/speech-sidecar`, Python ≥3.11, `uv` project, aarch64):**
   - **Protocol:** appendix B.
   - **Engines:** behind small interfaces: `QwenDesigned` (VoiceDesign 1.7B renders the clip; 0.6B Base clones it live), `QwenInstruct`, `Kokoro`, `Parakeet`. Real engines live in the `models` extra and are imported lazily.
   - **Pins:** model pins go in `models.lock.json` (repo, revision, files, sha256). Leave the sha256 values as `"PIN"`; the integrator fills them.
   - **Files:** the sidecar writes only under `OMNIS_SPEECH_HOME` (default `~/.omnis/speech`) and `~/.omnis/models`.
   - **Who spawns it:** the helper, as `uv run --project <dir> omnis-speech` (path from `OMNIS_SPEECH_SIDECAR`). Restart once on crash; after that, report `sidecar:'failed'`.
6. **Design prompts:** `persona.prepare` validates the prompt length (≤400 chars) and rejects prompts that name a real person (reuse the check list given to it; the catalog validator in T-308 is the main gate). It caches the clip by prompt hash.
7. **Bench (`apps/speech-sidecar/bench/`, manual, `OMNIS_VOICE_LIVE=1`):**
   - `record` walks the owner through `phrases.json`: 40 phrases covering names, paths, emails, amounts, "yes", "no" and "stop". It uses helper `--record <path> <seconds>`, a one-shot mode like `--pty`.
   - `run` measures the following and writes `tasks/reports/voice-bench.md`:
     - STT WER and latency for each engine;
     - TTS time-to-first-audio, RTF and peak RSS for each strategy;
     - the fallback rate.
8. **Tests (no mic, speakers, network, real models or home directory):**
   - **Helper:** `OMNIS_VOICE_FAKE=1` replaces devices and STT with fakes (input from a fixture WAV, output to a null sink with timing) and replaces the sidecar with a fake script. Cover: protocol round trips; ordered playback; `stop` flushes; barge-in flush on `listen.start`; per-segment fallback when the fake sidecar is slow or missing; neutral never goes to the sidecar.
   - **Sidecar:** pytest with fake engines covering protocol framing, cancel, chunk size, the design cache and lazy imports (importing the package without the `models` extra works).

## Acceptance
- [ ] Appendix A/B shapes covered by tests on both sides; any protocol change is reported to the integrator, not made.
- [ ] Neutral segments never reach the sidecar (test).
- [ ] `stop` flushes within 50 ms in fake mode (test).
- [ ] Fallback chain and reasons reported per segment (tests).
- [ ] `pnpm --filter @omnis/speech-sidecar test` runs pytest under uv; lint, typecheck and the full suite are green.
- [ ] README for both: build, run, manual live check, bench steps, licences (Qwen3-TTS Apache-2.0, Kokoro Apache-2.0, Parakeet CC-BY-4.0 attribution).
