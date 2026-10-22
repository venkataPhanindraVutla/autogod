//! The voice helper bridge (ADR-0009, appendix A). The shell supervises `$OMNIS_VOICE_HELPER --voice`
//! as a process-group leader (restart with backoff, stopped by the kill switch and by quit), forwards
//! helper lines to the webview as `voice-io`, and accepts only appendix A commands from the webview,
//! after field validation. Audio never crosses this file, and no line is logged.
#[cfg(unix)]
use crate::supervisor::signal_group;
use crate::supervisor::{
    sleep_unless, spawn_group_leader_piped, terminate_group, BackoffPolicy, CommandSpec,
};
use crate::winproc::GroupKill;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::ChildStdin;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub const VOICE_IO_EVENT: &str = "voice-io";
pub const NOT_INSTALLED: &str = "voice engine not installed";

pub const MAX_SEGMENTS: usize = 20;
pub const MAX_SEGMENT_CHARS: usize = 2000;
pub const MAX_GLOSSARY: usize = 200;
pub const MAX_GLOSSARY_ENTRY_CHARS: usize = 60;

/// `OMNIS_VOICE_HELPER` unset or empty means there is no voice engine. `OMNIS_SPEECH_SIDECAR` is
/// passed through to the helper, which owns the sidecar process.
pub fn voice_spec(helper: Option<&str>, sidecar: Option<&str>) -> Option<CommandSpec> {
    let program = helper.filter(|h| !h.is_empty())?;
    Some(CommandSpec {
        program: program.into(),
        args: vec!["--voice".into()],
        cwd: None,
        env: sidecar
            .filter(|s| !s.is_empty())
            .map(|s| vec![("OMNIS_SPEECH_SIDECAR".to_string(), s.to_string())])
            .unwrap_or_default(),
    })
}

/// Whether local voice can run: the helper binary exists and the sidecar project directory is set and
/// exists. Used only to pick the default voice mode on Windows and Linux (T-420); it starts nothing.
pub fn engine_installed(helper: Option<&str>, sidecar: Option<&str>) -> bool {
    let helper_ok = helper.filter(|h| !h.is_empty()).is_some_and(|h| std::path::Path::new(h).is_file());
    let sidecar_ok = sidecar.filter(|s| !s.is_empty()).is_some_and(|s| std::path::Path::new(s).is_dir());
    helper_ok && sidecar_ok
}

#[derive(Debug, PartialEq)]
pub enum SendError {
    NotInstalled,
    NotRunning,
    Invalid(String),
}

impl SendError {
    pub fn code(&self) -> &'static str {
        match self {
            SendError::NotInstalled => "E_VOICE_ENGINE_MISSING",
            SendError::NotRunning => "E_VOICE_ENGINE_DOWN",
            SendError::Invalid(_) => "E_INVALID_COMMAND",
        }
    }
    pub fn message(&self) -> String {
        match self {
            SendError::NotInstalled => NOT_INSTALLED.to_string(),
            SendError::NotRunning => "the voice engine is restarting; try again".to_string(),
            SendError::Invalid(reason) => reason.clone(),
        }
    }
}

struct Shared {
    stop: AtomicBool,
    pid: AtomicI32,
    stdin: Mutex<Option<ChildStdin>>,
    /// Windows: the helper's job, terminated by the kill switch.
    job: Mutex<Option<Arc<dyn GroupKill>>>,
}

pub struct VoiceHelper {
    shared: Arc<Shared>,
    handle: Mutex<Option<JoinHandle<()>>>,
    installed: bool,
}

