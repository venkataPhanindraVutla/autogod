import json
import subprocess
import sys
from pathlib import Path

import pytest

BENCH = Path(__file__).resolve().parents[1] / "bench"
sys.path.insert(0, str(BENCH))
import bench  # noqa: E402


def test_phrases_cover_the_required_categories():
    data = json.loads((BENCH / "phrases.json").read_text())
    phrases = data["phrases"]
    assert len(phrases) == 40
    joined = " ".join(phrases).lower()
    for needle in ("slash", " at ", "dollars", "yes", "no.", "stop"):
        assert needle in joined
    assert any(name in joined for name in (g.lower() for g in data["glossary"]))


def test_wer():
    assert bench.wer("send it to Priya", "Send it to priya.") == 0
    assert bench.wer("a b c d", "a x c") == pytest.approx(0.5)
    assert bench.wer("", "") == 0


def test_report_has_every_measured_column():
    report = bench.render_report(
        {"apple": {"wer": 0.1, "p50": 200, "p95": 300, "n": 40}},
        {"kokoro": {"ttfa_p50": 90, "ttfa_p95": 140, "rtf": 0.2, "rss_mb": 400, "fallback": 0.0}},
        "2026-10-22",
    )
    assert "| apple | 0.100 |" in report and "| kokoro | 90 |" in report and "Peak RSS" in report


def test_bench_refuses_to_run_without_the_live_flag(tmp_path):
    out = subprocess.run([sys.executable, "-P", str(BENCH / "bench.py"), "run"], capture_output=True, text=True, cwd=tmp_path, env={"PATH": "/usr/bin:/bin"})
    assert out.returncode != 0 and "OMNIS_VOICE_LIVE=1" in out.stderr
