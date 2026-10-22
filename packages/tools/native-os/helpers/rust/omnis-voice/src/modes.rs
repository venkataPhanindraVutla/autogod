//! The entry points: `--voice` (long-lived), `--record` and `--transcribe` (one shot, for the bench).

use crate::core::{Core, Devices, Msg};
use crate::input::{read_fixture, AudioInput, FileInput, MicInput};
use crate::native::{system_synth, FakeSynth, NativeSynth, UnavailableSynth};
use crate::pcm::{base64_encode, parse_wav, to_i16le, wav_bytes, STT_RATE};
use crate::playq::{start_fake_driver, AudioSink, PlayQueue, QueueSink, SINK_RATE};
use crate::proto::{Output, MAX_GLOSSARY_CHARS};
use crate::sidecar::{SidecarClient, SidecarState};
use serde_json::{json, Value};
use std::io::BufRead;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn fake_mode() -> bool {
    std::env::var("OMNIS_VOICE_FAKE").as_deref() == Ok("1")
}

fn env_u64(name: &str) -> Option<u64> {
    std::env::var(name).ok().and_then(|v| v.parse().ok())
}

pub fn run_voice() -> i32 {
    let fake = fake_mode();
    let (tx, rx) = mpsc::channel::<Msg>();
    let out = Arc::new(Output::stdout());
    let played_tx = Mutex::new(tx.clone());
    let queue = PlayQueue::new(
        SINK_RATE,
        Arc::new(move |token| {
            if let Ok(tx) = played_tx.lock() {
                let _ = tx.send(Msg::Played(token));
            }
        }),
    );
    let sink: Arc<dyn AudioSink> = Arc::new(QueueSink { queue: queue.clone() });
    let devices = if fake {
        start_fake_driver(queue.clone(), out.clone());
        Devices {
            sink,
            queue,
            // OMNIS_VOICE_FAKE_NATIVE=unavailable: a machine with no system voice.
            native: if std::env::var("OMNIS_VOICE_FAKE_NATIVE").as_deref() == Ok("unavailable") {
                Arc::new(UnavailableSynth) as Arc<dyn NativeSynth>
            } else {
                Arc::new(FakeSynth::new(env_u64("OMNIS_VOICE_FAKE_NATIVE_MS").unwrap_or(5)))
            },
            input: Box::new(FileInput::new(std::env::var("OMNIS_VOICE_FAKE_INPUT").unwrap_or_default())),
            open_audio: None,
        }
    } else {
        Devices {
            sink,
            queue,
            native: system_synth(),
            input: Box::new(MicInput::new()),
            open_audio: Some(Box::new(|queue| crate::device::open_output(queue.clone()))),
        }
    };
    let budget = if fake { env_u64("OMNIS_VOICE_TTFA_MS").unwrap_or(450) } else { 450 };
    let sidecar = SidecarClient::from_environment(fake, tx.clone());
    let reader_tx = tx.clone();
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut line = Vec::new();
        loop {
            line.clear();
            match input.read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let text = String::from_utf8_lossy(&line);
                    if reader_tx.send(Msg::Line(text.trim_end_matches(['\n', '\r']).to_string())).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = reader_tx.send(Msg::StdinClosed);
    });
    Core::new(rx, tx, out, devices, sidecar, budget).run();
    0
}

fn print(value: Value) {
    println!("{value}");
}

fn fail(code: &str) -> i32 {
    print(json!({"ok": false, "code": code}));
    1
}

/// `--record <path> <seconds>`: a 16 kHz mono 16-bit WAV from the microphone.
pub fn record(path: &str, seconds: f64) -> i32 {
    if fake_mode() {
        let Ok(source) = std::env::var("OMNIS_VOICE_FAKE_INPUT") else { return fail("no_input_device") };
        if source.is_empty() {
            return fail("no_input_device");
        }
        let _ = std::fs::remove_file(path);
        if std::fs::copy(&source, path).is_err() {
            return fail("write_failed");
        }
        print(json!({"ok": true, "path": path, "seconds": seconds}));
        return 0;
    }
    let collected = Arc::new(Mutex::new(Vec::<f32>::new()));
    let sink = collected.clone();
    let mut input = MicInput::new();
    let started = input.start(Box::new(move |samples, _| {
        if let Ok(mut all) = sink.lock() {
            all.extend_from_slice(samples);
        }
    }));
    if started.is_err() {
        return fail("no_input_device");
    }
    std::thread::sleep(Duration::from_secs_f64(seconds));
    input.stop();
    let samples = collected.lock().map(|s| s.clone()).unwrap_or_default();
    if std::fs::write(path, wav_bytes(&samples, STT_RATE as u32)).is_err() {
        return fail("write_failed");
    }
    print(json!({"ok": true, "path": path, "seconds": seconds}));
    0
}

/// `--transcribe <wav> [glossary.txt]`: Parakeet through the sidecar on a file, for the bench.
pub fn transcribe(path: &str, glossary_path: Option<&str>) -> i32 {
    if fake_mode() {
        let text = std::env::var("OMNIS_VOICE_FAKE_TRANSCRIPT").unwrap_or_else(|_| "fake transcript".into());
        print(json!({"ok": true, "text": text, "ms": 1}));
        return 0;
    }
    let glossary: Vec<String> = glossary_path
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|text| {
            text.lines()
                .map(str::to_string)
                .filter(|l| !l.is_empty() && l.chars().count() <= MAX_GLOSSARY_CHARS)
                .collect()
        })
        .unwrap_or_default();
    let Ok(block) = std::fs::read(path)
        .map_err(|_| ())
        .and_then(|b| parse_wav(&b).map_err(|_| ()))
        .map(|w| w.mono().resampled(STT_RATE))
    else {
        return fail("stt_unavailable");
    };
    let (tx, rx) = mpsc::channel::<Msg>();
    let mut sidecar = SidecarClient::from_environment(false, tx);
    if sidecar.state == SidecarState::Absent {
        return fail("stt_unavailable");
    }
    sidecar.start();
    let started = Instant::now();
    let deadline = Instant::now() + Duration::from_secs(120);
    let mut sent = false;
    let code = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        match rx.recv_timeout(left) {
            Ok(Msg::Sidecar { generation, event }) => {
                if !sidecar.observe(generation, &event) {
                    continue;
                }
                match event["event"].as_str() {
                    Some("status") if sidecar.state == SidecarState::Ready && !sent => {
                        sent = true;
                        sidecar.send(&json!({
                            "cmd": "transcribe", "id": "bench", "rate": STT_RATE as u32, "glossary": glossary,
                            "pcm": base64_encode(&to_i16le(&block.samples)),
                        }));
                    }
                    Some("transcript") => {
                        let text = event["text"].as_str().unwrap_or("");
                        print(json!({"ok": true, "text": text, "ms": started.elapsed().as_millis() as u64}));
                        break 0;
                    }
                    Some("error") if event["id"] == "bench" => break 1,
                    _ => {}
                }
            }
            Ok(Msg::SidecarExit { .. }) => break 1,
            Ok(_) => {}
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break 1,
        }
    };
    sidecar.shutdown();
    if code != 0 {
        print(json!({"ok": false, "code": "stt_unavailable"}));
    }
    code
}

/// Used by the tests of this module's helpers.
pub fn read_fixture_seconds(path: &str) -> Option<f64> {
    read_fixture(path).ok().map(|b| b.seconds())
}
