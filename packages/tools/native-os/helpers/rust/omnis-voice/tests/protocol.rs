//! ADR-0009 appendix A against the real `omnis-voice-helper --voice` binary with fake devices
//! (`OMNIS_VOICE_FAKE=1`: no microphone, no speakers, no system voice, no models) and the fake sidecar
//! (`OMNIS_VOICE_FAKE_SIDECAR=self`). Same cases as the macOS helper's `voice-helper.test.ts`, minus
//! Apple speech. Runs on every OS the helper builds for.

mod support;

use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use support::{log_entries, persona, speak_cmd, write_fixture, Session, BIN};

struct Rig {
    dir: tempfile::TempDir,
    wav: PathBuf,
    count: usize,
}

fn rig() -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let wav = write_fixture(dir.path());
    Rig { dir, wav, count: 0 }
}

impl Rig {
    fn start(&mut self, env: &[(&str, &str)], sidecar: bool) -> (Session, PathBuf) {
        self.count += 1;
        let log = self.dir.path().join(format!("sidecar-{}.log", self.count));
        let (wav, log_text) = (self.wav.to_string_lossy().into_owned(), log.to_string_lossy().into_owned());
        let mut all: Vec<(&str, &str)> = vec![("OMNIS_VOICE_FAKE_INPUT", &wav), ("FAKE_SIDECAR_LOG", &log_text)];
        if sidecar {
            all.push(("OMNIS_VOICE_FAKE_SIDECAR", "self"));
        }
        all.extend_from_slice(env);
        (Session::start(&all), log)
    }
}

fn neutral(text: &str) -> Value {
    json!({"text": text, "register": "neutral"})
}

fn by_persona(text: &str) -> Value {
    json!({"text": text, "register": "persona"})
}

fn synths(log: &PathBuf) -> Vec<Value> {
    log_entries(log).into_iter().filter(|e| e["cmd"] == "synth").collect()
}

// MARK: protocol round trips

#[test]
fn status_reports_engines_sidecar_state_and_models() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], true);
    s.ready();
    let id = s.send(json!({"cmd": "status"}));
    let reply = s.reply(&id);
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["stt_engines"], json!(["parakeet"]));
    assert_eq!(reply["sidecar"], "ready");
    assert_eq!(reply["models"], json!({"kokoro-82m": "installed"}));
}

#[test]
fn without_a_sidecar_the_state_is_absent_and_no_engine_is_offered() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "status"}));
    let reply = s.reply(&id);
    assert_eq!((reply["stt_engines"].clone(), reply["sidecar"].clone()), (json!([]), json!("absent")));
}

#[test]
fn replies_have_no_event_key_failures_carry_code_and_message_and_events_echo_the_id() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "stop"}));
    assert_eq!(s.reply(&id), json!({"id": id, "ok": true}));
    let id = s.send(json!({"cmd": "listen.stop"}));
    let bad = s.reply(&id);
    let mut keys: Vec<&String> = bad.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["code", "id", "message", "ok"]);
    assert_eq!(bad["ok"], false);
    let speak = s.send(speak_cmd(json!([neutral("hi")]), persona("native", json!({})), "", 1.0));
    s.wait_for("speak.done", 8000, |e| e["event"] == "speak.done" && e["id"] == speak);
    assert_eq!(s.of_id("speak.started", &speak).len(), 1);
    for event in s.events().iter().filter(|e| e.get("event").is_some()) {
        assert!(event.get("id").is_none() || event["id"].is_string());
    }
}

#[test]
fn voices_native_lists_id_name_language_and_quality() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "voices.native"}));
    assert_eq!(
        s.reply(&id)["voices"],
        json!([
            {"id": "fake.voice.alpha", "name": "Alpha", "language": "en-US", "quality": "enhanced"},
            {"id": "fake.voice.beta", "name": "Beta", "language": "en-GB", "quality": "default"},
        ])
    );
}

