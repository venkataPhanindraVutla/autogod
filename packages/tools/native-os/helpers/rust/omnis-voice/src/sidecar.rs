//! The helper's side of appendix B. The helper spawns and owns the sidecar; the sidecar never touches a
//! device. One restart after a crash, then `failed`. All state is touched on the core thread only; reader
//! threads post messages tagged with the process generation so a stale process cannot confuse a new one.

use crate::core::Msg;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::Sender;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SidecarState {
    Absent,
    Starting,
    Ready,
    Failed,
}

impl SidecarState {
    pub fn name(self) -> &'static str {
        match self {
            SidecarState::Absent => "absent",
            SidecarState::Starting => "starting",
            SidecarState::Ready => "ready",
            SidecarState::Failed => "failed",
        }
    }
}

#[derive(Clone, Debug)]
pub struct Launch {
    pub executable: String,
    pub arguments: Vec<String>,
}

/// What an exited sidecar means for the caller.
#[derive(Debug, PartialEq, Eq)]
pub enum Exit {
    Ignored,
    /// Restarted once; in-flight work learns about the crash.
    Restarted,
    /// Failed for good.
    Failed,
}

pub struct SidecarClient {
    launch: Option<Launch>,
    tx: Sender<Msg>,
    pub state: SidecarState,
    pub models: BTreeMap<String, String>,
    /// Engine availability as the sidecar's last `status` reported it. Absent keys count as available.
    pub engines: HashMap<String, bool>,
    child: Option<Child>,
    input: Option<ChildStdin>,
    generation: u64,
    restarts: u32,
    sequence: u64,
    closing: bool,
}

#[cfg(windows)]
fn hide_window(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn hide_window(_: &mut Command) {}

fn find_uv() -> String {
    if let Some(explicit) = std::env::var_os("OMNIS_UV").filter(|v| !v.is_empty()) {
        return explicit.to_string_lossy().into_owned();
    }
    let exe = if cfg!(windows) { "uv.exe" } else { "uv" };
    for home in ["HOME", "USERPROFILE"] {
        if let Some(dir) = std::env::var_os(home) {
            let candidate = std::path::Path::new(&dir).join(".local").join("bin").join(exe);
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    exe.to_string()
}

impl SidecarClient {
    /// `fake` is `OMNIS_VOICE_FAKE=1`: `OMNIS_VOICE_FAKE_SIDECAR` is an executable run directly, or the word
    /// `self`, which runs this binary's own `--fake-sidecar` mode (works on every OS, no script needed).
    pub fn from_environment(fake: bool, tx: Sender<Msg>) -> SidecarClient {
        let test_double = std::env::var("OMNIS_VOICE_FAKE_SIDECAR").ok().filter(|s| s == "self");
        let launch = if fake || test_double.is_some() {
            match std::env::var("OMNIS_VOICE_FAKE_SIDECAR").ok().filter(|s| !s.is_empty()) {
                Some(script) if script == "self" => std::env::current_exe().ok().map(|exe| Launch {
                    executable: exe.to_string_lossy().into_owned(),
                    arguments: vec!["--fake-sidecar".into()],
                }),
                Some(script) => Some(Launch { executable: script, arguments: Vec::new() }),
                None => None,
            }
        } else {
            std::env::var("OMNIS_SPEECH_SIDECAR").ok().filter(|s| !s.is_empty()).map(|project| Launch {
                executable: find_uv(),
                arguments: vec!["run".into(), "--project".into(), project, "omnis-speech".into()],
            })
        };
        SidecarClient::new(launch, tx)
    }

    pub fn new(launch: Option<Launch>, tx: Sender<Msg>) -> SidecarClient {
        let state = if launch.is_some() { SidecarState::Starting } else { SidecarState::Absent };
        SidecarClient {
            launch,
            tx,
            state,
            models: BTreeMap::new(),
            engines: HashMap::new(),
            child: None,
            input: None,
            generation: 0,
            restarts: 0,
            sequence: 0,
            closing: false,
        }
    }

    pub fn next_id(&mut self, prefix: &str) -> String {
        self.sequence += 1;
        format!("{prefix}{}", self.sequence)
    }

    pub fn start(&mut self) {
        let Some(launch) = self.launch.clone() else { return };
        if self.child.is_some() {
            return;
        }
        let mut command = Command::new(&launch.executable);
        command.args(&launch.arguments).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        hide_window(&mut command);
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(_) => {
                self.state = SidecarState::Failed;
                return;
            }
        };
        self.generation += 1;
        let generation = self.generation;
        if let Some(stdout) = child.stdout.take() {
            let tx = self.tx.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    if let Ok(event @ Value::Object(_)) = serde_json::from_str::<Value>(&line) {
                        if tx.send(Msg::Sidecar { generation, event }).is_err() {
                            return;
                        }
                    }
                }
                let _ = tx.send(Msg::SidecarExit { generation });
            });
        }
        self.input = child.stdin.take();
        self.child = Some(child);
        self.state = SidecarState::Starting;
        let id = self.next_id("st");
        self.send(&json!({"cmd": "status", "id": id}));
    }

    /// Called for every line from the live process. Updates readiness from `status` replies.
    pub fn observe(&mut self, generation: u64, event: &Value) -> bool {
        if generation != self.generation {
            return false;
        }
        if event.get("event").and_then(Value::as_str) == Some("status") {
            self.state = if event.get("ready").and_then(Value::as_bool).unwrap_or(false) {
                SidecarState::Ready
            } else {
                SidecarState::Starting
            };
            if let Some(models) = event.get("models").and_then(Value::as_object) {
                self.models =
                    models.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect();
            }
            if let Some(engines) = event.get("engines").and_then(Value::as_object) {
                self.engines = engines.iter().filter_map(|(k, v)| v.as_bool().map(|b| (k.clone(), b))).collect();
            }
        }
        true
    }

    /// False only when the sidecar said this engine is not usable now.
    pub fn engine_usable(&self, engine: &str) -> bool {
        self.engines.get(engine).copied().unwrap_or(true)
    }

    pub fn exited(&mut self, generation: u64) -> Exit {
        if generation != self.generation || self.closing {
            return Exit::Ignored;
        }
        if let Some(mut child) = self.child.take() {
            let _ = child.wait();
        }
        self.input = None;
        if self.restarts < 1 {
            self.restarts += 1;
            self.state = SidecarState::Starting;
            self.start();
            Exit::Restarted
        } else {
            self.state = SidecarState::Failed;
            Exit::Failed
        }
    }

    pub fn send(&mut self, command: &Value) {
        let Some(input) = self.input.as_mut() else { return };
        let mut line = command.to_string();
        line.push('\n');
        if input.write_all(line.as_bytes()).and_then(|_| input.flush()).is_err() {
            self.input = None;
        }
    }

    pub fn shutdown(&mut self) {
        self.closing = true;
        self.input = None;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
