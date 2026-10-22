//! Every CLI call a helper makes goes through `CommandRunner`: argv only (never a shell), a
//! timeout, a scrubbed environment, secrets on stdin. Tests swap in `FakeRunner`.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::env::Environment;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
    /// Bytes written to the child's stdin, then closed. The only place a secret may go.
    pub stdin: Option<Vec<u8>>,
    pub timeout: Duration,
}

impl CommandSpec {
    pub fn new(program: &str, args: &[&str]) -> Self {
        CommandSpec {
            program: program.to_string(),
            args: args.iter().map(|arg| (*arg).to_string()).collect(),
            stdin: None,
            timeout: DEFAULT_TIMEOUT,
        }
    }

    pub fn from_strings(program: &str, args: Vec<String>) -> Self {
        CommandSpec { program: program.to_string(), args, stdin: None, timeout: DEFAULT_TIMEOUT }
    }

    pub fn with_stdin(mut self, bytes: Vec<u8>) -> Self {
        self.stdin = Some(bytes);
        self
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// `program arg arg`, for logs in tests and for `FakeRunner` matching. Never includes stdin.
    pub fn argv_text(&self) -> String {
        let mut text = self.program.clone();
        for arg in &self.args {
            text.push(' ');
            text.push_str(arg);
        }
        text
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct CommandOutput {
    /// Exit status; -1 when the process was ended by a signal.
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

impl CommandOutput {
    pub fn success(&self) -> bool {
        self.status == 0
    }

    pub fn ok(stdout: &str) -> Self {
        CommandOutput { status: 0, stdout: stdout.to_string(), stderr: String::new() }
    }

    pub fn failed(status: i32, stderr: &str) -> Self {
        CommandOutput { status, stdout: String::new(), stderr: stderr.to_string() }
    }
}

#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum CommandError {
    #[error("the program is not installed")]
    NotFound,
    #[error("the program did not finish before the deadline")]
    Timeout,
    #[error("the program could not be run")]
    Io(String),
}

pub trait CommandRunner: Send + Sync {
    fn run(&self, spec: &CommandSpec) -> Result<CommandOutput, CommandError>;
}

/// Runs the program with an empty environment plus a fixed PATH, `LC_ALL=C` (so output parsers
/// see English) and a short allow-list of session variables copied from the helper's own environment.
pub struct SystemRunner {
    env: Vec<(String, String)>,
}

pub const PASSTHROUGH_VARIABLES: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "XDG_CURRENT_DESKTOP",
    "XDG_DATA_DIRS",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "PULSE_SERVER",
    "PULSE_RUNTIME_PATH",
];

impl SystemRunner {
    pub fn new(host: &dyn Environment) -> Self {
        let mut env = vec![
            ("PATH".to_string(), "/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin".to_string()),
            ("LC_ALL".to_string(), "C".to_string()),
        ];
        for name in PASSTHROUGH_VARIABLES {
            if let Some(value) = host.var(name) {
                env.push(((*name).to_string(), value));
            }
        }
        SystemRunner { env }
    }
}

/// Chunks as they arrive, then `None` at end of stream. A background reader is used so a program
/// that daemonizes (`xclip`, `wl-copy`) and keeps the pipe open cannot hang the caller.
fn drain<R: Read + Send + 'static>(mut reader: R) -> mpsc::Receiver<Option<Vec<u8>>> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if sender.send(Some(chunk[..count].to_vec())).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = sender.send(None);
    });
    receiver
}

/// Collects up to `MAX_OUTPUT_BYTES`, waiting until end of stream or `grace` after the last chunk.
fn collect(receiver: Option<mpsc::Receiver<Option<Vec<u8>>>>, grace: Duration) -> String {
    let Some(receiver) = receiver else { return String::new() };
    let mut kept: Vec<u8> = Vec::new();
    while let Ok(Some(chunk)) = receiver.recv_timeout(grace) {
        if kept.len() < MAX_OUTPUT_BYTES {
            let room = MAX_OUTPUT_BYTES - kept.len();
            kept.extend_from_slice(&chunk[..chunk.len().min(room)]);
        }
    }
    String::from_utf8_lossy(&kept).into_owned()
}