#[test]
fn rejects_bad_lines_with_the_right_code_and_never_echoes_content() {
    let long = "a".repeat(61);
    let many = json!(vec![json!({"text": "a", "register": "neutral"}); 21]);
    let gloss_many = json!(vec!["a"; 201]);
    let cases: Vec<(String, &str)> = vec![
        ("not json".into(), "bad_json"),
        (json!({"cmd": "status"}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "explode"}).to_string(), "bad_command"),
        (json!({"id": "x", "cmd": "listen.start", "engine": "whisper"}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "listen.start", "engine": "parakeet", "glossary": gloss_many}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "listen.start", "engine": "parakeet", "glossary": [long]}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "speak", "segments": [], "persona": persona("native", json!({}))}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "speak", "segments": many, "persona": persona("native", json!({}))}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "speak", "segments": [{"text": "a", "register": "loud"}], "persona": persona("native", json!({}))}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "speak", "segments": [neutral("a")], "persona": persona("whisper", json!({}))}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "persona.prepare", "persona_id": "Bad Id", "design_prompt": "calm"}).to_string(), "bad_request"),
        (json!({"id": "x", "cmd": "persona.prepare", "persona_id": "velvet", "design_prompt": "a".repeat(401)}).to_string(), "bad_request"),
    ];
    let mut rig = rig();
    for (line, code) in cases {
        let (mut s, _) = rig.start(&[], false);
        s.raw(&line);
        let error = s.wait_for("an error", 8000, |e| e["ok"] == false || e["event"] == "error");
        assert_eq!(error["code"], code, "{line}");
        assert!(!error.to_string().contains("aaaa"));
    }
}

// MARK: listening

#[test]
fn the_apple_engine_is_not_available_here() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "listen.start", "engine": "apple", "locale": "en-US", "glossary": []}));
    let reply = s.reply(&id);
    assert_eq!((reply["ok"].clone(), reply["code"].clone()), (json!(false), json!("stt_unavailable")));
}

#[test]
fn listen_stop_without_a_session_is_an_error() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "listen.stop"}));
    let reply = s.reply(&id);
    assert_eq!((reply["ok"].clone(), reply["code"].clone()), (json!(false), json!("not_listening")));
}

#[test]
fn parakeet_buffers_16khz_pcm_and_sends_it_to_the_sidecar_on_listen_stop() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[], true);
    s.ready();
    let id = s.send(json!({"cmd": "listen.start", "engine": "parakeet", "locale": "en-US", "glossary": ["Priya"]}));
    let reply = s.reply(&id);
    assert_eq!(reply["engine"], "parakeet");
    std::thread::sleep(Duration::from_millis(600)); // let the fixture be consumed
    let stop = s.send(json!({"cmd": "listen.stop"}));
    s.reply(&stop);
    let done = s.event_named("listen.final", &id);
    assert_eq!(done["engine"], "parakeet");
    assert!(done["ms"].is_number());
    let heard: u64 = done["text"].as_str().unwrap().trim_start_matches("parakeet heard ").parse().unwrap();
    assert!((30_000..=34_000).contains(&heard), "{heard}"); // about one second of 16 kHz 16-bit mono
    assert!(log_entries(&log).iter().any(|e| e["cmd"] == "transcribe"));
}

#[test]
fn parakeet_without_a_sidecar_reports_sidecar_unavailable() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "listen.start", "engine": "parakeet", "locale": "en-US", "glossary": []}));
    s.reply(&id);
    let stop = s.send(json!({"cmd": "listen.stop"}));
    s.reply(&stop);
    let error = s.event_named("error", &id);
    assert_eq!(error["code"], "sidecar_unavailable");
}

#[test]
fn speech_detected_fires_for_the_loud_fixture() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(json!({"cmd": "listen.start", "engine": "parakeet", "locale": "en-US", "glossary": []}));
    s.reply(&id);
    s.event_named("speech.detected", &id);
}

