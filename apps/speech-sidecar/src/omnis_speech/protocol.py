"""Framing for ADR-0009 appendix B: JSON lines on stdio, base64 16-bit mono PCM in chunks of at most 100 ms.

Envelope (a clarification of appendix B, reported to the integrator): commands are
`{"cmd": ..., "id"?: ...}`; every reply or event is `{"event": ..., ...}` and echoes `id` or
`segment_id` from the command. Failures are `{"event": "error", "code", "message"}`; messages never
contain text or audio.
"""

from __future__ import annotations

import base64
import json
from collections.abc import Iterator
from typing import Any

MAX_CHUNK_MS = 100
MAX_LINE_CHARS = 16 * 1024 * 1024  # a transcribe request carries a whole utterance of base64 PCM
COMMANDS = ("synth", "cancel", "transcribe", "design", "install", "status")
STRATEGIES = ("designed", "instruct", "kokoro")


class ProtocolError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def parse_command(line: str) -> dict[str, Any]:
    if len(line) > MAX_LINE_CHARS:
        raise ProtocolError("too_large", "request line too large")
    try:
        value = json.loads(line)
    except json.JSONDecodeError:
        raise ProtocolError("bad_json", "request is not JSON") from None
    if not isinstance(value, dict) or value.get("cmd") not in COMMANDS:
        raise ProtocolError("bad_command", "unknown or missing cmd")
    return value


def encode(message: dict[str, Any]) -> str:
    return json.dumps(message, separators=(",", ":"), ensure_ascii=False)


def chunk_bytes(rate: int) -> int:
    """Largest PCM chunk, in bytes, for 100 ms of 16-bit mono audio at `rate`."""
    return max(2, (rate * MAX_CHUNK_MS // 1000) * 2)


def chunk_pcm(pcm: bytes, rate: int) -> Iterator[bytes]:
    size = chunk_bytes(rate)
    for start in range(0, len(pcm), size):
        yield pcm[start : start + size]


def pcm_event(segment_id: str, rate: int, pcm: bytes, final: bool) -> dict[str, Any]:
    return {
        "event": "pcm",
        "segment_id": segment_id,
        "rate": rate,
        "data": base64.b64encode(pcm).decode("ascii"),
        "final": final,
    }


def decode_pcm(data: Any) -> bytes:
    if not isinstance(data, str):
        raise ProtocolError("bad_request", "pcm must be a base64 string")
    try:
        raw = base64.b64decode(data, validate=True)
    except ValueError:
        raise ProtocolError("bad_request", "pcm is not base64") from None
    if len(raw) % 2:
        raise ProtocolError("bad_request", "pcm must be 16-bit samples")
    return raw
