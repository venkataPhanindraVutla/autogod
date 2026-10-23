# `packages/tools/native-os/helpers/macos-voice`

**Owning task:** T-307 (ADR-0009). `omnis-voice-helper`: a separate Swift binary for local voice. Listening and speaking happen on the Mac; audio never crosses the protocol. The main helper (`../macos-swift`, libSystem only) is untouched. The shell finds this binary through `OMNIS_VOICE_HELPER`.

Unlike the main helper, this one imports Foundation, AVFAudio and Speech directly: `SpeechAnalyzer` is Swift-only.

## Build
Through the shared `swiftc()` helper only (there is no SwiftPM here). It picks `MacOSX26.5.sdk` (the newest SDK that compiles; the 27 SDK does not), and the sources need Swift 5 language mode:
```sh
SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.sdk arch -arm64 /usr/bin/swiftc \
  -swift-version 5 -parse-as-library -o omnis-voice-helper Sources/*.swift
```
Tests build it with `buildVoiceHelper()` in `native-os/server/src/testing/voice-helper.ts`.

## Modes
- `--voice`: long-lived. JSON lines on stdin and stdout (ADR-0009 appendix A). Closing stdin stops it and its sidecar.
- `--record <path> <seconds>`: one shot. Writes a 16 kHz mono 16-bit WAV from the microphone and prints `{"ok":true,"path":...,"seconds":...}`.
- `--transcribe <wav> [glossary.txt]`: one shot Apple STT on a file, for the bench. Prints `{"ok":true,"text":...,"ms":...}`.

## Protocol envelope
The framing is pinned in ADR-0009 appendix A:
- Command: `{"id": "<string>", "cmd": "<name>", ...}`. The `id` is required.
- Direct reply: `{"id", "ok": true|false, ...}` with no `event` key; a failure adds `code` and `message`. `listen.start` adds `engine` and `module` (`speech` or `dictation`). `status` adds `stt_engines`, `sidecar`, `models`. `voices.native` adds `voices`.
- Events: `{"event": "<name>", "id": "<command id>", ...}`: `listen.partial {text}`, `listen.final {text, engine, ms}`, `speak.started`, `speak.segment {index, engine, ttfa_ms, fallback_reason?}`, `speak.done {interrupted?}`, `prepare.progress {stage}`, `prepare.done {ref_voice}`, `models.progress {name, fraction}`, `models.done {models}`, `speech.detected`.
- Asynchronous failure (after the command was acknowledged, or with no command): the event `error {id?, code, message}`. Codes: `bad_json`, `bad_command`, `bad_request`, `too_large`, `stt_assets_missing`, `stt_unavailable`, `stt_timeout`, `not_listening`, `no_input_device`, `audio_unavailable`, `voice_processing_unavailable` (playback works without echo cancellation), `listen_failed`, `sidecar_absent`, `sidecar_unavailable`, `sidecar_crashed`, `sidecar_failed`, `install_failed`, and any sidecar code passed through. No transcript, reply text or audio appears in a message.
- `speak.done` carries `interrupted: true` when `stop`, or a barge-in `listen.start`, flushed the job.
- `models.install` accepts `apple-stt` or `apple-stt:<locale>` (handled here through `AssetInventory`; the only place assets are installed). Other names go to the sidecar.

## Behaviour
- One audio graph: `AVAudioEngine` with voice processing on the input node (echo cancellation) and one ordered playback queue. Native TTS (`AVSpeechSynthesizer.write`) and sidecar PCM are resampled to 24 kHz mono and queued in order.
- `stop` flushes the queue and cancels pending synthesis, native and sidecar, on the same turn. `listen.start` while speaking does the same first.
- Routing per segment: `neutral` is always the macOS voice (`native_voice`, else the best installed voice for the locale). `persona` walks `designed|instruct` then `kokoro` then `native`. An attempt falls back when the sidecar is not ready or absent, the model is missing, the sidecar errors, or its first audio takes over 450 ms. The decision is made before any audio of the segment is queued; there is no mid-segment switch.
- STT `apple`: `SpeechTranscriber`, or `DictationTranscriber` with `AnalysisContext.contextualStrings` when a glossary is given. Audio is fed in `bestAvailableAudioFormat`. If streaming fails, the buffered utterance is analysed whole on `listen.stop`. STT `parakeet`: 16 kHz PCM is buffered and sent to the sidecar as `transcribe` on `listen.stop`.
- The sidecar starts at launch (`uv run --project $OMNIS_SPEECH_SIDECAR omnis-speech`; `OMNIS_UV` overrides the uv path), restarts once after a crash, then reports `sidecar: failed`.

## Test mode
`OMNIS_VOICE_FAKE=1` replaces devices, Speech and the system voice. Also read in this mode: `OMNIS_VOICE_FAKE_INPUT` (WAV fed as the microphone), `OMNIS_VOICE_FAKE_TRANSCRIPT`, `OMNIS_VOICE_FAKE_ASSETS=missing`, `OMNIS_VOICE_FAKE_NATIVE_MS`, `OMNIS_VOICE_TTFA_MS` (the 450 ms budget), `OMNIS_VOICE_FAKE_SIDECAR` (an executable script run in place of `uv run`). The fake sink plays each block for its real duration and emits `fake.audio {tag, samples}` per block so ordering and `stop` timing can be asserted. Tests: `packages/tools/native-os/server/src/voice-helper.test.ts`.

## Manual live check (needs the owner at the Mac)
1. Build the binary (above) and, for persona voices, set up the sidecar and models (`apps/speech-sidecar/README.md`).
2. `export OMNIS_VOICE_HELPER=$PWD/omnis-voice-helper OMNIS_SPEECH_SIDECAR=$PWD/../../../../../apps/speech-sidecar`
3. Run `$OMNIS_VOICE_HELPER --voice` and type these lines (grant Microphone and Speech permissions when macOS asks):
   - `{"id":"1","cmd":"status"}` shows `sidecar` moving from `starting` to `ready`.
   - `{"id":"2","cmd":"models.install","names":["apple-stt"]}` installs the locale assets; then `{"id":"3","cmd":"listen.start","engine":"apple","locale":"en-US","glossary":["Priya"]}`, say a sentence, `{"id":"4","cmd":"listen.stop"}` prints `listen.partial` and `listen.final`.
   - `{"id":"5","cmd":"speak","segments":[{"text":"Send two hundred dollars to account 4417?","register":"neutral"},{"text":"Sure, one moment.","register":"persona"}],"persona":{"id":"velvet","strategy":"kokoro","speed":1},"native_voice":"","volume":1}`: the first line is the macOS voice, the second the persona voice (or the native voice with a `fallback_reason` if models are missing).
   - While it speaks, send `{"id":"6","cmd":"stop"}`: audio stops at once. Send `listen.start` mid-speech: audio stops first.
   - With the speaker turned up, talk over the output: the transcript should not contain the helper's own speech (echo cancellation).
4. `omnis-voice-helper --record /tmp/t.wav 3` then `--transcribe /tmp/t.wav`.

## Offline check of the live listen path
`OMNIS_VOICE_LISTEN_FILE=<wav>` makes `--voice` read that WAV instead of the microphone while keeping the real Apple recognizer, so the streaming `listen.start` / `listen.stop` / `listen.final` path can be checked without a microphone (for example with a `say -o probe.wav --data-format=LEI16@16000 ...` file).