// MARK: speaking

#[test]
fn plays_in_order_persona_goes_to_the_sidecar_and_neutral_text_never_does() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[], true);
    s.ready();
    let id = s.send(speak_cmd(
        json!([
            neutral("Send two hundred dollars to account 4417?"),
            by_persona("Sure, give me a second."),
            neutral("/Users/me/secret.txt")
        ]),
        persona("designed", json!({"ref_voice": "/fake/ref.wav"})),
        "fake.voice.alpha",
        0.8,
    ));
    assert_eq!(s.reply(&id)["ok"], true);
    s.event_named("speak.done", &id);
    assert_eq!(s.of_id("speak.started", &id).len(), 1);
    let segments = s.of_id("speak.segment", &id);
    let engines: Vec<(u64, String)> =
        segments.iter().map(|e| (e["index"].as_u64().unwrap(), e["engine"].as_str().unwrap().to_string())).collect();
    assert_eq!(engines, [(0, "native".into()), (1, "designed".into()), (2, "native".into())]);
    assert!(segments.iter().all(|e| e["ttfa_ms"].is_number() && e.get("fallback_reason").is_none()));
    // Ordered playback: every block of segment N plays before any block of segment N+1.
    let order: Vec<String> =
        s.of("fake.audio").iter().map(|e| e["tag"].as_str().unwrap().split(':').next().unwrap().to_string()).collect();
    let mut sorted = order.clone();
    sorted.sort();
    assert_eq!(order, sorted);
    assert_eq!(order.iter().collect::<std::collections::BTreeSet<_>>().len(), 3);
    let calls = synths(&log);
    assert_eq!(calls.iter().map(|e| e["text"].clone()).collect::<Vec<_>>(), [json!("Sure, give me a second.")]);
    assert_eq!(
        (calls[0]["strategy"].clone(), calls[0]["ref_voice"].clone()),
        (json!("designed"), json!("/fake/ref.wav"))
    );
}

#[test]
fn an_all_neutral_utterance_sends_nothing_to_the_sidecar_even_for_a_designed_persona() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[], true);
    s.ready();
    let id = s.send(speak_cmd(
        json!([neutral("Error: the file was not found.")]),
        persona("designed", json!({"ref_voice": "/fake/ref.wav"})),
        "",
        1.0,
    ));
    s.event_named("speak.done", &id);
    assert!(synths(&log).is_empty());
    assert_eq!(s.of_id("speak.segment", &id)[0]["engine"], "native");
}

#[test]
fn stop_flushes_playback_within_50_ms_and_reports_the_job_interrupted() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = s.send(speak_cmd(json!([neutral(&"word ".repeat(80))]), persona("native", json!({})), "", 1.0));
    s.wait_for("audio", 8000, |e| e["event"] == "fake.audio");
    let t0 = Instant::now();
    let stop = s.send(json!({"cmd": "stop"}));
    let reply = s.reply(&stop);
    let at = s.arrival_after(t0, |e| *e == reply).unwrap();
    assert!(at < Duration::from_millis(50), "{at:?}");
    let before = s.of("fake.audio").len();
    std::thread::sleep(Duration::from_millis(400));
    assert_eq!(s.of("fake.audio").len(), before);
    assert_eq!(s.of_id("speak.done", &id)[0]["interrupted"], true);
}

#[test]
fn stop_cancels_pending_sidecar_synthesis() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[("FAKE_SIDECAR_FIRST_PCM_MS", "300")], true);
    s.ready();
    s.send(speak_cmd(json!([by_persona("a persona line")]), persona("kokoro", json!({})), "", 1.0));
    std::thread::sleep(Duration::from_millis(50));
    let stop = s.send(json!({"cmd": "stop"}));
    s.reply(&stop);
    std::thread::sleep(Duration::from_millis(600));
    assert!(log_entries(&log).iter().any(|e| e["cmd"] == "cancel"));
    assert!(s.of("fake.audio").is_empty());
    assert!(s.of("speak.segment").is_empty());
}

