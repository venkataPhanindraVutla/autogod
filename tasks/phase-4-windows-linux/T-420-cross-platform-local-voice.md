# T-420 Cross-platform local voice

| Field | Value |
|---|---|
| Phase | Phase 4 — Windows and Linux (B15 wave C) |
| Depends on | ADR-0009, ADR-0010, T-307, T-308, T-400, T-410 |
| Target path | `packages/tools/native-os/helpers/rust/omnis-voice` (new binary `omnis-voice-helper` for Windows and Linux), `apps/speech-sidecar` (ONNX engines) |
| Size | L |

## Goal
Local voice mode on Windows and Linux uses the same ADR-0009 appendix A protocol as macOS, so the shell, UI and daemon are unchanged.

## Requirements
1. **Rust `omnis-voice-helper`.**
   - Audio and playback: capture and playback through `cpal`, a single ordered playback queue, and `stop` and barge-in flushes within 50 ms (the same tests as T-307's fake mode).
   - Echo cancellation: Windows uses the communications-mode capture stream. On Linux, try the PipeWire or PulseAudio `echo-cancel` source if present; otherwise rely on push-to-talk and document that echo cancellation is off.
   - Neutral TTS: Windows uses `Windows.Media.SpeechSynthesis` (OneCore voices). Linux uses `speech-dispatcher` (`spd-say` or its D-Bus API), with Piper through the sidecar as the fallback.
   - STT: always through the sidecar.
2. **Sidecar engines (non-Apple).**
   - Parakeet TDT 0.6B v3 through `sherpa-onnx` (or `onnx-asr`), with hotwords for the glossary.
   - Kokoro through `kokoro-onnx`.
   - Qwen3-TTS through its PyTorch CPU or ONNX path, only if the bench shows it is usable; otherwise persona voices use Kokoro voices and speed on these platforms (documented).
   - Engines are chosen by platform. MLX engines stay on Apple Silicon.
   - Licences are pinned in `models.lock.json` as in T-307.
3. **Wiring.** `voice.mode` defaults to `local` on Windows and Linux only when the voice helper and sidecar are installed; otherwise `realtime`.
4. **Tests.** Protocol tests use fake devices on all OSes. The Linux container runs live: a PulseAudio null sink, plus speech-dispatcher with `espeak-ng` for the neutral voice. The Windows TTS adapter is compile-checked and covered by trait tests. No model downloads in tests.

## Acceptance
- [ ] The appendix A protocol tests pass for the Rust voice helper; neutral segments never reach the sidecar.
- [ ] The Linux container live suite passes with a null sink and speech-dispatcher.
- [ ] The Windows target compiles; manual Windows voice steps are added to `tasks/TODO.md`.
- [ ] macOS voice is unchanged (T-307 and T-308 tests green).
