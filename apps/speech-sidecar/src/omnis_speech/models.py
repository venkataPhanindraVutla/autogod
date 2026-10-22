"""Model pins and the installer. Nothing here downloads unless `install` is called after UI consent."""

from __future__ import annotations

import hashlib
import json
import os
import platform
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .design import models_home
from .engines import EngineUnavailable

PIN = "PIN"
LOCK_PATH = Path(__file__).resolve().parents[2] / "models.lock.json"


def engine_family() -> str:
    """`mlx` on Apple Silicon, `onnx` everywhere else. `OMNIS_SPEECH_ENGINES=mlx|onnx` overrides (tests, bench)."""
    forced = os.environ.get("OMNIS_SPEECH_ENGINES")
    if forced in ("mlx", "onnx"):
        return forced
    return "mlx" if sys.platform == "darwin" and platform.machine() == "arm64" else "onnx"


def load_lock(path: Path = LOCK_PATH, family: str | None = None) -> dict[str, dict[str, Any]]:
    """The pinned models. With `family`, only the entries for that engine family (an entry without an
    `engine` key is MLX, which is what every pre-T-420 entry is)."""
    models = json.loads(path.read_text())["models"]
    if family is None:
        return models
    return {name: entry for name, entry in models.items() if entry.get("engine", "mlx") == family}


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

    def __init__(self, lock: dict[str, dict[str, Any]] | None = None, skip: set[str] | None = None):
        family = engine_family()
        self.lock = lock if lock is not None else load_lock(family=family)
        # Names of the other engine family: the Settings Install button sends every model name on every
        # platform, so those are not errors here, they are just not ours to install.
        if skip is not None:
            self.skip = skip
        elif lock is None:
            self.skip = set(load_lock()) - set(self.lock)
        else:
            self.skip = set()

    def installed(self) -> dict[str, str]:
        return {n: "installed" if is_installed(n, self.lock) else "missing" for n in self.lock}

    def install(self, names: list[str], progress: Callable[[str, float], None]) -> None:
        names = [n for n in names if n not in self.skip or n in self.lock]
        for name in names:
            entry = self.lock.get(name)
            if entry is None:
                raise EngineUnavailable("model_unknown", "unknown model name")
            if not is_pinned(entry):
                raise EngineUnavailable("model_unpinned", "model pin has not been filled in")
        try:
            from huggingface_hub import hf_hub_download  # type: ignore[import-not-found]
        except ImportError:
            hf_hub_download = None  # the onnx extra has no huggingface_hub: download the pinned URL directly
        for name in names:
            entry = self.lock[name]
            files = entry["files"]
            for index, (filename, expected) in enumerate(files.items()):
                target = model_dir(name)
                target.mkdir(parents=True, exist_ok=True)
                if hf_hub_download is not None:
                    got = hf_hub_download(
                        repo_id=entry["repo"], filename=filename, revision=entry["revision"], local_dir=str(target)
                    )
                else:
                    got = str(download_pinned(entry["repo"], entry["revision"], filename, target))
                if sha256_file(Path(got)) != expected:
                    Path(got).unlink(missing_ok=True)
                    raise EngineUnavailable("model_hash_mismatch", "downloaded file failed its SHA-256 check")
                progress(name, (index + 1) / len(files))


def download_pinned(repo: str, revision: str, filename: str, target: Path) -> Path:
    """One file of a pinned Hugging Face revision over HTTPS, written to `.partial` and then renamed. The
    revision is a commit hash (the installer refuses `PIN`), so the URL is immutable; the caller still
    checks the SHA-256."""
    import urllib.parse
    import urllib.request

    url = f"https://huggingface.co/{repo}/resolve/{urllib.parse.quote(revision)}/{urllib.parse.quote(filename)}"
    final = target / filename
    partial = final.with_name(final.name + ".partial")
    try:
        with urllib.request.urlopen(url, timeout=60) as response, partial.open("wb") as handle:  # noqa: S310 (https, fixed host)
            for block in iter(lambda: response.read(1 << 20), b""):
                handle.write(block)
    except OSError:
        partial.unlink(missing_ok=True)
        raise EngineUnavailable("install_failed", "a model file could not be downloaded") from None
    partial.replace(final)
    return final
