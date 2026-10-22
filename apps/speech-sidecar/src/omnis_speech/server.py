"""Command handling for appendix B. Pure of I/O: the caller supplies `write` and feeds lines."""

from __future__ import annotations

import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

from . import design
from .engines import AudioPiece, Engines, EngineUnavailable, SynthRequest, TtsEngine
from .protocol import (
    STRATEGIES,
    ProtocolError,
    chunk_pcm,
    decode_pcm,
    parse_command,
    pcm_event,
)

MAX_TEXT_CHARS = 2000
MAX_GLOSSARY = 200


class Server:
    def __init__(self, engines: Engines, write: Callable[[dict[str, Any]], None], workers: int = 4):
        self.engines = engines
        self._write = write
        self._write_lock = threading.Lock()
        self._cancels: dict[str, threading.Event] = {}
        self._cancel_lock = threading.Lock()
        self._pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="speech")
        self._futures: list[Future[None]] = []

    # --- plumbing -------------------------------------------------------------------------

    def emit(self, message: dict[str, Any]) -> None:
        with self._write_lock:
            self._write(message)

    def _error(self, code: str, message: str, **ids: Any) -> None:
        self.emit({"event": "error", **{k: v for k, v in ids.items() if v is not None}, "code": code, "message": message})

    def drain(self) -> None:
        """Wait for running jobs (tests, and stdin EOF)."""
        for future in list(self._futures):
            future.result()
        self._futures.clear()

    def close(self) -> None:
        self.cancel(None)
        self._pool.shutdown(wait=True)

    def handle_line(self, line: str) -> None:
        cmd: dict[str, Any] = {}
        try:
            cmd = parse_command(line)
            getattr(self, "_cmd_" + cmd["cmd"])(cmd)
        except ProtocolError as err:
            self._error(err.code, err.message, id=cmd.get("id"), segment_id=cmd.get("segment_id"))

    def _submit(self, job: Callable[[], None], **ids: Any) -> None:
        def run() -> None:
            try:
                job()
            except EngineUnavailable as err:
                self._error(err.code, err.message, **ids)
            except ProtocolError as err:
                self._error(err.code, err.message, **ids)
            except Exception:  # an engine bug must not take the process down, and must not leak content
                self._error("engine_failed", "engine raised an error", **ids)

        self._futures.append(self._pool.submit(run))

    # --- commands -------------------------------------------------------------------------

    def _cmd_status(self, cmd: dict[str, Any]) -> None:
        self.emit(
            {
                "event": "status",
                "id": cmd.get("id"),
                "ready": True,
                "engines": {
                    "designed": self.engines.designed.available(),
                    "instruct": self.engines.instruct.available(),
                    "kokoro": self.engines.kokoro.available(),
                    "design": self.engines.design.available(),
                    "parakeet": self.engines.parakeet.available(),
                },
                "models": self.engines.installer.installed(),
            }
        )

    def _engine_for(self, strategy: str) -> TtsEngine:
        return {"designed": self.engines.designed, "instruct": self.engines.instruct, "kokoro": self.engines.kokoro}[strategy]

    def _cmd_synth(self, cmd: dict[str, Any]) -> None:
        segment_id = cmd.get("segment_id")
        text = cmd.get("text")
        strategy = cmd.get("strategy")
        speed = cmd.get("speed", 1.0)
        if not isinstance(segment_id, str) or not segment_id or len(segment_id) > 128:
            raise ProtocolError("bad_request", "segment_id must be a short string")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT_CHARS:
            raise ProtocolError("bad_request", "text must be 1 to 2000 characters")
        if strategy not in STRATEGIES:
            raise ProtocolError("bad_request", "strategy must be designed, instruct or kokoro")
        if isinstance(speed, bool) or not isinstance(speed, (int, float)) or not 0.5 <= speed <= 2.0:
            raise ProtocolError("bad_request", "speed must be between 0.5 and 2.0")
        for key in ("ref_voice", "instruct", "kokoro_voice"):
            if cmd.get(key) is not None and not isinstance(cmd[key], str):
                raise ProtocolError("bad_request", f"{key} must be a string")
        request = SynthRequest(
            text=text,
            ref_voice=cmd.get("ref_voice"),
            instruct=cmd.get("instruct"),
            kokoro_voice=cmd.get("kokoro_voice"),
            speed=float(speed),
        )
        cancelled = threading.Event()
        with self._cancel_lock:
            self._cancels[segment_id] = cancelled
        self._submit(lambda: self._run_synth(segment_id, strategy, request, cancelled), segment_id=segment_id)

    def _run_synth(self, segment_id: str, strategy: str, request: SynthRequest, cancelled: threading.Event) -> None:
        try:
            engine = self._engine_for(strategy)
            if not engine.available():
                raise EngineUnavailable("model_missing", f"{strategy} engine is not installed")
            pending: tuple[int, bytes] | None = None
            for piece in engine.synthesize(request):
                for chunk in _chunks(piece):
                    if cancelled.is_set():
                        self.emit({"event": "cancelled", "segment_id": segment_id})
                        return
                    if pending is not None:
                        self.emit(pcm_event(segment_id, pending[0], pending[1], False))
                    pending = (piece.rate, chunk)
            if cancelled.is_set():
                self.emit({"event": "cancelled", "segment_id": segment_id})
                return
            # `final` rides on the last chunk, so one chunk is always held back.
            rate, last = pending if pending is not None else (24000, b"")
            self.emit(pcm_event(segment_id, rate, last, True))
        finally:
            with self._cancel_lock:
                self._cancels.pop(segment_id, None)

    def _cmd_cancel(self, cmd: dict[str, Any]) -> None:
        segment_id = cmd.get("segment_id")
        if segment_id is not None and not isinstance(segment_id, str):
            raise ProtocolError("bad_request", "segment_id must be a string")
        self.cancel(segment_id)

    def cancel(self, segment_id: str | None) -> None:
        with self._cancel_lock:
            events = list(self._cancels.values()) if segment_id is None else [self._cancels[segment_id]] if segment_id in self._cancels else []
        for event in events:
            event.set()

    def _cmd_transcribe(self, cmd: dict[str, Any]) -> None:
        pcm = decode_pcm(cmd.get("pcm"))
        rate = cmd.get("rate")
        glossary = cmd.get("glossary", [])
        if isinstance(rate, bool) or not isinstance(rate, int) or not 8000 <= rate <= 48000:
            raise ProtocolError("bad_request", "rate must be an integer between 8000 and 48000")
        if not isinstance(glossary, list) or len(glossary) > MAX_GLOSSARY or not all(
            isinstance(g, str) and len(g) <= 60 for g in glossary
        ):
            raise ProtocolError("bad_request", "glossary must be at most 200 strings of at most 60 characters")
        request_id = cmd.get("id")

        def job() -> None:
            import time

            if not self.engines.parakeet.available():
                raise EngineUnavailable("model_missing", "parakeet is not installed")
            started = time.monotonic()
            text = self.engines.parakeet.transcribe(pcm, rate, glossary)
            self.emit({"event": "transcript", "id": request_id, "text": text, "ms": int((time.monotonic() - started) * 1000)})

        self._submit(job, id=request_id)

    def _cmd_design(self, cmd: dict[str, Any]) -> None:
        persona_id = design.validate_persona_id(cmd.get("persona_id"))
        prompt = design.validate_prompt(cmd.get("prompt"))
        request_id = cmd.get("id")

        def job() -> None:
            path = design.clip_path(persona_id, prompt)
            cached = path.is_file()
            if not cached:
                if not self.engines.design.available():
                    raise EngineUnavailable("model_missing", "the voice design model is not installed")
                path.parent.mkdir(parents=True, exist_ok=True)
                partial = path.with_suffix(".partial")
                self.engines.design.render(prompt, str(partial))
                partial.replace(path)
            self.emit({"event": "designed", "id": request_id, "persona_id": persona_id, "path": str(path), "cached": cached})

        self._submit(job, id=request_id)

    def _cmd_install(self, cmd: dict[str, Any]) -> None:
        names = cmd.get("names")
        if not isinstance(names, list) or not names or not all(isinstance(n, str) for n in names):
            raise ProtocolError("bad_request", "names must be a non-empty list of strings")
        request_id = cmd.get("id")

        def progress(name: str, fraction: float) -> None:
            self.emit({"event": "install.progress", "id": request_id, "name": name, "fraction": fraction})

        def job() -> None:
            self.engines.installer.install(names, progress)
            self.emit({"event": "install.done", "id": request_id, "models": self.engines.installer.installed()})

        self._submit(job, id=request_id)


def _chunks(piece: AudioPiece):
    for chunk in chunk_pcm(piece.pcm, piece.rate):
        yield chunk
