"""Real engines on MLX. Every model library is imported inside a method, never at module level, so the
package imports without the `models` extra. These classes are NOT exercised by the test suite (no
weights, no network); the integrator checks them with the manual live check and the bench. The
mlx-audio call shapes below follow its documented `load_model(...).generate(...)` API and may need
adjusting to the pinned version.
"""

from __future__ import annotations

import importlib.util
from collections.abc import Iterator
from pathlib import Path

from .design import speech_home
from .engines import AudioPiece, EngineUnavailable, SynthRequest
from .models import HubInstaller, is_installed, load_lock, model_dir

DESIGN_SAMPLE_LINE = "Good morning. I have your schedule for today, and nothing needs your attention yet."


def _has(module: str) -> bool:
    return importlib.util.find_spec(module) is not None


def _to_pcm16(audio: object) -> bytes:
    import numpy as np  # lazy

    array = np.asarray(audio, dtype="float32").reshape(-1)
    return (np.clip(array, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


class _MlxTts:
    name = "mlx"
    model_name = ""
    needs = ("mlx_audio", "numpy")

    def __init__(self) -> None:
        self._model = None
        self._lock = load_lock()

    def available(self) -> bool:
        return all(_has(m) for m in self.needs) and is_installed(self.model_name, self._lock)

    def _load(self):
        if not self.available():
            raise EngineUnavailable("model_missing", f"{self.model_name} is not installed")
        if self._model is None:
            from mlx_audio.tts.utils import load_model  # type: ignore[import-not-found]

            self._model = load_model(str(model_dir(self.model_name)))
        return self._model


class QwenDesigned(_MlxTts):
    """Qwen3-TTS Base 0.6B cloning the reference clip the 1.7B VoiceDesign model rendered."""

    name = "qwen-designed"
    model_name = "qwen3-tts-base-0.6b"

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]:
        if not request.ref_voice or not Path(request.ref_voice).is_file():
            raise EngineUnavailable("ref_voice_missing", "the persona reference clip has not been prepared")
        model = self._load()
        for result in model.generate(text=request.text, ref_audio=request.ref_voice, speed=request.speed, stream=True):
            yield AudioPiece(int(result.sample_rate), _to_pcm16(result.audio))


class QwenInstruct(_MlxTts):
    name = "qwen-instruct"
    model_name = "qwen3-tts-customvoice-1.7b"

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]:
        model = self._load()
        for result in model.generate(text=request.text, instruct=request.instruct or "", speed=request.speed, stream=True):
            yield AudioPiece(int(result.sample_rate), _to_pcm16(result.audio))


class Kokoro(_MlxTts):
    name = "kokoro"
    model_name = "kokoro-82m"

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]:
        model = self._load()
        for result in model.generate(text=request.text, voice=request.kokoro_voice or "af_heart", speed=request.speed):
            yield AudioPiece(int(result.sample_rate), _to_pcm16(result.audio))


class QwenVoiceDesign(_MlxTts):
    name = "qwen-voicedesign"
    model_name = "qwen3-tts-voicedesign-1.7b"
    needs = ("mlx_audio", "numpy", "soundfile")

    def render(self, prompt: str, out_path: str) -> None:
        import numpy as np  # lazy
        import soundfile  # type: ignore[import-not-found]

        model = self._load()
        pieces, rate = [], 24000
        for result in model.generate(text=DESIGN_SAMPLE_LINE, instruct=prompt):
            pieces.append(np.asarray(result.audio, dtype="float32").reshape(-1))
            rate = int(result.sample_rate)
        if not pieces:
            raise EngineUnavailable("engine_failed", "voice design produced no audio")
        soundfile.write(out_path, np.concatenate(pieces), rate, format="WAV")


class Parakeet:
    """Parakeet TDT 0.6B v3 through parakeet-mlx. It has no glossary biasing; the glossary is ignored."""

    model_name = "parakeet-tdt-0.6b-v3"

    def __init__(self) -> None:
        self._model = None
        self._lock = load_lock()

    def available(self) -> bool:
        return all(_has(m) for m in ("parakeet_mlx", "soundfile", "numpy")) and is_installed(self.model_name, self._lock)

    def transcribe(self, pcm: bytes, rate: int, glossary: list[str]) -> str:
        if not self.available():
            raise EngineUnavailable("model_missing", "parakeet is not installed")
        import numpy as np  # lazy
        import soundfile  # type: ignore[import-not-found]

        if self._model is None:
            from parakeet_mlx import from_pretrained  # type: ignore[import-not-found]

            self._model = from_pretrained(str(model_dir(self.model_name)))
        scratch = speech_home() / "tmp"
        scratch.mkdir(parents=True, exist_ok=True)
        path = scratch / "utterance.wav"
        try:
            soundfile.write(str(path), np.frombuffer(pcm, dtype="<i2"), rate, subtype="PCM_16")
            return str(self._model.transcribe(str(path)).text).strip()
        finally:
            path.unlink(missing_ok=True)


def build_engines():
    from .models import engine_family

    if engine_family() == "onnx":  # Windows, Linux, Intel Macs (T-420)
        from .onnx_engines import build_engines as build_onnx

        return build_onnx()

    from .engines import Engines

    return Engines(
        designed=QwenDesigned(),
        instruct=QwenInstruct(),
        kokoro=Kokoro(),
        design=QwenVoiceDesign(),
        parakeet=Parakeet(),
        installer=HubInstaller(),
    )
