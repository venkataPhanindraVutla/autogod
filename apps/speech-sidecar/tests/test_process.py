"""The installed entry point, as the helper starts it: no model libraries, no models, no home directory."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

SRC = str(Path(__file__).resolve().parents[1] / "src")
HEAVY = ["mlx", "mlx_audio", "parakeet_mlx", "huggingface_hub", "numpy", "soundfile", "sherpa_onnx", "kokoro_onnx", "onnxruntime"]


def test_package_imports_without_the_models_extra():
    code = (
        "import sys, omnis_speech, omnis_speech.main, omnis_speech.real_engines, omnis_speech.onnx_engines, omnis_speech.server\n"
        f"bad = [m for m in {HEAVY!r} if m in sys.modules]\n"
        "assert not bad, bad\n"
    )
    # -P keeps the working directory off sys.path; PYTHONPATH (ignored by -I) supplies the package.
    subprocess.run([sys.executable, "-P", "-c", code], check=True, env={"PYTHONPATH": SRC}, timeout=30)


def test_process_answers_status_and_reports_models_missing(tmp_path):
    env = {"PYTHONPATH": SRC, "OMNIS_SPEECH_HOME": str(tmp_path / "s"), "OMNIS_MODELS_HOME": str(tmp_path / "m"), "HOME": str(tmp_path)}
    lines = [
        {"cmd": "status", "id": "1"},
        {"cmd": "synth", "segment_id": "x", "text": "hi", "strategy": "kokoro", "speed": 1},
        {"cmd": "design", "id": "2", "persona_id": "p", "prompt": "a calm synthetic voice"},
    ]
    done = subprocess.run(
        [sys.executable, "-P", "-m", "omnis_speech.main"],
        input="\n".join(json.dumps(x) for x in lines) + "\n",
        capture_output=True, text=True, env=env, timeout=30, check=True, cwd=tmp_path,
    )
    events = [json.loads(line) for line in done.stdout.splitlines()]
    by_event = {}
    for event in events:
        by_event.setdefault(event["event"], []).append(event)
    assert by_event["status"][0]["ready"] is True
    assert set(by_event["status"][0]["models"].values()) == {"missing"}
    assert {e["code"] for e in by_event["error"]} == {"model_missing"}
    assert not (tmp_path / "s" / "voices").exists() or not any((tmp_path / "s" / "voices").iterdir())


def test_lock_file_lists_every_model_with_pin_placeholders():
    from omnis_speech.models import is_pinned, load_lock

    lock = load_lock()
    assert {"qwen3-tts-voicedesign-1.7b", "qwen3-tts-base-0.6b", "qwen3-tts-customvoice-1.7b", "kokoro-82m", "parakeet-tdt-0.6b-v3"} <= set(lock)
    assert all(entry["revision"] and entry["files"] for entry in lock.values())
    assert all(isinstance(is_pinned(e), bool) for e in lock.values())


def test_installer_refuses_unpinned_entries(tmp_path, monkeypatch):
    from omnis_speech.engines import EngineUnavailable
    from omnis_speech.models import HubInstaller

    monkeypatch.setenv("OMNIS_MODELS_HOME", str(tmp_path))
    installer = HubInstaller({"m": {"repo": "r/r", "revision": "PIN", "files": {"a": "PIN"}}})
    with pytest.raises(EngineUnavailable) as err:
        installer.install(["m"], lambda *_: None)
    assert err.value.code == "model_unpinned"
    assert not list(tmp_path.iterdir())
