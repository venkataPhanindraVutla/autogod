"""Manual voice bench (ADR-0009). Opt-in: needs OMNIS_VOICE_LIVE=1, a real microphone and installed models.

    OMNIS_VOICE_LIVE=1 OMNIS_VOICE_HELPER=/path/to/omnis-voice-helper uv run --project apps/speech-sidecar \
        python apps/speech-sidecar/bench/bench.py record
    ... python apps/speech-sidecar/bench/bench.py run

`record` walks you through phrases.json and writes one WAV per phrase (16 kHz mono) under
OMNIS_BENCH_DIR (default ~/.omnis/bench). `run` measures STT (WER and latency, apple vs parakeet) and TTS
(time-to-first-audio, real-time factor, peak RSS, fallback rate per strategy) and writes
tasks/reports/voice-bench.md. Nothing here is imported by the sidecar and no test runs it; the pure
helpers (`wer`, `percentile`, `render_report`) are unit tested.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
PROJECT = HERE.parent
REPORT = PROJECT.parents[1] / "tasks" / "reports" / "voice-bench.md"
BUDGET_MS = 450
TTS_LINES = [
    "Good morning. I have your schedule for today.",
    "Your report is ready, and I sent it to Priya.",
    "Nothing needs your attention right now, so I will keep an eye on things.",
]
BENCH_DESIGN_PROMPT = "A calm, clear, synthetic adult voice with a steady medium pace and a friendly tone."


# --- pure helpers (unit tested) ------------------------------------------------------------


def normalize(text: str) -> list[str]:
    return re.sub(r"[^a-z0-9@ ]+", " ", text.lower()).split()


def wer(reference: str, hypothesis: str) -> float:
    ref, hyp = normalize(reference), normalize(hypothesis)
    if not ref:
        return 0.0 if not hyp else 1.0
    row = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        prev, row[0] = row[0], i
        for j, h in enumerate(hyp, 1):
            prev, row[j] = row[j], min(row[j] + 1, row[j - 1] + 1, prev + (r != h))
    return row[len(hyp)] / len(ref)


def percentile(values: list[float], q: float) -> float:
    if not values:
        return float("nan")
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(round(q * (len(ordered) - 1))))]


def render_report(stt: dict[str, dict], tts: dict[str, dict], date: str) -> str:
    lines = [f"# Voice bench ({date})", "", "Measured on this Mac by `apps/speech-sidecar/bench/bench.py`.", "", "## STT", ""]
    lines += ["| Engine | Mean WER | p50 ms | p95 ms | Phrases |", "|---|---|---|---|---|"]
    for name, row in stt.items():
        lines.append(f"| {name} | {row['wer']:.3f} | {row['p50']:.0f} | {row['p95']:.0f} | {row['n']} |")
    lines += ["", "## TTS", "", "| Strategy | TTFA p50 ms | TTFA p95 ms | RTF | Peak RSS MB | Fallback rate (>450 ms) |", "|---|---|---|---|---|---|"]
    for name, row in tts.items():
        lines.append(f"| {name} | {row['ttfa_p50']:.0f} | {row['ttfa_p95']:.0f} | {row['rtf']:.2f} | {row['rss_mb']:.0f} | {row['fallback']:.0%} |")
    lines += ["", "Budget: STT release to final <= 300 ms; persona time-to-first-audio <= 450 ms.", ""]
    return "\n".join(lines)


# --- live pieces ---------------------------------------------------------------------------


def require_live() -> None:
    if os.environ.get("OMNIS_VOICE_LIVE") != "1":
        sys.exit("The bench uses the real microphone and models. Set OMNIS_VOICE_LIVE=1 to run it.")


def bench_dir() -> Path:
    path = Path(os.environ.get("OMNIS_BENCH_DIR") or Path.home() / ".omnis" / "bench")
    path.mkdir(parents=True, exist_ok=True)
    return path


def helper() -> str:
    path = os.environ.get("OMNIS_VOICE_HELPER")
    if not path or not os.access(path, os.X_OK):
        sys.exit("Set OMNIS_VOICE_HELPER to the built omnis-voice-helper binary.")
    return path


def load_phrases() -> dict:
    return json.loads((HERE / "phrases.json").read_text())


def cmd_record(args: argparse.Namespace) -> None:
    require_live()
    out = bench_dir()
    for index, phrase in enumerate(load_phrases()["phrases"]):
        target = out / f"{index:02d}.wav"
        if target.exists() and not args.redo:
            continue
        input(f"\n[{index + 1}/40] Read aloud:\n    {phrase}\nPress Enter, then speak. ")
        subprocess.run([helper(), "--record", str(target), str(args.seconds)], check=True, stdout=subprocess.DEVNULL)
    print(f"Recorded to {out}")


class Sidecar:
    def __init__(self) -> None:
        self.proc = subprocess.Popen(
            ["uv", "run", "--project", str(PROJECT), "omnis-speech"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
        )
        self.send({"cmd": "status", "id": "boot"})
        self.read_until(lambda e: e.get("event") == "status", 120)

    def send(self, message: dict) -> None:
        assert self.proc.stdin
        self.proc.stdin.write(json.dumps(message) + "\n")
        self.proc.stdin.flush()

    def read_until(self, predicate, timeout: float) -> dict:
        assert self.proc.stdout
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            line = self.proc.stdout.readline()
            if not line:
                break
            event = json.loads(line)
            if predicate(event):
                return event
        raise TimeoutError("sidecar did not answer")

    def rss_mb(self) -> float:
        out = subprocess.run(["ps", "-o", "rss=", "-p", str(self.proc.pid)], capture_output=True, text=True).stdout.strip()
        return int(out or 0) / 1024

    def close(self) -> None:
        if self.proc.stdin:
            self.proc.stdin.close()
        self.proc.wait(timeout=30)


def read_wav(path: Path) -> tuple[bytes, int]:
    with wave.open(str(path)) as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise ValueError(f"{path} must be mono 16-bit")
        return handle.readframes(handle.getnframes()), handle.getframerate()


def bench_stt(phrases: list[str], glossary: list[str]) -> dict[str, dict]:
    recordings = bench_dir()
    glossary_file = Path(tempfile.mkdtemp()) / "glossary.txt"
    glossary_file.write_text("\n".join(glossary))
    results: dict[str, dict] = {}
    scores, times = [], []
    for index, phrase in enumerate(phrases):
        wav = recordings / f"{index:02d}.wav"
        out = subprocess.run([helper(), "--transcribe", str(wav), str(glossary_file)], capture_output=True, text=True)
        reply = json.loads(out.stdout or '{"ok": false}')
        scores.append(wer(phrase, reply.get("text", "")))
        times.append(float(reply.get("ms", float("nan"))))
    results["apple (dictation, glossary)"] = _stt_row(scores, times)
    sidecar = Sidecar()
    scores, times = [], []
    try:
        for index, phrase in enumerate(phrases):
            pcm, rate = read_wav(recordings / f"{index:02d}.wav")
            started = time.monotonic()
            sidecar.send({"cmd": "transcribe", "id": f"t{index}", "pcm": base64.b64encode(pcm).decode(), "rate": rate, "glossary": glossary})
            event = sidecar.read_until(lambda e, i=index: e.get("id") == f"t{i}", 60)
            times.append((time.monotonic() - started) * 1000)
            scores.append(wer(phrase, event.get("text", "")))
    finally:
        sidecar.close()
    results["parakeet"] = _stt_row(scores, times)
    return results


def _stt_row(scores: list[float], times: list[float]) -> dict:
    return {"wer": sum(scores) / max(1, len(scores)), "p50": percentile(times, 0.5), "p95": percentile(times, 0.95), "n": len(scores)}


def bench_tts() -> dict[str, dict]:
    sidecar = Sidecar()
    results: dict[str, dict] = {}
    try:
        sidecar.send({"cmd": "design", "id": "d", "persona_id": "bench", "prompt": BENCH_DESIGN_PROMPT})
        design = sidecar.read_until(lambda e: e.get("id") == "d", 600)
        ref = design.get("path")
        for strategy in ("designed", "instruct", "kokoro"):
            ttfas, audio_s, wall_s, peak = [], 0.0, 0.0, 0.0
            for n, text in enumerate(TTS_LINES):
                segment = f"{strategy}{n}"
                started = time.monotonic()
                sidecar.send({"cmd": "synth", "segment_id": segment, "text": text, "strategy": strategy, "speed": 1.0,
                              "ref_voice": ref, "instruct": "calm and clear", "kokoro_voice": "af_heart"})
                first = None
                while True:
                    event = sidecar.read_until(lambda e, s=segment: e.get("segment_id") == s, 120)
                    if event["event"] == "error":
                        first = float("inf")
                        break
                    if first is None:
                        first = (time.monotonic() - started) * 1000
                    audio_s += len(base64.b64decode(event["data"])) / 2 / event["rate"]
                    if event["final"]:
                        break
                wall_s += time.monotonic() - started
                ttfas.append(first)
                peak = max(peak, sidecar.rss_mb())
            results[strategy] = {
                "ttfa_p50": percentile(ttfas, 0.5), "ttfa_p95": percentile(ttfas, 0.95),
                "rtf": wall_s / audio_s if audio_s else float("nan"), "rss_mb": peak,
                "fallback": sum(1 for t in ttfas if t > BUDGET_MS) / len(ttfas),
            }
    finally:
        sidecar.close()
    return results


def cmd_run(_: argparse.Namespace) -> None:
    require_live()
    data = load_phrases()
    stt = bench_stt(data["phrases"], data["glossary"])
    tts = bench_tts()
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(render_report(stt, tts, time.strftime("%Y-%m-%d")))
    print(f"Wrote {REPORT}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    record = sub.add_parser("record")
    record.add_argument("--seconds", type=float, default=6.0)
    record.add_argument("--redo", action="store_true")
    record.set_defaults(func=cmd_record)
    sub.add_parser("run").set_defaults(func=cmd_run)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
