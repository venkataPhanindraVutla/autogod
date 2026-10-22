import base64
import json
import threading

import pytest

from omnis_speech import design, protocol
from omnis_speech.server import Server

from fakes import FakeDesign, FakeInstaller, FakeStt, FakeTts, make_engines


@pytest.fixture(autouse=True)
def isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("OMNIS_SPEECH_HOME", str(tmp_path / "speech"))
    monkeypatch.setenv("OMNIS_MODELS_HOME", str(tmp_path / "models"))
    monkeypatch.delenv("OMNIS_SPEECH_BLOCKLIST", raising=False)


def run(engines=None, *lines):
    events: list[dict] = []
    server = Server(engines or make_engines(), events.append)
    for line in lines:
        server.handle_line(json.dumps(line) if not isinstance(line, str) else line)
    server.drain()
    server.close()
    return events


def synth(segment_id="s1", strategy="designed", **extra):
    return {"cmd": "synth", "segment_id": segment_id, "text": "Hello there", "strategy": strategy, "speed": 1.0, **extra}


def test_synth_chunks_are_at_most_100ms_and_final_is_last_only():
    events = run(None, synth())
    pcm = [e for e in events if e["event"] == "pcm"]
    assert len(pcm) >= 5
    limit = protocol.chunk_bytes(24000)
    assert limit == 4800
    sizes = [len(base64.b64decode(e["data"])) for e in pcm]
    assert max(sizes) <= limit
    assert [e["final"] for e in pcm] == [False] * (len(pcm) - 1) + [True]
    assert all(e["segment_id"] == "s1" and e["rate"] == 24000 for e in pcm)
    assert sum(sizes) == 24000 * 450 // 1000 * 2


def test_synth_routes_each_strategy_to_its_engine_with_fields():
    engines = make_engines()
    run(engines, synth("a", "designed", ref_voice="/x/ref.wav"), synth("b", "instruct", instruct="calm"), synth("c", "kokoro", kokoro_voice="af_x"))
    assert engines.designed.requests[0].ref_voice == "/x/ref.wav"
    assert engines.instruct.requests[0].instruct == "calm"
    assert engines.kokoro.requests[0].kokoro_voice == "af_x"


def test_native_strategy_is_not_a_sidecar_strategy():
    events = run(None, synth(strategy="native"))
    assert events == [{"event": "error", "segment_id": "s1", "code": "bad_request", "message": "strategy must be designed, instruct or kokoro"}]


def test_unavailable_engine_reports_model_missing_before_any_pcm():
    events = run(make_engines(designed=FakeTts("designed", ready=False)), synth())
    assert [e["event"] for e in events] == ["error"]
    assert events[0]["code"] == "model_missing" and events[0]["segment_id"] == "s1"


def test_cancel_stops_a_segment_mid_stream():
    gate = threading.Event()
    engines = make_engines(designed=FakeTts("designed", gate=gate))
    events: list[dict] = []
    seen = threading.Event()

    def write(message):
        events.append(message)
        if message["event"] == "pcm":
            seen.set()

    server = Server(engines, write)
    server.handle_line(json.dumps(synth()))
    assert seen.wait(5)
    server.handle_line(json.dumps({"cmd": "cancel", "segment_id": "s1"}))
    gate.set()
    server.drain()
    server.close()
    assert events[-1] == {"event": "cancelled", "segment_id": "s1"}
    assert not any(e.get("final") for e in events)


def test_cancel_without_id_cancels_everything():
    gate = threading.Event()
    engines = make_engines(designed=FakeTts("designed", gate=gate), kokoro=FakeTts("kokoro", gate=gate))
    events: list[dict] = []
    first_pcm: set[str] = set()
    both = threading.Event()

    def write(message):  # runs under the server's write lock, so it must not block
        events.append(message)
        if message["event"] == "pcm":
            first_pcm.add(message["segment_id"])
            if len(first_pcm) == 2:
                both.set()

    server = Server(engines, write)
    server.handle_line(json.dumps(synth("a", "designed")))
    server.handle_line(json.dumps(synth("b", "kokoro")))
    assert both.wait(5)
    server.handle_line(json.dumps({"cmd": "cancel"}))
    gate.set()
    server.drain()
    server.close()
    cancelled = {e["segment_id"] for e in events if e["event"] == "cancelled"}
    assert cancelled == {"a", "b"}


