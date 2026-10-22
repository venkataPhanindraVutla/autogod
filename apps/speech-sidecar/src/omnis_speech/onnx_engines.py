"""Engines for Windows, Linux and Intel Macs (T-420): ONNX Runtime instead of MLX.

- Listening: Parakeet TDT 0.6B v3 through `sherpa-onnx` (NeMo transducer, int8).
- Speaking: Kokoro-82M through `kokoro-onnx`. Qwen3-TTS has no ONNX path here: the bench has not shown a
  CPU path that meets the 450 ms time-to-first-audio budget, so `designed`, `instruct` and voice design
  report themselves unavailable. The helper reads that from `status` and goes straight to Kokoro, so persona
  voices on these platforms are Kokoro voices and speed (documented in the README).

Every model library is imported inside a method, never at module level, so the package imports without the
`onnx` extra. Like `real_engines`, the classes that load models are NOT exercised by the test suite (no
weights, no network); the integrator checks them with the manual live check. The pure helpers here
(`split_sentences`, `apply_glossary`, `to_pcm16`) are tested.
"""

from __future__ import annotations

import difflib
import importlib.util
import re
from collections.abc import Iterator

from .design import speech_home
from .engines import AudioPiece, EngineUnavailable, SynthRequest
from .models import is_installed, load_lock, model_dir

KOKORO_MODEL = "kokoro-82m-onnx"
PARAKEET_MODEL = "parakeet-tdt-0.6b-v3-onnx"
DEFAULT_KOKORO_VOICE = "af_heart"


def _has(module: str) -> bool:
    return importlib.util.find_spec(module) is not None


def to_pcm16(audio: object) -> bytes:
    import numpy as np  # lazy

    array = np.asarray(audio, dtype="float32").reshape(-1)
    return (np.clip(array, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


_SENTENCE_END = re.compile(r"(?<=[.!?;:])\s+|\n+")


def split_sentences(text: str, limit: int = 240) -> list[str]:
    """Sentence-sized pieces, so the first audio does not wait for the whole reply. A piece over `limit`
    characters is cut at the last space before it."""
    pieces: list[str] = []
    for part in _SENTENCE_END.split(text.strip()):
        part = part.strip()
        while len(part) > limit:
            cut = part.rfind(" ", 0, limit)
            cut = cut if cut > 0 else limit
            pieces.append(part[:cut].strip())
            part = part[cut:].strip()
        if part:
            pieces.append(part)
    return pieces


class Kokoro:
    """Kokoro-82M on ONNX Runtime. Speed and voice follow the persona; there is no style control."""

    name = "kokoro"
    model_name = KOKORO_MODEL
    files = ("kokoro-v1.0.onnx", "voices-v1.0.bin")

    def __init__(self) -> None:
        self._model = None
        self._lock = load_lock()

    def available(self) -> bool:
        return all(_has(m) for m in ("kokoro_onnx", "onnxruntime", "numpy")) and is_installed(self.model_name, self._lock)

    def _load(self):
        if not self.available():
            raise EngineUnavailable("model_missing", f"{self.model_name} is not installed")
        if self._model is None:
            from kokoro_onnx import Kokoro as KokoroOnnx  # type: ignore[import-not-found]

            base = model_dir(self.model_name)
            self._model = KokoroOnnx(str(base / self.files[0]), str(base / self.files[1]))
        return self._model

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]:
        model = self._load()
        voice = request.kokoro_voice or DEFAULT_KOKORO_VOICE
        for sentence in split_sentences(request.text):
            samples, rate = model.create(sentence, voice=voice, speed=request.speed, lang="en-us")
            yield AudioPiece(int(rate), to_pcm16(samples))


class Unavailable:
    """An engine this platform does not have. Reports itself unavailable so the helper skips it."""

    def __init__(self, name: str, why: str) -> None:
        self.name = name
        self._why = why

    def available(self) -> bool:
        return False

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]:
        raise EngineUnavailable("model_missing", self._why)

    def render(self, prompt: str, out_path: str) -> None:
        raise EngineUnavailable("model_missing", self._why)


NO_QWEN = "Qwen3-TTS has no ONNX engine on this platform; persona voices use Kokoro"


