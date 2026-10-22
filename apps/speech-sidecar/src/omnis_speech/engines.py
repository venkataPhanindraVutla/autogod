"""Engine interfaces. Real implementations live in `real_engines` and import their libraries lazily."""

from __future__ import annotations

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Protocol


class EngineUnavailable(Exception):
    """The engine cannot run now (model missing, library missing). `code` is reported to the helper,
    which falls back before any audio of the segment plays."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class SynthRequest:
    text: str
    ref_voice: str | None = None
    instruct: str | None = None
    kokoro_voice: str | None = None
    speed: float = 1.0


@dataclass(frozen=True)
class AudioPiece:
    rate: int
    pcm: bytes  # 16-bit little-endian mono; any length, the server re-chunks


class TtsEngine(Protocol):
    name: str

    def available(self) -> bool: ...

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]: ...


class DesignEngine(Protocol):
    """Renders a reference clip from a design prompt (Qwen3-TTS VoiceDesign 1.7B)."""

    def available(self) -> bool: ...

    def render(self, prompt: str, out_path: str) -> None: ...


class SttEngine(Protocol):
    def available(self) -> bool: ...

    def transcribe(self, pcm: bytes, rate: int, glossary: list[str]) -> str: ...


class Installer(Protocol):
    def installed(self) -> dict[str, str]: ...

    def install(self, names: list[str], progress: Callable[[str, float], None]) -> None: ...


@dataclass
class Engines:
    designed: TtsEngine
    instruct: TtsEngine
    kokoro: TtsEngine
    design: DesignEngine
    parakeet: SttEngine
    installer: Installer
