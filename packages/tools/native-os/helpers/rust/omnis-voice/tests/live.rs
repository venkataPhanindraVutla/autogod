//! The Linux live suite: the real helper binary with real devices against a real PulseAudio server and
//! speech-dispatcher (espeak-ng). It only runs when `OMNIS_LINUX_VOICE_LIVE=1`, inside the container
//! that `docker/linux-voice-session.sh` sets up: a PulseAudio null sink `omnis_test` (the default sink)
//! and a null source `omnis_mic` (the default source). Nothing here touches the host.
//!
//! What it proves: neutral segments are spoken by speech-dispatcher and audible on the sink; `stop`
//! silences it; persona audio from the (fake) sidecar plays through cpal to the sink; the microphone is
//! captured through cpal and reaches the sidecar as 16 kHz PCM; echo cancellation is reported off unless
//! a PulseAudio `echo-cancel` source exists, in which case it is selected.

#![cfg(target_os = "linux")]

mod support;

use serde_json::json;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use support::{persona, speak_cmd, Session};

fn live() -> bool {
    std::env::var("OMNIS_LINUX_VOICE_LIVE").as_deref() == Ok("1")
}

macro_rules! live_only {
    () => {
        if !live() {
            eprintln!("skipped: set OMNIS_LINUX_VOICE_LIVE=1 inside the Linux test container");
            return;
        }
    };
}

const PASS_THROUGH: &[&str] = &[
    "HOME",
    "USER",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "PULSE_RUNTIME_PATH",
    "PULSE_SERVER",
    "LANG",
];

fn start(extra: &[(&str, &str)]) -> Session {
    let owned: Vec<(String, String)> =
        PASS_THROUGH.iter().filter_map(|n| std::env::var(n).ok().map(|v| ((*n).to_string(), v))).collect();
    let mut env: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    env.extend_from_slice(extra);
    Session::start_with(&["--voice"], &env, true)
}

/// Records the sink's monitor as 16 kHz mono s16le for as long as it lives.
struct Capture {
    child: Child,
    path: std::path::PathBuf,
}

impl Capture {
    fn start(dir: &std::path::Path, name: &str) -> Capture {
        let path = dir.join(name);
        let file = std::fs::File::create(&path).unwrap();
        let child = Command::new("parec")
            .args(["-d", "omnis_test.monitor", "--format=s16le", "--rate=16000", "--channels=1", "--latency-msec=20"])
            .stdout(file)
            .stderr(Stdio::null())
            .spawn()
            .expect("parec (pulseaudio-utils) is installed in the test image");
        std::thread::sleep(Duration::from_millis(300));
        Capture { child, path }
    }

    fn finish(mut self) -> Vec<i16> {
        std::thread::sleep(Duration::from_millis(300));
        let _ = self.child.kill();
        let _ = self.child.wait();
        let bytes = std::fs::read(&self.path).unwrap();
        bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect()
    }
}

fn peak(samples: &[i16]) -> i32 {
    samples.iter().map(|s| (*s as i32).abs()).max().unwrap_or(0)
}

