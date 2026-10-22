"""Design prompts: validation and the by-hash clip cache."""

from __future__ import annotations

import hashlib
import os
import re
import sys
from pathlib import Path

from .protocol import ProtocolError

MAX_PROMPT_CHARS = 400
PERSONA_ID = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

# A deliberately small backstop. The persona catalog validator (T-308) is the main gate; a
# deployment may add names through the file named by OMNIS_SPEECH_BLOCKLIST (one per line).
_BUILTIN_BLOCKLIST = (
    "scarlett johansson", "morgan freeman", "taylor swift", "barack obama", "donald trump",
    "elon musk", "oprah", "beyonce", "sean connery", "david attenborough",
    "in the voice of", "sounds like", "impersonat", "clone of",
)


def data_dir() -> Path:
    """The Omnis data directory (ADR-0010 section 2): `OMNIS_DATA_DIR`, else `~/.omnis` on macOS (unchanged),
    `$XDG_DATA_HOME/omnis` (default `~/.local/share/omnis`) on Linux, `%LOCALAPPDATA%\\Omnis` on Windows."""
    override = os.environ.get("OMNIS_DATA_DIR")
    if override:
        return Path(override).expanduser()
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "Omnis"
    if sys.platform == "darwin":
        return Path.home() / ".omnis"
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg) if xdg and os.path.isabs(xdg) else Path.home() / ".local" / "share"
    return base / "omnis"


def speech_home() -> Path:
    # Absolute, because clip paths travel to the shell, which rejects relative ones.
    return Path(os.environ.get("OMNIS_SPEECH_HOME") or data_dir() / "speech").expanduser().resolve()


def models_home() -> Path:
    return Path(os.environ.get("OMNIS_MODELS_HOME") or data_dir() / "models")


def _blocklist() -> list[str]:
    names = list(_BUILTIN_BLOCKLIST)
    extra = os.environ.get("OMNIS_SPEECH_BLOCKLIST")
    if extra:
        try:
            names += [ln.strip().lower() for ln in Path(extra).read_text().splitlines() if ln.strip()]
        except OSError:
            pass
    return names


def validate_prompt(prompt: object) -> str:
    if not isinstance(prompt, str) or not prompt.strip():
        raise ProtocolError("bad_prompt", "design prompt must be non-empty text")
    if len(prompt) > MAX_PROMPT_CHARS:
        raise ProtocolError("bad_prompt", f"design prompt exceeds {MAX_PROMPT_CHARS} characters")
    lowered = prompt.lower()
    if any(name in lowered for name in _blocklist()):
        raise ProtocolError("bad_prompt", "design prompt names or imitates a real person")
    return prompt


def validate_persona_id(persona_id: object) -> str:
    if not isinstance(persona_id, str) or not PERSONA_ID.match(persona_id):
        raise ProtocolError("bad_request", "persona_id must be lowercase letters, digits, - or _")
    return persona_id


def prompt_hash(prompt: str) -> str:
    return hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:16]


def clip_path(persona_id: str, prompt: str) -> Path:
    return speech_home() / "voices" / f"{persona_id}-{prompt_hash(prompt)}.wav"
