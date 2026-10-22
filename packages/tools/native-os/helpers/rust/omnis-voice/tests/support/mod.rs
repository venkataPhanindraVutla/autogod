//! A session with the real `omnis-voice-helper --voice` binary over stdio, for the protocol tests (fake
//! devices on every OS) and the Linux live suite.

#![allow(dead_code)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const BIN: &str = env!("CARGO_BIN_EXE_omnis-voice-helper");

#[derive(Default)]
struct Log {
    events: Vec<Value>,
    stamps: Vec<Instant>,
}

pub struct Session {
    child: Child,
    stdin: Option<ChildStdin>,
    log: Arc<(Mutex<Log>, Condvar)>,
    seq: u32,
}

pub fn tone_wav(seconds: f64) -> Vec<u8> {
    let count = (16000.0 * seconds) as usize;
    let samples: Vec<f32> = (0..count).map(|i| (i as f32 / 8.0).sin() * 0.49).collect();
    omnis_voice::pcm::wav_bytes(&samples, 16000)
}

pub fn write_fixture(dir: &Path) -> PathBuf {
    let path = dir.join("input.wav");
    std::fs::write(&path, tone_wav(1.0)).unwrap();
    path
}

pub fn persona(strategy: &str, extra: Value) -> Value {
    let mut p = json!({"id": "velvet", "strategy": strategy, "speed": 1});
    if let (Some(base), Some(more)) = (p.as_object_mut(), extra.as_object()) {
        for (k, v) in more {
            base.insert(k.clone(), v.clone());
        }
    }
    p
}

impl Session {
    pub fn start(env: &[(&str, &str)]) -> Session {
        Session::start_with(&["--voice"], env, false)
    }

    /// `real` leaves out the fake flag (the Linux live suite).
    pub fn start_with(args: &[&str], env: &[(&str, &str)], real: bool) -> Session {
        let mut command = Command::new(BIN);
        command.args(args).env_clear().stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        command.env("PATH", std::env::var("PATH").unwrap_or_default());
        if !real {
            command.env("OMNIS_VOICE_FAKE", "1");
        }
        for (k, v) in env {
            command.env(k, v);
        }
        let mut child = command.spawn().expect("the helper binary starts");
        let stdout = child.stdout.take().unwrap();
        let stdin = child.stdin.take();
        let log: Arc<(Mutex<Log>, Condvar)> = Arc::default();
        let sink = log.clone();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let value: Value = serde_json::from_str(&line).expect("every output line is JSON");
                let mut guard = sink.0.lock().unwrap();
                guard.events.push(value);
                guard.stamps.push(Instant::now());
                sink.1.notify_all();
            }
        });
        Session { child, stdin, log, seq: 0 }
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn send(&mut self, command: Value) -> String {
        self.seq += 1;
        let id = format!("c{}", self.seq);
        let mut object = command.as_object().cloned().unwrap();
        object.insert("id".into(), json!(id));
        self.raw(&Value::Object(object).to_string());
        id
    }

    pub fn raw(&mut self, line: &str) {
        let stdin = self.stdin.as_mut().expect("stdin is open");
        stdin.write_all(line.as_bytes()).unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();
    }

    pub fn close_stdin(&mut self) {
        self.stdin = None;
    }

    pub fn wait_exit(&mut self, timeout: Duration) -> Option<i32> {
        let end = Instant::now() + timeout;
        while Instant::now() < end {
            if let Ok(Some(status)) = self.child.try_wait() {
                return status.code();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        None
    }

    pub fn events(&self) -> Vec<Value> {
        self.log.0.lock().unwrap().events.clone()
    }

    pub fn wait_for(&self, what: &str, timeout_ms: u64, predicate: impl Fn(&Value) -> bool) -> Value {
        let end = Instant::now() + Duration::from_millis(timeout_ms);
        let mut guard = self.log.0.lock().unwrap();
        loop {
            if let Some(found) = guard.events.iter().find(|e| predicate(e)) {
                return found.clone();
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let names: Vec<String> = guard
                    .events
                    .iter()
                    .map(|e| e["event"].as_str().map(str::to_string).unwrap_or_else(|| e.to_string()))
                    .collect();
                panic!("timed out waiting for {what}; events so far: {names:?}");
            }
            guard = self.log.1.wait_timeout(guard, left).unwrap().0;
        }
    }

    pub fn reply(&self, id: &str) -> Value {
        let id = id.to_string();
        self.wait_for("a reply", 8000, move |e| e["id"] == id && (e.get("ok").is_some() || e["event"] == "error"))
    }

    pub fn event_named(&self, name: &str, id: &str) -> Value {
        let (name, id) = (name.to_string(), id.to_string());
        self.wait_for(&format!("event {name}"), 8000, move |e| e["event"] == name && e["id"] == id)
    }

    pub fn of(&self, name: &str) -> Vec<Value> {
        self.events().into_iter().filter(|e| e["event"] == name).collect()
    }

    pub fn of_id(&self, name: &str, id: &str) -> Vec<Value> {
        self.of(name).into_iter().filter(|e| e["id"] == id).collect()
    }

    /// When the first event matching `predicate` arrived, relative to `since`.
    pub fn arrival_after(&self, since: Instant, predicate: impl Fn(&Value) -> bool) -> Option<Duration> {
        let guard = self.log.0.lock().unwrap();
        let index = guard.events.iter().position(predicate)?;
        Some(guard.stamps[index].saturating_duration_since(since))
    }

    /// Polls `status` until the sidecar is ready.
    pub fn ready(&mut self) {
        for _ in 0..60 {
            let id = self.send(json!({"cmd": "status"}));
            if self.reply(&id)["sidecar"] == "ready" {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("the sidecar never became ready");
    }

    pub fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.kill();
    }
}

pub fn log_entries(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .map(|text| text.lines().filter(|l| !l.is_empty()).map(|l| serde_json::from_str(l).unwrap()).collect())
        .unwrap_or_default()
}

pub fn speak_cmd(segments: Value, persona: Value, native_voice: &str, volume: f64) -> Value {
    json!({"cmd": "speak", "segments": segments, "persona": persona, "native_voice": native_voice, "volume": volume})
}
