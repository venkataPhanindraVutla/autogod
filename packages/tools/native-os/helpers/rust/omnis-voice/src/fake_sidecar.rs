//! `omnis-voice-helper --fake-sidecar`: a stand-in for `omnis-speech` that speaks appendix B, for tests
//! (the same behaviour as the macOS helper's Node `fake-speech-sidecar.mjs`, so one suite shape fits both).
//! Only runs with `OMNIS_VOICE_FAKE=1`. Behaviour comes from the environment the helper passes through:
//!   FAKE_SIDECAR_LOG            file that receives one JSON line per received command (and a start line)
//!   FAKE_SIDECAR_DELAY_MS       delay before the first status reply
//!   FAKE_SIDECAR_FIRST_PCM_MS   delay before the first pcm of a segment
//!   FAKE_SIDECAR_ENGINES_OFF    comma list of engines `status` reports as unavailable
//!   FAKE_SIDECAR_TONE           1: the pcm is a tone instead of silence
//!   FAKE_SIDECAR_MODE           ok | missing (designed synth reports model_missing) | crash (exit on synth)

use crate::pcm::{base64_decode, base64_encode};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use std::time::Duration;

fn env_ms(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

pub fn run() -> i32 {
    // `OMNIS_VOICE_FAKE_SIDECAR=self` is how a test (including the Linux live suite, which uses real
    // devices) asks the helper to run this double.
    let allowed = std::env::var("OMNIS_VOICE_FAKE").as_deref() == Ok("1")
        || std::env::var("OMNIS_VOICE_FAKE_SIDECAR").as_deref() == Ok("self");
    if !allowed {
        eprintln!("--fake-sidecar only runs in tests");
        return 64;
    }
    let log_path = std::env::var("FAKE_SIDECAR_LOG").ok();
    let log = move |entry: Value| {
        if let Some(path) = &log_path {
            if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(file, "{entry}");
            }
        }
    };
    let out = Arc::new(Mutex::new(std::io::stdout()));
    let send = {
        let out = out.clone();
        move |message: Value| {
            if let Ok(mut out) = out.lock() {
                let _ = writeln!(out, "{message}");
                let _ = out.flush();
            }
        }
    };
    let delay = env_ms("FAKE_SIDECAR_DELAY_MS", 0);
    let first_pcm = env_ms("FAKE_SIDECAR_FIRST_PCM_MS", 5);
    let mode = std::env::var("FAKE_SIDECAR_MODE").unwrap_or_else(|_| "ok".into());
    let cancelled: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    // FAKE_SIDECAR_ENGINES_OFF=designed,instruct reports those engines unavailable in `status`.
    let engines: Value = std::env::var("FAKE_SIDECAR_ENGINES_OFF")
        .map(|list| {
            list.split(',')
                .filter(|n| !n.is_empty())
                .map(|n| (n.to_string(), json!(false)))
                .collect::<serde_json::Map<_, _>>()
                .into()
        })
        .unwrap_or_else(|_| json!({}));
    let started = std::time::Instant::now();
    log(json!({"started": std::process::id()}));
    // 100 ms at 24 kHz: silence, or (FAKE_SIDECAR_TONE=1) a 440 Hz tone the live suite can hear on the sink.
    let tone = std::env::var("FAKE_SIDECAR_TONE").as_deref() == Ok("1");
    let samples: Vec<f32> = (0..2400)
        .map(|i| if tone { 0.3 * (i as f32 * 440.0 * std::f32::consts::TAU / 24000.0).sin() } else { 0.0 })
        .collect();
    let chunk = base64_encode(&crate::pcm::to_i16le(&samples));

    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(cmd) = serde_json::from_str::<Value>(&line) else { continue };
        let name = cmd["cmd"].as_str().unwrap_or("").to_string();
        let mut entry = json!({"cmd": name});
        for key in ["segment_id", "strategy", "text", "ref_voice"] {
            if !cmd[key].is_null() {
                entry[key] = cmd[key].clone();
            }
        }
        log(entry);
        match name.as_str() {
            "status" => {
                let wait = if started.elapsed() >= Duration::from_millis(delay) { 0 } else { delay };
                let (send, id, engines) = (send.clone(), cmd["id"].clone(), engines.clone());
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(wait));
                    send(
                        json!({"event": "status", "id": id, "ready": true, "engines": engines, "models": {"kokoro-82m": "installed"}}),
                    );
                });
            }
            "synth" => {
                if mode == "crash" {
                    return 3;
                }
                let segment_id = cmd["segment_id"].as_str().unwrap_or("").to_string();
                if mode == "missing" && cmd["strategy"] == "designed" {
                    send(
                        json!({"event": "error", "segment_id": segment_id, "code": "model_missing", "message": "designed is not installed"}),
                    );
                    continue;
                }
                let (send, cancelled, chunk) = (send.clone(), cancelled.clone(), chunk.clone());
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(first_pcm));
                    for sent in 1..=3 {
                        if cancelled.lock().map(|c| c.contains(&segment_id)).unwrap_or(false) {
                            return send(json!({"event": "cancelled", "segment_id": segment_id}));
                        }
                        send(
                            json!({"event": "pcm", "segment_id": segment_id, "rate": 24000, "data": chunk, "final": sent == 3}),
                        );
                        if sent < 3 {
                            std::thread::sleep(Duration::from_millis(20));
                        }
                    }
                });
            }
            "cancel" => {
                if let (Some(id), Ok(mut set)) = (cmd["segment_id"].as_str(), cancelled.lock()) {
                    set.insert(id.to_string());
                }
            }
            "transcribe" => {
                let bytes = base64_decode(cmd["pcm"].as_str().unwrap_or("")).map(|b| b.len()).unwrap_or(0);
                send(
                    json!({"event": "transcript", "id": cmd["id"], "text": format!("parakeet heard {bytes}"), "ms": 12}),
                );
            }
            "design" => {
                if cmd["prompt"].as_str().unwrap_or("").contains("BAD") {
                    send(json!({"event": "error", "id": cmd["id"], "code": "bad_prompt", "message": "rejected"}));
                } else {
                    let persona = cmd["persona_id"].as_str().unwrap_or("");
                    send(
                        json!({"event": "designed", "id": cmd["id"], "persona_id": persona, "path": format!("/fake/{persona}.wav"), "cached": false}),
                    );
                }
            }
            "install" => {
                for name in cmd["names"].as_array().into_iter().flatten() {
                    send(json!({"event": "install.progress", "id": cmd["id"], "name": name, "fraction": 1}));
                }
                send(json!({"event": "install.done", "id": cmd["id"], "models": {"kokoro-82m": "installed"}}));
            }
            _ => {}
        }
    }
    0
}