def apply_glossary(text: str, glossary: list[str], threshold: float = 0.84) -> str:
    """Snaps words the recogniser spelled almost like a glossary entry (a contact, a project name) to the
    entry's spelling. Whole-word, same word count, first letter must match, at least four characters:
    "Priyah" becomes "Priya", "send" is never touched by "Sven". This is the biasing used when the model
    cannot take hotwords natively."""
    if not text or not glossary:
        return text
    entries = [(entry.split(), entry) for entry in glossary if entry.strip()]
    words = text.split(" ")
    out: list[str] = []
    index = 0
    while index < len(words):
        replaced = False
        for parts, entry in sorted(entries, key=lambda e: -len(e[0])):
            span = words[index : index + len(parts)]
            if len(span) != len(parts):
                continue
            stripped = [w.strip(".,!?;:\"'()") for w in span]
            candidate = " ".join(stripped)
            if len(candidate) < 4 or candidate[0].lower() != entry[0].lower():
                continue
            if difflib.SequenceMatcher(None, candidate.lower(), entry.lower()).ratio() >= threshold:
                lead = span[0][: len(span[0]) - len(span[0].lstrip(".,!?;:\"'("))]
                trail = span[-1][len(span[-1].rstrip(".,!?;:\"')")) :]
                out.append(f"{lead}{entry}{trail}")
                index += len(parts)
                replaced = True
                break
        if not replaced:
            out.append(words[index])
            index += 1
    return " ".join(out)


class Parakeet:
    """Parakeet TDT 0.6B v3 (int8) through sherpa-onnx. The glossary reaches the model as hotwords when a
    sentencepiece `bpe.vocab` sits next to the model (modified beam search); otherwise, and as a second
    pass either way, `apply_glossary` snaps near-misses to the glossary spelling."""

    model_name = PARAKEET_MODEL

    def __init__(self) -> None:
        self._greedy = None
        self._biased: dict[tuple[str, ...], object] = {}
        self._lock = load_lock()

    def available(self) -> bool:
        return all(_has(m) for m in ("sherpa_onnx", "numpy")) and is_installed(self.model_name, self._lock)

    def _recognizer(self, glossary: list[str]):
        import sherpa_onnx  # type: ignore[import-not-found]

        base = model_dir(self.model_name)
        common = dict(
            encoder=str(base / "encoder.int8.onnx"),
            decoder=str(base / "decoder.int8.onnx"),
            joiner=str(base / "joiner.int8.onnx"),
            tokens=str(base / "tokens.txt"),
            num_threads=4,
            sample_rate=16000,
            feature_dim=80,
            model_type="nemo_transducer",
        )
        vocab = base / "bpe.vocab"
        if glossary and vocab.is_file():
            key = tuple(glossary)
            if key not in self._biased:
                hot = speech_home() / "tmp" / "hotwords.txt"
                hot.parent.mkdir(parents=True, exist_ok=True)
                hot.write_text("\n".join(glossary) + "\n", encoding="utf-8")
                try:
                    self._biased = {
                        key: sherpa_onnx.OfflineRecognizer.from_transducer(
                            **common,
                            decoding_method="modified_beam_search",
                            hotwords_file=str(hot),
                            hotwords_score=1.5,
                            modeling_unit="bpe",
                            bpe_vocab=str(vocab),
                        )
                    }
                except Exception:  # this sherpa-onnx build cannot bias: fall through to greedy
                    self._biased = {key: None}
            if self._biased.get(key) is not None:
                return self._biased[key]
        if self._greedy is None:
            self._greedy = sherpa_onnx.OfflineRecognizer.from_transducer(**common, decoding_method="greedy_search")
        return self._greedy

    def transcribe(self, pcm: bytes, rate: int, glossary: list[str]) -> str:
        if not self.available():
            raise EngineUnavailable("model_missing", "parakeet is not installed")
        import numpy as np  # lazy

        samples = np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768.0
        if rate != 16000 and samples.size:
            target = max(1, int(round(samples.size * 16000 / rate)))
            samples = np.interp(np.linspace(0, samples.size - 1, target), np.arange(samples.size), samples).astype("float32")
        recognizer = self._recognizer(glossary)
        stream = recognizer.create_stream()
        stream.accept_waveform(16000, samples)
        recognizer.decode_stream(stream)
        return apply_glossary(str(stream.result.text).strip(), glossary)


def build_engines():
    from .engines import Engines
    from .models import HubInstaller

    return Engines(
        designed=Unavailable("qwen-designed", NO_QWEN),
        instruct=Unavailable("qwen-instruct", NO_QWEN),
        kokoro=Kokoro(),
        design=Unavailable("qwen-voicedesign", NO_QWEN),
        parakeet=Parakeet(),
        installer=HubInstaller(load_lock(family="onnx"), skip=set(load_lock(family="mlx"))),
    )