impl VoiceHelper {
    /// `spec: None` is a shell without a voice engine: nothing starts and `send` says so.
    pub fn start(
        spec: Option<CommandSpec>,
        backoff: BackoffPolicy,
        poll: Duration,
        on_event: Arc<dyn Fn(Value) + Send + Sync>,
    ) -> Self {
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            pid: AtomicI32::new(0),
            stdin: Mutex::new(None),
            job: Mutex::new(None),
        });
        let installed = spec.is_some();
        let handle = spec.map(|spec| {
            let worker = shared.clone();
            thread::spawn(move || run(spec, backoff, poll, worker, on_event))
        });
        Self {
            shared,
            handle: Mutex::new(handle),
            installed,
        }
    }

    pub fn installed(&self) -> bool {
        self.installed
    }

    pub fn pid(&self) -> i32 {
        self.shared.pid.load(Ordering::SeqCst)
    }

    /// Validates, then writes one JSON line. The webview can only reach the helper through here.
    pub fn send(&self, cmd: &Value) -> Result<(), SendError> {
        if !self.installed {
            return Err(SendError::NotInstalled);
        }
        let checked = validate_command(cmd).map_err(SendError::Invalid)?;
        let mut guard = self.shared.stdin.lock().unwrap();
        let stdin = guard.as_mut().ok_or(SendError::NotRunning)?;
        let line = format!("{checked}\n");
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|_| SendError::NotRunning)
    }

    /// Kill switch: the helper's whole group dies now. It restarts under backoff, like the daemon.
    pub fn kill(&self) {
        #[cfg(unix)]
        {
            let pid = self.shared.pid.load(Ordering::SeqCst);
            signal_group(pid, libc::SIGKILL);
        }
        #[cfg(windows)]
        if let Some(job) = self.shared.job.lock().unwrap().as_ref() {
            job.kill();
        }
    }

    /// Quit: stops the loop and the helper group. Safe to call twice.
    pub fn stop(&self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.lock().unwrap().take() {
            let _ = handle.join();
        }
    }
}

impl Drop for VoiceHelper {
    fn drop(&mut self) {
        self.stop();
    }
}

fn run(
    spec: CommandSpec,
    backoff: BackoffPolicy,
    poll: Duration,
    shared: Arc<Shared>,
    on_event: Arc<dyn Fn(Value) + Send + Sync>,
) {
    let mut failures: u32 = 0;
    while !shared.stop.load(Ordering::SeqCst) {
        let started = Instant::now();
        match spawn_group_leader_piped(&spec) {
            Ok(mut child) => {
                shared.pid.store(child.id() as i32, Ordering::SeqCst);
                *shared.job.lock().unwrap() = child.group_kill();
                if let Some(stdin) = child.stdin.take() {
                    *shared.stdin.lock().unwrap() = Some(stdin);
                }
                if let Some(stdout) = child.stdout.take() {
                    let sink = on_event.clone();
                    // Detached: it ends at EOF when the group dies. Lines that are not JSON objects are dropped.
                    thread::spawn(move || {
                        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                            if let Ok(value @ Value::Object(_)) =
                                serde_json::from_str::<Value>(&line)
                            {
                                sink(value);
                            }
                        }
                    });
                }
                loop {
                    if shared.stop.load(Ordering::SeqCst) {
                        *shared.stdin.lock().unwrap() = None;
                        terminate_group(&mut child, Duration::from_secs(2));
                        shared.pid.store(0, Ordering::SeqCst);
                        *shared.job.lock().unwrap() = None;
                        return;
                    }
                    if !matches!(child.try_wait(), Ok(None)) {
                        break;
                    }
                    thread::sleep(poll);
                }
                *shared.stdin.lock().unwrap() = None;
                terminate_group(&mut child, Duration::from_millis(200));
                on_event(json!({ "event": "helper.exited" }));
            }
            Err(error) => eprintln!("omnis-shell: voice helper could not start: {error}"),
        }
        shared.pid.store(0, Ordering::SeqCst);
        *shared.job.lock().unwrap() = None;
        failures = if started.elapsed() >= backoff.stable_after {
            1
        } else {
            failures + 1
        };
        sleep_unless(&shared.stop, backoff.delay(failures));
    }
}