impl CommandRunner for SystemRunner {
    fn run(&self, spec: &CommandSpec) -> Result<CommandOutput, CommandError> {
        let mut command = Command::new(&spec.program);
        command
            .args(&spec.args)
            .env_clear()
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(if spec.stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => CommandError::NotFound,
            _ => CommandError::Io(error.kind().to_string()),
        })?;
        if let (Some(bytes), Some(mut stdin)) = (spec.stdin.clone(), child.stdin.take()) {
            thread::spawn(move || {
                let _ = stdin.write_all(&bytes);
            });
        }
        let stdout = child.stdout.take().map(drain);
        let stderr = child.stderr.take().map(drain);
        let deadline = Instant::now() + spec.timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) => {}
                Err(error) => return Err(CommandError::Io(error.kind().to_string())),
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                // The reader threads are detached: a grandchild may still hold the pipes open.
                return Err(CommandError::Timeout);
            }
            thread::sleep(Duration::from_millis(5));
        };
        let grace = Duration::from_millis(300);
        Ok(CommandOutput {
            status: status.code().unwrap_or(-1),
            stdout: collect(stdout, grace),
            stderr: collect(stderr, grace),
        })
    }
}

type Reply = Result<CommandOutput, CommandError>;

struct Entry {
    key: String,
    prefix: bool,
    replies: VecDeque<Reply>,
}

/// A scripted runner. `on("wpctl get-volume @DEFAULT_AUDIO_SINK@", reply)` answers that exact argv;
/// repeated `on` calls queue replies in order and the last one repeats. `on_prefix` matches any argv
/// that starts with the key. An unscripted call is `NotFound`, which is what a missing tool does.
#[derive(Default)]
pub struct FakeRunner {
    entries: Mutex<Vec<Entry>>,
    calls: Mutex<Vec<CommandSpec>>,
}

impl FakeRunner {
    pub fn new() -> Self {
        Self::default()
    }

    fn add(&self, key: &str, prefix: bool, reply: Reply) -> &Self {
        let mut entries = self.entries.lock().unwrap();
        if let Some(entry) = entries.iter_mut().find(|entry| entry.key == key && entry.prefix == prefix) {
            entry.replies.push_back(reply);
        } else {
            entries.push(Entry { key: key.to_string(), prefix, replies: VecDeque::from([reply]) });
        }
        self
    }

    pub fn on(&self, key: &str, reply: Reply) -> &Self {
        self.add(key, false, reply)
    }

    pub fn on_prefix(&self, key: &str, reply: Reply) -> &Self {
        self.add(key, true, reply)
    }

    pub fn on_ok(&self, key: &str, stdout: &str) -> &Self {
        self.add(key, false, Ok(CommandOutput::ok(stdout)))
    }

    pub fn calls(&self) -> Vec<CommandSpec> {
        self.calls.lock().unwrap().clone()
    }

    pub fn argv_calls(&self) -> Vec<String> {
        self.calls().iter().map(CommandSpec::argv_text).collect()
    }

    /// True when `needle` appears in any recorded program or argument.
    pub fn argv_contains(&self, needle: &str) -> bool {
        self.calls()
            .iter()
            .any(|spec| spec.program.contains(needle) || spec.args.iter().any(|arg| arg.contains(needle)))
    }

    pub fn stdin_of(&self, program: &str) -> Vec<Vec<u8>> {
        self.calls().iter().filter(|spec| spec.program == program).filter_map(|spec| spec.stdin.clone()).collect()
    }
}

impl CommandRunner for FakeRunner {
    fn run(&self, spec: &CommandSpec) -> Result<CommandOutput, CommandError> {
        self.calls.lock().unwrap().push(spec.clone());
        let text = spec.argv_text();
        let mut entries = self.entries.lock().unwrap();
        let index = entries.iter().position(|entry| !entry.prefix && entry.key == text).or_else(|| {
            entries
                .iter()
                .enumerate()
                .filter(|(_, entry)| entry.prefix && text.starts_with(&entry.key))
                .max_by_key(|(_, entry)| entry.key.len())
                .map(|(index, _)| index)
        });
        let Some(index) = index else { return Err(CommandError::NotFound) };
        let entry = &mut entries[index];
        if entry.replies.len() > 1 {
            entry.replies.pop_front().unwrap()
        } else {
            entry.replies.front().cloned().unwrap()
        }
    }
}