@pytest.mark.parametrize(
    "line,code",
    [
        ("not json", "bad_json"),
        ('{"cmd":"explode"}', "bad_command"),
        ('[1]', "bad_command"),
        (json.dumps({**synth(), "text": ""}), "bad_request"),
        (json.dumps({**synth(), "text": "x" * 2001}), "bad_request"),
        (json.dumps({**synth(), "speed": 9}), "bad_request"),
        (json.dumps({"cmd": "transcribe", "pcm": "###", "rate": 16000}), "bad_request"),
        (json.dumps({"cmd": "transcribe", "pcm": base64.b64encode(b"abc").decode(), "rate": 16000}), "bad_request"),
        (json.dumps({"cmd": "install", "names": []}), "bad_request"),
    ],
)
def test_malformed_commands_report_a_code_without_echoing_content(line, code):
    events = run(None, line)
    assert len(events) == 1 and events[0]["event"] == "error" and events[0]["code"] == code
    assert "x" * 50 not in json.dumps(events[0])


def test_transcribe_returns_text_and_timing():
    stt = FakeStt()
    pcm = base64.b64encode(b"\x00\x01" * 1600).decode()
    events = run(make_engines(parakeet=stt), {"cmd": "transcribe", "id": "t1", "pcm": pcm, "rate": 16000, "glossary": ["Priya"]})
    assert events[0]["event"] == "transcript" and events[0]["id"] == "t1" and events[0]["text"] == "send it to Priya"
    assert isinstance(events[0]["ms"], int)
    assert stt.calls == [(3200, 16000, ["Priya"])]


def test_transcribe_without_model_reports_missing():
    events = run(make_engines(parakeet=FakeStt(ready=False)), {"cmd": "transcribe", "id": "t", "pcm": "", "rate": 16000})
    assert events[0]["code"] == "model_missing" and events[0]["id"] == "t"


def test_design_caches_the_clip_by_prompt_hash(tmp_path):
    engine = FakeDesign()
    cmd = {"cmd": "design", "id": "d", "persona_id": "velvet", "prompt": "a low, warm, slow synthetic voice"}
    first = run(make_engines(design=engine), cmd)
    second = run(make_engines(design=engine), cmd)
    assert first[0]["cached"] is False and second[0]["cached"] is True
    assert engine.rendered == ["a low, warm, slow synthetic voice"]
    assert first[0]["path"] == second[0]["path"]
    assert first[0]["path"].startswith(str(tmp_path / "speech"))
    other = run(make_engines(design=engine), {**cmd, "prompt": "a bright, quick synthetic voice"})
    assert other[0]["path"] != first[0]["path"] and len(engine.rendered) == 2


@pytest.mark.parametrize(
    "persona_id,prompt",
    [
        ("velvet", "x" * 401),
        ("velvet", "sounds like a famous actor"),
        ("velvet", "a voice like Morgan Freeman"),
        ("velvet", "   "),
        ("../evil", "a calm voice"),
        ("Velvet", "a calm voice"),
    ],
)
def test_design_rejects_bad_prompts_and_ids(persona_id, prompt):
    engine = FakeDesign()
    events = run(make_engines(design=engine), {"cmd": "design", "id": "d", "persona_id": persona_id, "prompt": prompt})
    assert events[0]["event"] == "error" and events[0]["code"] in ("bad_prompt", "bad_request")
    assert engine.rendered == []


def test_prompt_of_exactly_400_chars_is_accepted():
    assert design.validate_prompt("a" * 400) == "a" * 400


def test_design_without_model_reports_missing():
    events = run(make_engines(design=FakeDesign(ready=False)), {"cmd": "design", "id": "d", "persona_id": "p", "prompt": "calm voice"})
    assert events[0]["code"] == "model_missing"


def test_install_reports_progress_then_done_and_refuses_unpinned():
    installer = FakeInstaller()
    events = run(make_engines(installer=installer), {"cmd": "install", "id": "i", "names": ["kokoro-82m"]})
    assert [e["event"] for e in events] == ["install.progress", "install.done"]
    assert events[1]["models"] == {"kokoro-82m": "installed"}
    bad = run(make_engines(installer=installer), {"cmd": "install", "id": "i", "names": ["bad"]})
    assert bad[0]["code"] == "model_unpinned"


def test_status_reports_engines_and_models():
    events = run(make_engines(designed=FakeTts("d", ready=False)), {"cmd": "status", "id": "s"})
    status = events[0]
    assert status["event"] == "status" and status["ready"] is True and status["id"] == "s"
    assert status["engines"]["designed"] is False and status["engines"]["kokoro"] is True
    assert status["models"] == {"kokoro-82m": "missing"}
