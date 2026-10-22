"""Fake engines for the sidecar tests: no models, no network, no audio devices."""

from __future__ import annotations

import threading
from collections.abc import Iterator

from omnis_speech.engines import AudioPiece, Engines, EngineUnavailable, SynthRequest


class FakeTts:
    def __init__(self, name: str, *, ready: bool = True, rate: int = 24000, ms: int = 450, gate: threading.Event | None = None):
        self.name = name
        self.ready = ready
        self.rate = rate
        self.ms = ms
        self.gate = gate  # when set, synthesis blocks between pieces until the gate opens
        self.requests: list[SynthRequest] = []

    def available(self) -> bool:
        return self.ready

    def synthesize(self, request: SynthRequest) -> Iterator[AudioPiece]:
        self.requests.append(request)
        samples = self.rate * self.ms // 1000
        half = samples // 2
        yield AudioPiece(self.rate, b"\x01\x00" * half)
        if self.gate is not None:
            self.gate.wait(timeout=5)
        yield AudioPiece(self.rate, b"\x02\x00" * (samples - half))


class FakeDesign:
    def __init__(self, ready: bool = True):
        self.ready = ready
        self.rendered: list[str] = []

    def available(self) -> bool:
        return self.ready

    def render(self, prompt: str, out_path: str) -> None:
        self.rendered.append(prompt)
        with open(out_path, "wb") as handle:
            handle.write(b"RIFFfake")


class FakeStt:
    def __init__(self, ready: bool = True):
        self.ready = ready
        self.calls: list[tuple[int, int, list[str]]] = []

    def available(self) -> bool:
        return self.ready

    def transcribe(self, pcm: bytes, rate: int, glossary: list[str]) -> str:
        self.calls.append((len(pcm), rate, glossary))
        return "send it to Priya"


class FakeInstaller:
    def __init__(self) -> None:
        self.installed_names: list[str] = []

    def installed(self) -> dict[str, str]:
        return {"kokoro-82m": "installed" if "kokoro-82m" in self.installed_names else "missing"}

    def install(self, names, progress) -> None:
        if "bad" in names:
            raise EngineUnavailable("model_unpinned", "model pin has not been filled in")
        for name in names:
            self.installed_names.append(name)
            progress(name, 1.0)


def make_engines(**overrides) -> Engines:
    base = dict(
        designed=FakeTts("designed"),
        instruct=FakeTts("instruct"),
        kokoro=FakeTts("kokoro", rate=24000),
        design=FakeDesign(),
        parakeet=FakeStt(),
        installer=FakeInstaller(),
    )
    base.update(overrides)
    return Engines(**base)