// ---- command validation -------------------------------------------------------------------------

const STT_ENGINES: &[&str] = &["apple", "parakeet"];
const STRATEGIES: &[&str] = &["designed", "instruct", "kokoro", "native"];
const REGISTERS: &[&str] = &["persona", "neutral"];

fn chars(value: &str) -> usize {
    value.chars().count()
}

fn has_control(value: &str) -> bool {
    value
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
}

fn only_fields(
    object: &serde_json::Map<String, Value>,
    allowed: &[&str],
    what: &str,
) -> Result<(), String> {
    for key in object.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("{what}: unknown field {key}"));
        }
    }
    Ok(())
}

fn string_field<'a>(
    object: &'a serde_json::Map<String, Value>,
    key: &str,
    min: usize,
    max: usize,
    required: bool,
) -> Result<Option<&'a str>, String> {
    match object.get(key) {
        None if required => Err(format!("{key} is required")),
        None => Ok(None),
        Some(Value::String(text)) => {
            let n = chars(text);
            if n < min || n > max {
                Err(format!("{key} must be {min}-{max} characters"))
            } else if has_control(text) && key != "text" {
                Err(format!("{key} has control characters"))
            } else {
                Ok(Some(text))
            }
        }
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn enum_field(
    object: &serde_json::Map<String, Value>,
    key: &str,
    allowed: &[&str],
    required: bool,
) -> Result<(), String> {
    match object.get(key) {
        None if required => Err(format!("{key} is required")),
        None => Ok(()),
        Some(Value::String(v)) if allowed.contains(&v.as_str()) => Ok(()),
        Some(_) => Err(format!("{key} is not an allowed value")),
    }
}

fn number_field(
    object: &serde_json::Map<String, Value>,
    key: &str,
    min: f64,
    max: f64,
    required: bool,
) -> Result<(), String> {
    match object.get(key) {
        None if required => Err(format!("{key} is required")),
        None => Ok(()),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(v) if v >= min && v <= max => Ok(()),
            _ => Err(format!("{key} is out of range")),
        },
        Some(_) => Err(format!("{key} must be a number")),
    }
}

/// A reference clip is a file the helper reads, so only an absolute `.wav` path without `..` goes through.
/// Absolute means absolute on this OS (a drive path on Windows), and `..` is a path component, not a substring.
fn valid_ref_voice(path: &str) -> bool {
    omnis_platform::is_native_absolute(path)
        && path.ends_with(".wav")
        && !omnis_platform::has_parent_component(path)
}

fn validate_persona(value: &Value) -> Result<(), String> {
    let Value::Object(persona) = value else {
        return Err("persona must be an object".into());
    };
    only_fields(
        persona,
        &[
            "id",
            "strategy",
            "ref_voice",
            "instruct",
            "kokoro_voice",
            "speed",
        ],
        "persona",
    )?;
    string_field(persona, "id", 1, 40, true)?;
    enum_field(persona, "strategy", STRATEGIES, true)?;
    if let Some(path) = string_field(persona, "ref_voice", 1, 1000, false)? {
        if !valid_ref_voice(path) {
            return Err("ref_voice must be an absolute .wav path".into());
        }
    }
    string_field(persona, "instruct", 0, 400, false)?;
    string_field(persona, "kokoro_voice", 0, 60, false)?;
    number_field(persona, "speed", 0.25, 1.5, true)
}