#[test]
fn listen_start_while_speaking_flushes_playback_first() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let speak = s.send(speak_cmd(json!([neutral(&"word ".repeat(80))]), persona("native", json!({})), "", 1.0));
    s.wait_for("audio", 8000, |e| e["event"] == "fake.audio");
    let listen = s.send(json!({"cmd": "listen.start", "engine": "parakeet", "locale": "en-US", "glossary": []}));
    s.reply(&listen);
    let events = s.events();
    let done = events.iter().position(|e| e["event"] == "speak.done" && e["id"] == speak).unwrap();
    let reply = events.iter().position(|e| e["id"] == listen && e["ok"] == true).unwrap();
    assert!(done < reply);
    let after = s.of("fake.audio").len();
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(s.of("fake.audio").len(), after);
}

// MARK: per-segment fallback

fn persona_line(s: &mut Session, strategy: &str, extra: Value) -> String {
    s.send(speak_cmd(json!([by_persona("A persona line.")]), persona(strategy, extra), "", 1.0))
}

#[test]
fn no_sidecar_configured_falls_to_native_with_sidecar_absent() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], false);
    let id = persona_line(&mut s, "designed", json!({"ref_voice": "/fake/ref.wav"}));
    s.event_named("speak.done", &id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(
        (segment["index"].clone(), segment["engine"].clone(), segment["fallback_reason"].clone()),
        (json!(0), json!("native"), json!("sidecar_absent"))
    );
}

#[test]
fn a_sidecar_that_is_still_starting_falls_to_native_with_sidecar_not_ready() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[("FAKE_SIDECAR_DELAY_MS", "3000")], true);
    let id = persona_line(&mut s, "designed", json!({"ref_voice": "/fake/ref.wav"}));
    s.event_named("speak.done", &id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(
        (segment["engine"].clone(), segment["fallback_reason"].clone()),
        (json!("native"), json!("sidecar_not_ready"))
    );
}

#[test]
fn designed_without_a_reference_clip_falls_to_kokoro() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], true);
    s.ready();
    let id = persona_line(&mut s, "designed", json!({}));
    s.event_named("speak.done", &id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(
        (segment["engine"].clone(), segment["fallback_reason"].clone()),
        (json!("kokoro"), json!("ref_voice_missing"))
    );
}

#[test]
fn a_missing_model_falls_to_kokoro_and_reports_the_sidecar_code() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[("FAKE_SIDECAR_MODE", "missing")], true);
    s.ready();
    let id = persona_line(&mut s, "designed", json!({"ref_voice": "/fake/ref.wav"}));
    s.event_named("speak.done", &id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(
        (segment["engine"].clone(), segment["fallback_reason"].clone()),
        (json!("kokoro"), json!("model_missing"))
    );
}

#[test]
fn an_engine_the_sidecar_reports_unavailable_is_skipped_without_asking_it() {
    // Non-Apple platforms have no Qwen: status says so and the helper goes straight to kokoro.
    let mut rig = rig();
    let (mut s, log) = rig.start(&[("FAKE_SIDECAR_ENGINES_OFF", "designed,instruct")], true);
    s.ready();
    let id = persona_line(&mut s, "designed", json!({"ref_voice": "/fake/ref.wav"}));
    s.event_named("speak.done", &id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(
        (segment["engine"].clone(), segment["fallback_reason"].clone()),
        (json!("kokoro"), json!("model_missing"))
    );
    assert_eq!(synths(&log).iter().map(|e| e["strategy"].clone()).collect::<Vec<_>>(), [json!("kokoro")]);
}

#[test]
fn first_audio_over_the_450_ms_budget_falls_back_before_any_audio_plays_down_to_native() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[("FAKE_SIDECAR_FIRST_PCM_MS", "1500")], true);
    s.ready();
    let id = persona_line(&mut s, "designed", json!({"ref_voice": "/fake/ref.wav"}));
    s.wait_for("speak.done", 10_000, |e| e["event"] == "speak.done" && e["id"] == id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(
        (segment["engine"].clone(), segment["fallback_reason"].clone()),
        (json!("native"), json!("ttfa_exceeded"))
    );
    let entries = log_entries(&log);
    let strategies: Vec<Value> =
        entries.iter().filter(|e| e["cmd"] == "synth").map(|e| e["strategy"].clone()).collect();
    assert_eq!(strategies, [json!("designed"), json!("kokoro")]);
    assert_eq!(entries.iter().filter(|e| e["cmd"] == "cancel").count(), 2);
    assert!(s.of("fake.audio").iter().all(|e| e["tag"].as_str().unwrap().ends_with(":native")));
}

