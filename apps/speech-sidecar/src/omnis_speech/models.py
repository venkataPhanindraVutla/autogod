"""Model pins and the installer. Nothing here downloads unless `install` is called after UI consent."""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .design import models_home
from .engines import EngineUnavailable

PIN = "PIN"
LOCK_PATH = Path(__file__).resolve().parents[2] / "models.lock.json"


def load_lock(path: Path = LOCK_PATH) -> dict[str, dict[str, Any]]:
    return json.loads(path.read_text())["models"]


def is_pinned(entry: dict[str, Any]) -> bool:
    return entry.get("revision") != PIN and all(v != PIN for v in entry.get("files", {}).values())


def model_dir(name: str) -> Path:
    return models_home() / name


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def is_installed(name: str, lock: dict[str, dict[str, Any]]) -> bool:
    entry = lock.get(name)
    if entry is None:
        return False
    return all((model_dir(name) / f).is_file() for f in entry.get("files", {}))


class HubInstaller:
    """Downloads pinned files with huggingface_hub (lazy import) and verifies their SHA-256."""

    def __init__(self, lock: dict[str, dict[str, Any]] | None = None):
        self.lock = lock if lock is not None else load_lock()

    def installed(self) -> dict[str, str]:
        return {n: "installed" if is_installed(n, self.lock) else "missing" for n in self.lock}

    def install(self, names: list[str], progress: Callable[[str, float], None]) -> None:
        for name in names:
            entry = self.lock.get(name)
            if entry is None:
                raise EngineUnavailable("model_unknown", "unknown model name")
            if not is_pinned(entry):
                raise EngineUnavailable("model_unpinned", "model pin has not been filled in")
        try:
            from huggingface_hub import hf_hub_download  # type: ignore[import-not-found]
        except ImportError:
            raise EngineUnavailable("models_extra_missing", "the models extra is not installed") from None
        for name in names:
            entry = self.lock[name]
            files = entry["files"]
            for index, (filename, expected) in enumerate(files.items()):
                target = model_dir(name)
                target.mkdir(parents=True, exist_ok=True)
                got = hf_hub_download(
                    repo_id=entry["repo"], filename=filename, revision=entry["revision"], local_dir=str(target)
                )
                if sha256_file(Path(got)) != expected:
                    Path(got).unlink(missing_ok=True)
                    raise EngineUnavailable("model_hash_mismatch", "downloaded file failed its SHA-256 check")
                progress(name, (index + 1) / len(files))
