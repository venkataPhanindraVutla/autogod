# `omnis-voice`

**Owning task:** T-420 (ADR-0009, ADR-0010). The binary `omnis-voice-helper` for Windows and Linux: local voice over the same appendix A protocol as the Swift helper (`../../macos-voice`), so the shell, the UI and the daemon do not change. The shell finds it through `OMNIS_VOICE_HELPER`, exactly as on macOS.

| Piece | Windows | Linux |
|---|---|---|
| Capture and playback | cpal (WASAPI) | cpal (ALSA; PulseAudio and PipeWire through the ALSA pulse plugin, `libasound2-plugins`) |
| Echo cancellation | the default *communications* capture endpoint (best effort: cpal cannot set the stream category) | the PulseAudio/PipeWire `echo-cancel` source when the module is loaded (`pactl list short sources`, selected with `PULSE_SOURCE`); otherwise off, reported once, and push-to-talk is what keeps the helper from hearing itself |
| Neutral voice (every `neutral` segment) | `Windows.Media.SpeechSynthesis` (OneCore voices); PCM goes through the queue | speech-dispatcher over its SSIP socket (started on first use, like libspeechd). The daemon plays the audio; begin and end events drive `speak.segment` and `speak.done`; `STOP` flushes at once. Text never appears in an argv. |
| Listening | the sidecar (Parakeet via sherpa-onnx) | the same |
| Persona voices | the sidecar (Kokoro via kokoro-onnx; Qwen3-TTS is not available, see the sidecar README) | the same |

macOS keeps the Swift helper; this crate also builds there (dev and tests, fake devices only), where the neutral voice is "unavailable".

## What differs from the Swift helper
- `listen.start` with `engine: "apple"` fails with `stt_unavailable`. `status.stt_engines` is `["parakeet"]` while the sidecar is starting or ready, else `[]`.
- `models.install` treats `apple-stt` and `apple-stt:<locale>` as already done (progress 1.0); the rest goes to the sidecar, which skips models of the other engine family.
- The helper reads the sidecar's `status.engines`. An engine reported `false` is skipped at once with `fallback_reason: "model_missing"`, so a `designed` persona costs no round trip on a platform with no Qwen.
- A neutral segment with no working system voice emits `error {code: "native_tts_unavailable"}` and the job still finishes. **It is never sent to the sidecar** (neutral text, the tier-2 read-back among it, must be spoken verbatim by the OS voice). The brief's "Piper through the sidecar as the fallback" is not implemented because it contradicts this invariant; see the PR notes.
- `error voice_processing_unavailable` is reported once per process when the capture path has no echo cancellation. On Linux that is the normal case without `module-echo-cancel`.
- Everything else (framing, limits, error codes, `speak.done {interrupted}`, the 450 ms first-audio budget, restart-once sidecar supervision, `stop` and barge-in flushing the one queue) is ported from `macos-voice/Sources` and tested by the same cases.

## Modes
`--voice` (long-lived), `--record <path> <seconds>` (16 kHz mono WAV from the default microphone), `--transcribe <wav> [glossary.txt]` (Parakeet through the sidecar, for the bench), and `--fake-sidecar` (a test double, see below).

## Layout
`core.rs` the single-threaded controller (commands, speaker, listening, sidecar events); `proto.rs` parsing and the writer; `playq.rs` the playback queue and the fake device; `device.rs` cpal output and input; `echo.rs` capture source choice; `native*.rs` the system voices; `sidecar.rs` appendix B supervision; `input.rs` microphone and fixture input; `fake_sidecar.rs` the sidecar double; `pcm.rs` resampling, base64 and WAV (no extra dependencies).

## Test mode
`OMNIS_VOICE_FAKE=1` replaces devices and the system voice, as on macOS: `OMNIS_VOICE_FAKE_INPUT` (a WAV fed as the microphone), `OMNIS_VOICE_FAKE_NATIVE_MS`, `OMNIS_VOICE_TTFA_MS`, and `OMNIS_VOICE_FAKE_SIDECAR` (an executable, or `self` to run this binary's `--fake-sidecar`, which honours `FAKE_SIDECAR_LOG`, `_DELAY_MS`, `_FIRST_PCM_MS`, `_MODE`, `_ENGINES_OFF`, `_TONE`). The fake sink emits `fake.audio {tag, samples}` per block.

## Tests
```sh
# macOS or Linux (macOS needs SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk)
cargo test -p omnis-voice                 # unit tests + tests/protocol.rs (fake devices, every OS)
cargo check -p omnis-voice --target x86_64-pc-windows-msvc --all-targets   # Windows: compile-checked only
docker/linux-voice-test.sh                # from the repo root: the above in a container, then tests/live.rs
```
`tests/live.rs` (gated by `OMNIS_LINUX_VOICE_LIVE=1`, run by `docker/linux-voice-session.sh`) uses a PulseAudio null sink and null source and speech-dispatcher with espeak-ng, and records the sink's monitor with `parec`: a neutral line is audible; `stop` silences speech-dispatcher within 50 ms; persona PCM from the fake sidecar plays through cpal; the microphone reaches the sidecar as 16 kHz PCM; the echo-cancel source is selected when the module is loaded. Nothing downloads a model.

The Windows adapter (`native_windows.rs`) is only compile-checked here; the manual steps are in `tasks/TODO.md`.