#[test]
fn a_fast_sidecar_meets_the_budget_and_reports_its_engine() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[("FAKE_SIDECAR_FIRST_PCM_MS", "40")], true);
    s.ready();
    let id = persona_line(&mut s, "kokoro", json!({}));
    s.event_named("speak.done", &id);
    let segment = &s.of_id("speak.segment", &id)[0];
    assert_eq!(segment["engine"], "kokoro");
    let ttfa = segment["ttfa_ms"].as_u64().unwrap();
    assert!((30..450).contains(&ttfa), "{ttfa}");
    assert!(segment.get("fallback_reason").is_none());
}

#[test]
fn with_no_system_voice_a_neutral_line_fails_loudly_and_never_goes_to_the_sidecar() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[("OMNIS_VOICE_FAKE_NATIVE", "unavailable")], true);
    s.ready();
    let id = s.send(speak_cmd(
        json!([neutral("Send two hundred dollars to account 4417?")]),
        persona("kokoro", json!({})),
        "",
        1.0,
    ));
    s.event_named("speak.done", &id);
    assert_eq!(s.event_named("error", &id)["code"], "native_tts_unavailable");
    assert!(s.of("speak.segment").is_empty());
    assert!(synths(&log).is_empty());
    assert!(!log_entries(&log).iter().any(|e| e.to_string().contains("4417")));
}

#[test]
fn strategy_native_never_touches_the_sidecar() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[], true);
    s.ready();
    let id = persona_line(&mut s, "native", json!({}));
    s.event_named("speak.done", &id);
    assert!(synths(&log).is_empty());
}

#[test]
fn restarts_the_sidecar_once_after_a_crash_then_reports_failed() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[("FAKE_SIDECAR_MODE", "crash")], true);
    s.ready();
    let first = persona_line(&mut s, "kokoro", json!({}));
    s.event_named("speak.done", &first);
    let segment = &s.of_id("speak.segment", &first)[0];
    assert_eq!(segment["engine"], "native");
    assert!(segment["fallback_reason"].is_string());
    let started = |log: &PathBuf| log_entries(log).iter().filter(|e| e.get("started").is_some()).count();
    assert_eq!(started(&log), 2);
    s.ready(); // the restarted sidecar answers status
    let second = persona_line(&mut s, "kokoro", json!({}));
    s.event_named("speak.done", &second);
    s.wait_for("sidecar_failed", 8000, |e| e["event"] == "error" && e["code"] == "sidecar_failed");
    let id = s.send(json!({"cmd": "status"}));
    assert_eq!(s.reply(&id)["sidecar"], "failed");
    assert_eq!(started(&log), 2);
}

// MARK: persona.prepare and models.install

#[test]
fn prepare_forwards_to_the_sidecar_and_returns_ref_voice() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], true);
    s.ready();
    let id = s.send(
        json!({"cmd": "persona.prepare", "persona_id": "velvet", "design_prompt": "a low, warm, slow synthetic voice"}),
    );
    assert_eq!(s.reply(&id)["ok"], true);
    s.event_named("prepare.progress", &id);
    assert_eq!(s.event_named("prepare.done", &id)["ref_voice"], "/fake/velvet.wav");
}