#[test]
fn a_neutral_line_is_spoken_by_speech_dispatcher_and_is_audible_on_the_sink() {
    live_only!();
    let dir = tempfile::tempdir().unwrap();
    let capture = Capture::start(dir.path(), "neutral.raw");
    let mut s = start(&[]);
    let voices = s.send(json!({"cmd": "voices.native"}));
    let list = s.reply(&voices);
    let list = list["voices"].as_array().unwrap();
    assert!(!list.is_empty(), "speech-dispatcher lists its voices");
    assert!(list.iter().all(|v| v["id"].is_string() && v["language"].is_string() && v["quality"].is_string()));

    let id = s.send(speak_cmd(
        json!([{"text": "Send two hundred dollars to account four four one seven?", "register": "neutral"}]),
        persona("designed", json!({"ref_voice": "/fake/ref.wav"})),
        "",
        1.0,
    ));
    assert_eq!(s.reply(&id)["ok"], true);
    s.wait_for("speak.done", 20_000, |e| e["event"] == "speak.done" && e["id"] == id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(segment["engine"], "native");
    // Neutral never has a fallback: it is the native voice by definition, and there is no sidecar here.
    assert!(segment.get("fallback_reason").is_none(), "{segment}");
    assert!(s.of_id("speak.done", &id)[0].get("interrupted").is_none());
    assert!(s.of("error").is_empty(), "{:?}", s.of("error"));
    let samples = capture.finish();
    assert!(peak(&samples) > 500, "speech is audible on the null sink (peak {})", peak(&samples));
}

#[test]
fn stop_silences_speech_dispatcher_within_50_ms() {
    live_only!();
    let dir = tempfile::tempdir().unwrap();
    let capture = Capture::start(dir.path(), "stop.raw");
    let mut s = start(&[]);
    let long =
        "This is a long sentence that keeps going so that the stop command has plenty of speech left to cut off. "
            .repeat(6);
    let id = s.send(speak_cmd(json!([{"text": long, "register": "neutral"}]), persona("native", json!({})), "", 1.0));
    s.wait_for("the voice to start", 20_000, |e| e["event"] == "speak.segment" && e["id"] == id);
    std::thread::sleep(Duration::from_millis(500));
    let t0 = Instant::now();
    let stop = s.send(json!({"cmd": "stop"}));
    let reply = s.reply(&stop);
    let at = s.arrival_after(t0, |e| *e == reply).unwrap();
    assert!(at < Duration::from_millis(50), "{at:?}");
    assert_eq!(s.event_named("speak.done", &id)["interrupted"], true);
    std::thread::sleep(Duration::from_millis(1200));
    let samples = capture.finish();
    // Whatever was said, the last half second is silence.
    let tail = &samples[samples.len().saturating_sub(8000)..];
    assert!(peak(tail) < 200, "speech continued after stop (tail peak {})", peak(tail));
    assert!(peak(&samples) > 500, "speech was audible before the stop");
}

#[test]
fn persona_audio_from_the_sidecar_plays_through_cpal_to_the_sink() {
    live_only!();
    let dir = tempfile::tempdir().unwrap();
    let capture = Capture::start(dir.path(), "persona.raw");
    let mut s = start(&[("OMNIS_VOICE_FAKE_SIDECAR", "self"), ("FAKE_SIDECAR_TONE", "1")]);
    s.ready();
    let id = s.send(speak_cmd(
        json!([{"text": "A persona line.", "register": "persona"}]),
        persona("kokoro", json!({})),
        "",
        1.0,
    ));
    assert_eq!(s.reply(&id)["ok"], true);
    s.wait_for("speak.done", 20_000, |e| e["event"] == "speak.done" && e["id"] == id);
    assert_eq!(s.of_id("speak.segment", &id)[0]["engine"], "kokoro");
    let samples = capture.finish();
    assert!(peak(&samples) > 1000, "the tone is audible on the null sink (peak {})", peak(&samples));
}

#[test]
fn listening_captures_the_microphone_through_cpal_and_reports_echo_cancellation_off() {
    live_only!();
    let mut s = start(&[("OMNIS_VOICE_FAKE_SIDECAR", "self")]);
    s.ready();
    let id = s.send(json!({"cmd": "listen.start", "engine": "parakeet", "locale": "en-US", "glossary": ["Priya"]}));
    let reply = s.reply(&id);
    assert_eq!(reply["ok"], true, "{reply}");
    std::thread::sleep(Duration::from_millis(1500));
    let stop = s.send(json!({"cmd": "listen.stop"}));
    s.reply(&stop);
    let done = s.event_named("listen.final", &id);
    let heard: u64 = done["text"].as_str().unwrap().trim_start_matches("parakeet heard ").parse().unwrap();
    // 16 kHz 16-bit mono: about 32,000 bytes a second. A running capture delivers most of 1.5 s.
    assert!(heard > 20_000, "{heard}");
    let notes: Vec<_> = s.of("error").into_iter().filter(|e| e["code"] == "voice_processing_unavailable").collect();
    assert_eq!(notes.len(), 1, "echo cancellation is reported off exactly once");
}

#[test]
fn an_echo_cancel_source_is_selected_when_the_module_is_loaded() {
    live_only!();
    let loaded = Command::new("pactl")
        .args([
            "load-module",
            "module-echo-cancel",
            "aec_method=null",
            "source_name=echo_cancel_source",
            "sink_name=echo_cancel_sink",
        ])
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    // The other tests assume the module is absent: unload it however this one ends.
    struct Unload(Option<String>);
    impl Drop for Unload {
        fn drop(&mut self) {
            if let Some(index) = &self.0 {
                let _ = Command::new("pactl").args(["unload-module", index]).status();
            }
        }
    }
    let _unload = Unload(loaded.clone());
    if loaded.is_none() {
        eprintln!("skipped: module-echo-cancel could not be loaded in this container");
        return;
    }
    let mut s = start(&[("OMNIS_VOICE_FAKE_SIDECAR", "self")]);
    s.ready();
    let id = s.send(json!({"cmd": "listen.start", "engine": "parakeet", "locale": "en-US", "glossary": []}));
    assert_eq!(s.reply(&id)["ok"], true);
    std::thread::sleep(Duration::from_millis(300));
    let stop = s.send(json!({"cmd": "listen.stop"}));
    s.reply(&stop);
    s.event_named("listen.final", &id);
    assert!(s.of("error").iter().all(|e| e["code"] != "voice_processing_unavailable"), "{:?}", s.of("error"));
}
