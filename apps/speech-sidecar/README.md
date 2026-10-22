# `apps/speech-sidecar`

**Owning tasks:** T-307 (ADR-0009), T-420 (the ONNX engines for Windows and Linux). The local speech sidecar `omnis-speech`: persona text-to-speech and Parakeet speech-to-text behind JSON lines on stdio. The Swift `omnis-voice-helper` spawns and owns it. Node never spawns Python, and the sidecar never touches the microphone or speakers.

## Protocol (appendix B)
JSON lines. PCM is base64 16-bit mono at the model's rate, in chunks of at most 100 ms.

| Command | Replies |
|---|---|
| `synth {segment_id, text, strategy, ref_voice?, instruct?, kokoro_voice?, speed}` | `pcm {segment_id, rate, data, final}` (the last chunk has `final: true`), or `cancelled {segment_id}`, or `error` |
| `cancel {segment_id?}` | stops that segment, or every segment |
| `transcribe {id, pcm, rate, glossary}` | `transcript {id, text, ms}` |
| `design {id, persona_id, prompt}` | `designed {id, persona_id, path, cached}` |
| `install {id, names}` | `install.progress {id, name, fraction}`, then `install.done {id, models}` |
| `status {id}` | `status {id, ready, engines, models}` |

Envelope details the appendix does not spell out (reported to the integrator): a command is `{"cmd", "id"?, ...}`; every reply is `{"event", ...}` and echoes `id` or `segment_id`; failures are `{"event": "error", "id"|"segment_id", "code", "message"}`. Messages never contain text or audio. Codes: `bad_json`, `bad_command`, `bad_request`, `bad_prompt`, `too_large`, `model_missing`, `ref_voice_missing`, `model_unpinned`, `model_unknown`, `model_hash_mismatch`, `engine_failed`.

## Layout
- `src/omnis_speech/protocol.py` framing and 100 ms chunking.
- `server.py` command handling (pure of I/O; takes engines and a `write` callable).
- `engines.py` interfaces: `QwenDesigned`, `QwenInstruct`, `Kokoro` (all `TtsEngine`), `DesignEngine`, `SttEngine` (Parakeet), `Installer`.
- `onnx_engines.py` the ONNX implementations for Windows, Linux and Intel Macs (T-420), see below.
- `real_engines.py` the MLX implementations. Every model library is imported inside a method, so the package imports without the `models` extra.
- `design.py` prompt validation (at most 400 characters, no real-person names) and the clip cache, keyed by prompt hash.
- `models.py` + `models.lock.json` pins and the installer.
- `bench/` the manual bench.

Files are written only under `OMNIS_SPEECH_HOME` (default `<data dir>/speech`, where the data dir is `~/.omnis` on macOS, `$XDG_DATA_HOME/omnis` on Linux, `%LOCALAPPDATA%\Omnis` on Windows, or `OMNIS_DATA_DIR`; clips go in `voices/<persona>-<hash>.wav`) and `OMNIS_MODELS_HOME` (default `<data dir>/models`). The ADR names `~/.omnis/voices`; the clip location moved under `OMNIS_SPEECH_HOME` to keep the sidecar's write set to the two roots in the brief.

## Build and run
```sh
cd apps/speech-sidecar
uv run --python 3.13 --project . pytest -q            # tests; fake engines only, no models
uv sync --python 3.13 --extra models                  # the real engines (large downloads of libraries, not weights)
uv run --project . omnis-speech                       # what the helper runs (OMNIS_SPEECH_SIDECAR=<this dir>)
```
`pnpm --filter @omnis/speech-sidecar test` runs the same pytest. Use an aarch64 interpreter (`uv python list` shows it); never the x86_64 pyenv one.

## Engines by platform (T-420)
`omnis_speech.models.engine_family()` picks `mlx` on Apple Silicon and `onnx` everywhere else (`OMNIS_SPEECH_ENGINES=mlx|onnx` overrides). `models.lock.json` entries carry `"engine": "onnx"` for the second family; entries without it are MLX.

| | MLX (Apple Silicon, unchanged) | ONNX (Windows, Linux, Intel Mac) |
|---|---|---|
| Listening | Parakeet TDT 0.6B v3 via `parakeet-mlx` | the same model, int8, via `sherpa-onnx` (`parakeet-tdt-0.6b-v3-onnx`) |
| Glossary | ignored | hotwords through modified beam search when a sentencepiece `bpe.vocab` sits next to the model; always followed by `apply_glossary`, which snaps near-miss words to the glossary spelling |
| `kokoro` | `mlx-audio` | `kokoro-onnx` + `onnxruntime` (`kokoro-82m-onnx`), one sentence at a time so the first audio is quick |
| `designed`, `instruct`, voice design | Qwen3-TTS | **not available**: there is no CPU path that is known to meet the 450 ms first-audio budget, so the engines report themselves unavailable in `status.engines`; the helper then goes straight to Kokoro. Persona voices on these platforms are Kokoro voices and speed. Revisit if the bench shows a usable Qwen3-TTS CPU/ONNX path. |

`uv sync --python 3.13 --extra onnx` installs the libraries (no weights). The ONNX installer needs no `huggingface_hub`: it downloads the pinned files over HTTPS (`resolve/<revision>/<file>`) and checks every SHA-256. The Settings Install button sends every model name on every platform; the installer skips names of the other family and still refuses unknown or unpinned ones.

## Models
Weights are never committed and never downloaded by tests. `install` (sent only after consent in Settings) downloads the pinned files with `huggingface_hub` and checks SHA-256. `models.lock.json` still holds `"PIN"` for every revision and hash, and the installer refuses entries that do. The integrator fills them. The repo names there are unverified placeholders.

## Manual live check
Needs the models installed and `OMNIS_VOICE_HELPER` built (see `packages/tools/native-os/helpers/macos-voice/README.md`).
1. `uv sync --python 3.13 --extra models`, fill the pins, then send `install` for each model (Settings does this in T-308).
2. `printf '{"cmd":"status","id":"1"}\n' | uv run --project . omnis-speech` shows `ready: true` and each model `installed`.
3. `design` a persona prompt, then `synth` with `strategy: designed` and the returned path as `ref_voice`; decode the `pcm` chunks to a WAV and listen.

## Bench
Opt-in. `OMNIS_VOICE_LIVE=1`, `OMNIS_VOICE_HELPER=<binary>`.
1. Edit the glossary in `bench/phrases.json` to the owner's real contacts.
2. `pnpm --filter @omnis/speech-sidecar bench:record` (walks the 40 phrases through helper `--record`; WAVs go to `~/.omnis/bench`).
3. `pnpm --filter @omnis/speech-sidecar bench:run` measures STT WER and latency for Apple (helper `--transcribe`) and Parakeet, and TTS time-to-first-audio, RTF, peak RSS and fallback rate per strategy, and writes `tasks/reports/voice-bench.md`.

## Licences
- Qwen3-TTS (VoiceDesign 1.7B, CustomVoice 1.7B, Base 0.6B): Apache-2.0.
- Kokoro-82M: Apache-2.0.
- Parakeet TDT 0.6B v3: **CC-BY-4.0**. Attribution (NVIDIA, "parakeet-tdt-0.6b-v3", the licence link) must appear in the app's About screen.
- Designed voices are synthetic. Do not clone recordings of real people.
