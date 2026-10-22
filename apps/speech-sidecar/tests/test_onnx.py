"""T-420: the non-Apple engine family. No ONNX library, no model, no network: the classes that load
models only report themselves unavailable here; the pure helpers and the installer are tested."""

import json
import sys

import pytest

from omnis_speech import design, models, onnx_engines
from omnis_speech.engines import EngineUnavailable
from omnis_speech.server import Server


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    for name in ("OMNIS_DATA_DIR", "OMNIS_SPEECH_HOME", "OMNIS_MODELS_HOME", "OMNIS_SPEECH_ENGINES", "XDG_DATA_HOME", "LOCALAPPDATA"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)


def test_data_dir_follows_adr_0010_on_each_platform(tmp_path, monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    assert design.data_dir() == tmp_path / ".omnis"  # macOS is unchanged
    assert design.models_home() == tmp_path / ".omnis" / "models"
    monkeypatch.setattr(sys, "platform", "linux")
    assert design.data_dir() == tmp_path / ".local" / "share" / "omnis"
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    assert design.data_dir() == tmp_path / "xdg" / "omnis"
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    assert design.data_dir() == tmp_path / "local" / "Omnis"
    monkeypatch.setenv("OMNIS_DATA_DIR", str(tmp_path / "custom"))
    assert design.data_dir() == tmp_path / "custom"
    assert design.models_home() == tmp_path / "custom" / "models"
    monkeypatch.setenv("OMNIS_MODELS_HOME", str(tmp_path / "m"))
    assert design.models_home() == tmp_path / "m"


def test_engine_family_is_mlx_only_on_apple_silicon(monkeypatch):
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(models.platform, "machine", lambda: "arm64")
    assert models.engine_family() == "mlx"
    monkeypatch.setattr(models.platform, "machine", lambda: "x86_64")
    assert models.engine_family() == "onnx"
    monkeypatch.setattr(sys, "platform", "linux")
    assert models.engine_family() == "onnx"
    monkeypatch.setenv("OMNIS_SPEECH_ENGINES", "mlx")
    assert models.engine_family() == "mlx"


def test_the_lock_splits_by_family_and_old_entries_stay_mlx():
    mlx = models.load_lock(family="mlx")
    onnx = models.load_lock(family="onnx")
    assert set(onnx) == {"parakeet-tdt-0.6b-v3-onnx", "kokoro-82m-onnx"}
    assert {"kokoro-82m", "parakeet-tdt-0.6b-v3", "qwen3-tts-base-0.6b"} <= set(mlx)
    assert not set(mlx) & set(onnx)
    assert set(models.load_lock()) == set(mlx) | set(onnx)
    for entry in onnx.values():
        assert entry["revision"] == "PIN" and all(v == "PIN" for v in entry["files"].values())
        assert entry["license"] in {"CC-BY-4.0", "Apache-2.0"}
        assert not models.is_pinned(entry)


def test_onnx_engines_report_what_this_platform_has():
    engines = onnx_engines.build_engines()
    assert engines.designed.available() is False
    assert engines.instruct.available() is False
    assert engines.design.available() is False
    assert engines.kokoro.available() is False  # no model installed, no library
    assert engines.parakeet.available() is False
    with pytest.raises(EngineUnavailable) as err:
        list(engines.designed.synthesize(None))
    assert err.value.code == "model_missing"
    assert set(engines.installer.installed()) == {"parakeet-tdt-0.6b-v3-onnx", "kokoro-82m-onnx"}


def test_the_server_tells_the_helper_which_engines_are_off(monkeypatch):
    monkeypatch.setenv("OMNIS_SPEECH_ENGINES", "onnx")
    events = []
    server = Server(onnx_engines.build_engines(), events.append)
    server.handle_line(json.dumps({"cmd": "status", "id": "1"}))
    server.handle_line(json.dumps({"cmd": "synth", "segment_id": "s", "text": "hi", "strategy": "designed", "speed": 1}))
    server.drain()
    server.close()
    status = next(e for e in events if e["event"] == "status")
    assert status["engines"] == {"designed": False, "instruct": False, "kokoro": False, "design": False, "parakeet": False}
    assert [e["code"] for e in events if e["event"] == "error"] == ["model_missing"]


def test_sentences_are_split_for_a_fast_first_chunk():
    assert onnx_engines.split_sentences("One. Two! Three?") == ["One.", "Two!", "Three?"]
    assert onnx_engines.split_sentences("  ") == []
    long = onnx_engines.split_sentences("word " * 100, limit=50)
    assert all(len(p) <= 50 for p in long) and " ".join(long).split() == ["word"] * 100


@pytest.mark.parametrize(
    "heard,glossary,expected",
    [
        ("send it to Priyah please", ["Priya"], "send it to Priya please"),
        ("email Sharma Patil today.", ["Sharma Patel"], "email Sharma Patel today."),
        ("send the file", ["Sven"], "send the file"),  # a different word is left alone
        ("call Priya", ["Priya"], "call Priya"),
        ("a b", ["Al"], "a b"),  # too short to snap
        ("hello", [], "hello"),
    ],
)
def test_glossary_snapping(heard, glossary, expected):
    assert onnx_engines.apply_glossary(heard, glossary) == expected


def test_installer_downloads_pinned_urls_without_huggingface_hub(tmp_path, monkeypatch):
    import hashlib

    monkeypatch.setenv("OMNIS_MODELS_HOME", str(tmp_path))
    monkeypatch.setitem(sys.modules, "huggingface_hub", None)  # an import of it raises ImportError
    body = b"model bytes"
    seen = []

    def fake_download(repo, revision, filename, target):
        seen.append((repo, revision, filename))
        (target / filename).write_bytes(body)
        return target / filename

    monkeypatch.setattr(models, "download_pinned", fake_download)
    lock = {"m": {"repo": "o/r", "revision": "abc123", "files": {"a.onnx": hashlib.sha256(body).hexdigest()}}}
    installer = models.HubInstaller(lock)
    progress = []
    installer.install(["m"], lambda name, fraction: progress.append((name, fraction)))
    assert seen == [("o/r", "abc123", "a.onnx")] and progress == [("m", 1.0)]
    assert installer.installed() == {"m": "installed"}
    lock["m"]["files"]["a.onnx"] = "0" * 64
    with pytest.raises(EngineUnavailable) as err:
        installer.install(["m"], lambda *_: None)
    assert err.value.code == "model_hash_mismatch"
    assert not (tmp_path / "m" / "a.onnx").exists()


def test_download_pinned_builds_the_immutable_url(tmp_path, monkeypatch):
    import io
    import urllib.request

    requested = []

    class Reply(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(urllib.request, "urlopen", lambda url, timeout: requested.append(url) or Reply(b"xyz"))
    path = models.download_pinned("org/repo", "deadbeef", "file name.onnx", tmp_path)
    assert requested == ["https://huggingface.co/org/repo/resolve/deadbeef/file%20name.onnx"]
    assert path.read_bytes() == b"xyz" and not list(tmp_path.glob("*.partial"))


def test_install_ignores_models_of_the_other_family_but_not_unknown_names(tmp_path, monkeypatch):
    monkeypatch.setenv("OMNIS_MODELS_HOME", str(tmp_path))
    installer = onnx_engines.build_engines().installer
    installer.install(["kokoro-82m", "qwen3-tts-base-0.6b"], lambda *_: pytest.fail("nothing to install"))  # MLX names
    with pytest.raises(EngineUnavailable) as err:
        installer.install(["no-such-model"], lambda *_: None)
    assert err.value.code == "model_unknown"
    with pytest.raises(EngineUnavailable) as err:  # an onnx name that is still unpinned is refused, not skipped
        installer.install(["kokoro-82m-onnx"], lambda *_: None)
    assert err.value.code == "model_unpinned"