#[test]
fn prepare_surfaces_a_sidecar_rejection_and_needs_a_sidecar() {
    let mut rig = rig();
    let (mut s, _) = rig.start(&[], true);
    s.ready();
    let id = s.send(json!({"cmd": "persona.prepare", "persona_id": "velvet", "design_prompt": "BAD prompt"}));
    s.reply(&id);
    assert_eq!(s.event_named("error", &id)["code"], "bad_prompt");
    let (mut none, _) = rig.start(&[], false);
    let id = none.send(json!({"cmd": "persona.prepare", "persona_id": "velvet", "design_prompt": "calm"}));
    let reply = none.reply(&id);
    assert_eq!((reply["ok"].clone(), reply["code"].clone()), (json!(false), json!("sidecar_absent")));
}

#[test]
fn models_install_goes_to_the_sidecar_and_apple_stt_is_a_no_op_here() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[], true);
    s.ready();
    let id = s.send(json!({"cmd": "models.install", "names": ["apple-stt", "kokoro-82m"]}));
    assert_eq!(s.reply(&id)["ok"], true);
    let done = s.event_named("models.done", &id);
    assert_eq!(done["models"], json!({"kokoro-82m": "installed"}));
    let mut names: Vec<String> =
        s.of_id("models.progress", &id).iter().map(|e| e["name"].as_str().unwrap().to_string()).collect();
    names.sort();
    assert_eq!(names, ["apple-stt", "kokoro-82m"]);
    assert_eq!(log_entries(&log).iter().filter(|e| e["cmd"] == "install").count(), 1);
}

// MARK: process lifetime and one-shot modes

#[cfg(unix)]
#[test]
fn closing_stdin_stops_the_helper_and_the_sidecar_it_owns() {
    let mut rig = rig();
    let (mut s, log) = rig.start(&[], true);
    s.ready();
    let pid = log_entries(&log).iter().find_map(|e| e["started"].as_u64()).unwrap();
    s.close_stdin();
    assert_eq!(s.wait_exit(Duration::from_secs(5)), Some(0));
    std::thread::sleep(Duration::from_millis(300));
    let alive = std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stderr(std::process::Stdio::null())
        .status()
        .unwrap()
        .success();
    assert!(!alive, "the sidecar outlived the helper");
}

#[test]
fn record_writes_the_fixture_in_fake_mode_and_transcribe_answers() {
    let rig = rig();
    let out = rig.dir.path().join("recorded.wav");
    let run = |args: &[&str], env: &[(&str, &str)]| {
        std::process::Command::new(BIN)
            .args(args)
            .env_clear()
            .env("OMNIS_VOICE_FAKE", "1")
            .envs(env.iter().copied())
            .output()
            .unwrap()
    };
    let wav = rig.wav.to_string_lossy().into_owned();
    let done = run(&["--record", &out.to_string_lossy(), "2"], &[("OMNIS_VOICE_FAKE_INPUT", &wav)]);
    let parsed: Value = serde_json::from_slice(&done.stdout).unwrap();
    assert_eq!((parsed["ok"].clone(), parsed["seconds"].clone()), (json!(true), json!(2.0)));
    assert_eq!(std::fs::read(&out).unwrap(), std::fs::read(&rig.wav).unwrap());
    let text = run(&["--transcribe", &wav], &[("OMNIS_VOICE_FAKE_TRANSCRIPT", "hello")]);
    assert_eq!(serde_json::from_slice::<Value>(&text.stdout).unwrap(), json!({"ok": true, "text": "hello", "ms": 1}));
    assert_eq!(run(&["--record", "/tmp/x.wav", "0"], &[]).status.code(), Some(64));
    assert_eq!(run(&[], &[]).status.code(), Some(64));
}