/// Accepts exactly the appendix A commands, with their caps. Returns the command to send.
pub fn validate_command(cmd: &Value) -> Result<Value, String> {
    let Value::Object(object) = cmd else {
        return Err("a command is a JSON object".into());
    };
    string_field(object, "id", 1, 100, true)?;
    let name = string_field(object, "cmd", 1, 40, true)?.unwrap_or_default();
    match name {
        "status" | "listen.stop" | "stop" | "voices.native" => {
            only_fields(object, &["id", "cmd"], name)?
        }
        "listen.start" => {
            only_fields(object, &["id", "cmd", "engine", "locale", "glossary"], name)?;
            enum_field(object, "engine", STT_ENGINES, true)?;
            string_field(object, "locale", 1, 35, false)?;
            match object.get("glossary") {
                None => {}
                Some(Value::Array(entries)) => {
                    if entries.len() > MAX_GLOSSARY {
                        return Err(format!("glossary has more than {MAX_GLOSSARY} entries"));
                    }
                    for entry in entries {
                        match entry {
                            Value::String(text) if chars(text) <= MAX_GLOSSARY_ENTRY_CHARS && !has_control(text) => {}
                            _ => return Err(format!("a glossary entry is not a string of at most {MAX_GLOSSARY_ENTRY_CHARS} characters")),
                        }
                    }
                }
                Some(_) => return Err("glossary must be an array".into()),
            }
        }
        "speak" => {
            only_fields(
                object,
                &["id", "cmd", "segments", "persona", "native_voice", "volume"],
                name,
            )?;
            let Some(Value::Array(segments)) = object.get("segments") else {
                return Err("segments must be an array".into());
            };
            if segments.is_empty() || segments.len() > MAX_SEGMENTS {
                return Err(format!("segments must hold 1-{MAX_SEGMENTS} items"));
            }
            for segment in segments {
                let Value::Object(segment) = segment else {
                    return Err("a segment must be an object".into());
                };
                only_fields(segment, &["text", "register"], "segment")?;
                string_field(segment, "text", 1, MAX_SEGMENT_CHARS, true)?;
                enum_field(segment, "register", REGISTERS, true)?;
            }
            validate_persona(object.get("persona").ok_or("persona is required")?)?;
            string_field(object, "native_voice", 0, 200, false)?;
            number_field(object, "volume", 0.0, 1.0, false)?;
        }
        "persona.prepare" => {
            only_fields(object, &["id", "cmd", "persona_id", "design_prompt"], name)?;
            string_field(object, "persona_id", 1, 40, true)?;
            string_field(object, "design_prompt", 1, 400, true)?;
        }
        "models.install" => {
            only_fields(object, &["id", "cmd", "names"], name)?;
            let Some(Value::Array(names)) = object.get("names") else {
                return Err("names must be an array".into());
            };
            if names.is_empty() || names.len() > 8 {
                return Err("names must hold 1-8 items".into());
            }
            for entry in names {
                match entry {
                    Value::String(n)
                        if (1..=100).contains(&chars(n))
                            && n.chars()
                                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) => {}
                    _ => return Err("a model name has characters that are not allowed".into()),
                }
            }
        }
        _ => return Err(format!("{name} is not a voice command")),
    }
    Ok(cmd.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::supervisor::alive;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    fn temp(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("omnis-voice-io-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A fake helper speaking the appendix A framing: it answers every line with `{"id":..,"event":"echo"}`.
    #[cfg(unix)]
    fn fake_helper(dir: &std::path::Path, body: &str) -> PathBuf {
        let path = dir.join("fake-voice-helper");
        fs::write(&path, format!("#!/bin/sh\nD=$(dirname \"$0\")\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    const ECHO: &str = "echo \"$@ $OMNIS_SPEECH_SIDECAR\" > \"$D/args\"\necho $$ > \"$D/pid\"\nwhile read line; do echo \"{\\\"event\\\":\\\"echo\\\",\\\"line\\\":$line}\"; done";

    fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if ok() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        panic!("timed out waiting for {what}");
    }

    fn fast_backoff() -> BackoffPolicy {
        BackoffPolicy {
            base: Duration::from_millis(50),
            max: Duration::from_millis(200),
            stable_after: Duration::from_secs(60),
        }
    }

    fn collector() -> (Arc<dyn Fn(Value) + Send + Sync>, Arc<Mutex<Vec<Value>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        (Arc::new(move |v| sink.lock().unwrap().push(v)), events)
    }

    fn speak(segments: Value) -> Value {
        json!({ "id": "1", "cmd": "speak", "segments": segments,
            "persona": { "id": "velvet", "strategy": "designed", "speed": 1.0 }, "native_voice": "", "volume": 1.0 })
    }

    // ---- validation ----

    #[test]
    fn accepts_every_appendix_a_command() {
        for cmd in [
            json!({ "id": "1", "cmd": "status" }),
            json!({ "id": "1", "cmd": "listen.start", "engine": "apple", "locale": "en-US", "glossary": ["Amy", "Omnis"] }),
            json!({ "id": "1", "cmd": "listen.stop" }),
            speak(
                json!([{ "text": "hello", "register": "persona" }, { "text": "Delete old.txt", "register": "neutral" }]),
            ),
            json!({ "id": "1", "cmd": "stop" }),
            json!({ "id": "1", "cmd": "voices.native" }),
            json!({ "id": "1", "cmd": "persona.prepare", "persona_id": "velvet", "design_prompt": "a synthetic voice" }),
            json!({ "id": "1", "cmd": "models.install", "names": ["qwen3-tts-0.6b-base", "kokoro-82m"] }),
        ] {
            assert_eq!(validate_command(&cmd).as_ref(), Ok(&cmd), "{cmd}");
        }
    }

    #[test]
    fn rejects_anything_that_is_not_an_appendix_a_command() {
        for cmd in [
            json!("status"),
            json!({ "cmd": "status" }),
            json!({ "id": "", "cmd": "status" }),
            json!({ "id": "1", "cmd": "shell.exec" }),
            json!({ "id": "1", "cmd": "status", "extra": 1 }),
            json!({ "id": "1", "cmd": "listen.start", "engine": "whisper" }),
            json!({ "id": "1", "cmd": "models.install", "names": ["../../etc/passwd"] }),
            json!({ "id": "1", "cmd": "models.install", "names": [] }),
            json!({ "id": "1", "cmd": "persona.prepare", "persona_id": "velvet" }),
        ] {
            assert!(validate_command(&cmd).is_err(), "{cmd}");
        }
    }

    #[test]
    fn enforces_glossary_caps() {
        let listen = |glossary: Value| json!({ "id": "1", "cmd": "listen.start", "engine": "apple", "glossary": glossary });
        assert!(validate_command(&listen(json!(vec!["a"; 200]))).is_ok());
        assert!(validate_command(&listen(json!(vec!["a"; 201]))).is_err());
        assert!(validate_command(&listen(json!(["x".repeat(60)]))).is_ok());
        assert!(validate_command(&listen(json!(["x".repeat(61)]))).is_err());
        assert!(validate_command(&listen(json!([1]))).is_err());
    }

    #[test]
    fn enforces_segment_caps_in_characters_not_bytes() {
        let one = |text: String| speak(json!([{ "text": text, "register": "persona" }]));
        assert!(validate_command(&one("é".repeat(2000))).is_ok());
        assert!(validate_command(&one("é".repeat(2001))).is_err());
        assert!(validate_command(&one(String::new())).is_err());
        let many = |n: usize| {
            speak(json!(vec![
                json!({ "text": "a", "register": "neutral" });
                n
            ]))
        };
        assert!(validate_command(&many(20)).is_ok());
        assert!(validate_command(&many(21)).is_err());
        assert!(validate_command(&many(0)).is_err());
        assert!(validate_command(&speak(json!([{ "text": "a", "register": "loud" }]))).is_err());
    }

    #[test]
    fn validates_the_persona_block_and_reference_clip_path() {
        let with = |persona: Value| {
            let mut cmd = speak(json!([{ "text": "a", "register": "persona" }]));
            cmd["persona"] = persona;
            cmd
        };
        assert!(validate_command(&with(json!({ "id": "v", "strategy": "designed", "ref_voice": "/Users/a/.omnis/voices/v.wav", "speed": 0.9 }))).is_ok());
        for bad in [
            json!({ "id": "v", "strategy": "designed", "ref_voice": "voices/v.wav", "speed": 1 }),
            json!({ "id": "v", "strategy": "designed", "ref_voice": "/a/../etc/x.wav", "speed": 1 }),
            json!({ "id": "v", "strategy": "designed", "ref_voice": "/a/secret.txt", "speed": 1 }),
            json!({ "id": "v", "strategy": "clone", "speed": 1 }),
            json!({ "id": "v", "strategy": "native", "speed": 3 }),
            json!({ "id": "v", "strategy": "native" }),
            json!({ "id": "v", "strategy": "native", "speed": 1, "tier": 0 }),
        ] {
            assert!(validate_command(&with(bad.clone())).is_err(), "{bad}");
        }
    }

    // ---- supervision, with a fake helper ----

    #[test]
    fn without_a_helper_binary_voice_reports_not_installed() {
        assert!(voice_spec(None, None).is_none());
        assert!(voice_spec(Some(""), None).is_none());
        let (sink, _) = collector();
        let helper = VoiceHelper::start(None, fast_backoff(), Duration::from_millis(25), sink);
        assert!(!helper.installed());
        let err = helper
            .send(&json!({ "id": "1", "cmd": "status" }))
            .unwrap_err();
        assert_eq!(err, SendError::NotInstalled);
        assert_eq!(err.message(), "voice engine not installed");
        helper.stop();
    }

    #[test]
    fn the_engine_counts_as_installed_only_with_a_helper_file_and_a_sidecar_directory() {
        let dir = temp("installed");
        std::fs::create_dir_all(&dir).unwrap();
        let helper = dir.join("omnis-voice-helper");
        std::fs::write(&helper, "x").unwrap();
        let (h, d) = (helper.to_str().unwrap(), dir.to_str().unwrap());
        assert!(engine_installed(Some(h), Some(d)));
        assert!(!engine_installed(Some(h), None));
        assert!(!engine_installed(None, Some(d)));
        assert!(!engine_installed(Some(""), Some(d)));
        assert!(!engine_installed(Some("/no/such/helper"), Some(d)));
        assert!(!engine_installed(Some(h), Some("/no/such/dir")));
    }

    #[test]
    fn spec_passes_the_voice_flag_and_the_sidecar_path() {
        let spec = voice_spec(Some("/bin/omnis-voice-helper"), Some("/sc/omnis-speech")).unwrap();
        assert_eq!(spec.args, vec!["--voice"]);
        assert_eq!(
            spec.env,
            vec![(
                "OMNIS_SPEECH_SIDECAR".to_string(),
                "/sc/omnis-speech".to_string()
            )]
        );
        assert!(voice_spec(Some("/bin/h"), None).unwrap().env.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn supervises_a_group_leader_forwards_events_and_validates_before_writing() {
        let dir = temp("echo");
        let program = fake_helper(&dir, ECHO);
        let spec = voice_spec(program.to_str(), Some("/sc/omnis-speech")).unwrap();
        let (sink, events) = collector();
        let helper =
            VoiceHelper::start(Some(spec), fast_backoff(), Duration::from_millis(25), sink);
        wait_for("helper pid", || {
            helper.pid() > 1 && dir.join("pid").exists()
        });
        let pid = helper.pid();
        assert_eq!(
            unsafe { libc::getpgid(pid) },
            pid,
            "helper leads its own group"
        );
        assert_eq!(
            fs::read_to_string(dir.join("args")).unwrap().trim(),
            "--voice /sc/omnis-speech"
        );

        wait_for("stdin attached", || {
            helper.send(&json!({ "id": "7", "cmd": "status" })).is_ok()
        });
        wait_for("echoed event", || {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["event"] == "echo" && e["line"]["id"] == "7")
        });
        // An invalid command never reaches the helper.
        let before = events.lock().unwrap().len();
        assert!(matches!(
            helper.send(&json!({ "id": "8", "cmd": "rm" })),
            Err(SendError::Invalid(_))
        ));
        thread::sleep(Duration::from_millis(150));
        assert_eq!(events.lock().unwrap().len(), before);

        helper.stop();
        assert!(!alive(pid), "quit stops the helper");
        assert_eq!(helper.pid(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn restarts_a_dying_helper_with_backoff() {
        let dir = temp("restart");
        let program = fake_helper(&dir, "echo start >> \"$D/starts.log\"\nexit 1");
        let spec = voice_spec(program.to_str(), None).unwrap();
        let (sink, events) = collector();
        let started = Instant::now();
        let helper =
            VoiceHelper::start(Some(spec), fast_backoff(), Duration::from_millis(25), sink);
        wait_for("three starts", || {
            fs::read_to_string(dir.join("starts.log"))
                .map(|t| t.lines().count() >= 3)
                .unwrap_or(false)
        });
        assert!(
            started.elapsed() >= Duration::from_millis(150),
            "backoff, not a hot loop"
        );
        wait_for("exit notice", || {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e["event"] == "helper.exited")
        });
        helper.stop();
    }

    #[cfg(unix)]
    #[test]
    fn the_kill_switch_kills_the_helper_group_and_quit_stops_it_with_the_daemon() {
        use crate::supervisor::{Supervisor, SupervisorConfig};
        let dir = temp("kill");
        let script = |name: &str, body: &str| {
            let path = dir.join(name);
            fs::write(&path, format!("#!/bin/sh\nD=$(dirname \"$0\")\n{body}\n")).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        };
        let daemon = script("fake-omnisd", "trap '' USR2\nwhile :; do sleep 0.05; done");
        let watchdog = script(
            "fake-watchdog",
            "trap '' USR1\nwhile :; do sleep 0.05; done",
        );
        // The helper starts a child of its own; the group kill must take it too.
        let helper_program = fake_helper(&dir, "sleep 300 &\necho $! > \"$D/child.pid\"\necho $$ >> \"$D/pids\"\nwhile :; do sleep 0.05; done");
        let supervisor = Supervisor::start(SupervisorConfig {
            daemon: CommandSpec {
                program: daemon,
                args: vec![],
                cwd: None,
                env: vec![],
            },
            watchdog_program: watchdog,
            heartbeat: dir.join("heartbeat"),
            lock: dir.join("input.lock"),
            backoff: fast_backoff(),
            poll: Duration::from_millis(25),
            ipc_address: dir.join("omnisd.sock").display().to_string(),
            ipc_token: omnis_platform::IpcToken::from_string("t".repeat(64)),
        });
        let (sink, _) = collector();
        let helper = Arc::new(VoiceHelper::start(
            voice_spec(helper_program.to_str(), None),
            fast_backoff(),
            Duration::from_millis(25),
            sink,
        ));
        supervisor.attach_voice(helper.clone());
        wait_for("helper and daemon up", || {
            let (d, w) = supervisor.pids();
            d > 1 && w > 1 && helper.pid() > 1 && dir.join("child.pid").exists()
        });
        thread::sleep(Duration::from_millis(100));
        let first = helper.pid();
        let child: i32 = fs::read_to_string(dir.join("child.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(alive(child));

        supervisor.kill_switch();
        wait_for("helper group dead", || !alive(first) && !alive(child));
        wait_for("helper restarted under backoff", || {
            helper.pid() > 1 && helper.pid() != first
        });
        let second = helper.pid();

        supervisor.stop();
        assert!(!alive(second), "quit stops the helper with the daemon");
        assert_eq!(supervisor.pids(), (0, 0));
        assert_eq!(helper.pid(), 0);
    }
}
