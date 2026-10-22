//! The Linux system voice: speech-dispatcher over its SSIP socket (a line protocol; no process per
//! utterance and the text never appears in an argv). The daemon plays the audio itself. We ask for begin
//! and end notifications so a segment is committed when it starts and finished when it ends, and `STOP`
//! flushes it at once.
//!
//! Protocol notes (checked against speech-dispatcher 0.11): commands end with CRLF; a reply is lines
//! `NNN-text` then `NNN text`; notifications are `7xx` groups whose first line is the message id and
//! whose last line is `BEGIN`, `END`, `CANCELED`, `PAUSED` or `RESUMED`.

use crate::native::{preferred_locale, NativeEvent, NativeJob, NativeSynth};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const REPLY_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_SPEECH: Duration = Duration::from_secs(300);

type Reply = (u16, Vec<String>);

struct Conn {
    writer: Mutex<UnixStream>,
    replies: Mutex<Receiver<Reply>>,
    events: Mutex<Receiver<(String, String)>>,
    /// Replies to `STOP` that nobody waits for.
    discard_stop: Arc<AtomicUsize>,
    dead: Arc<AtomicBool>,
    /// One command and its reply at a time.
    exchange: Mutex<()>,
}

pub fn socket_path() -> Option<PathBuf> {
    if let Ok(address) = std::env::var("SPEECHD_ADDRESS") {
        if let Some(path) = address.strip_prefix("unix_socket:") {
            return Some(PathBuf::from(path));
        }
    }
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty())?;
    Some(PathBuf::from(runtime).join("speech-dispatcher/speechd.sock"))
}

/// Splits SSIP reply lines into `(code, payload lines)` groups and routes them. A group is closed by its
/// `NNN text` line (the fourth character is a space).
fn read_loop(
    stream: UnixStream,
    replies: mpsc::Sender<Reply>,
    events: mpsc::Sender<(String, String)>,
    discard_stop: Arc<AtomicUsize>,
    dead: Arc<AtomicBool>,
) {
    let mut group: Vec<String> = Vec::new();
    for line in BufReader::new(stream).lines() {
        let Ok(line) = line else { break };
        let line = line.trim_end_matches('\r').to_string();
        if line.len() < 4 {
            continue;
        }
        let Ok(code) = line[..3].parse::<u16>() else { continue };
        let payload = line[4..].to_string();
        if line.as_bytes()[3] == b'-' {
            group.push(payload);
            continue;
        }
        if (700..800).contains(&code) {
            let id = group.first().cloned().unwrap_or_default();
            group.clear();
            let _ = events.send((id, payload));
        } else if code == 210 && discard_stop.load(Ordering::SeqCst) > 0 {
            discard_stop.fetch_sub(1, Ordering::SeqCst);
            group.clear();
        } else {
            let mut lines = std::mem::take(&mut group);
            lines.push(payload);
            let _ = replies.send((code, lines));
        }
    }
    dead.store(true, Ordering::SeqCst);
}

impl Conn {
    fn connect() -> Result<Arc<Conn>, String> {
        let path = socket_path().ok_or("no speech-dispatcher socket path")?;
        let mut stream = UnixStream::connect(&path).ok();
        if stream.is_none() {
            // Not running: start it the way libspeechd does. Fixed argv, no shell, no output.
            let _ = std::process::Command::new("speech-dispatcher")
                .arg("--spawn")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
            let deadline = Instant::now() + Duration::from_secs(3);
            while stream.is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(100));
                stream = UnixStream::connect(&path).ok();
            }
        }
        let stream = stream.ok_or("speech-dispatcher is not running")?;
        let reader = stream.try_clone().map_err(|e| e.to_string())?;
        let (reply_tx, reply_rx) = mpsc::channel();
        let (event_tx, event_rx) = mpsc::channel();
        let discard_stop = Arc::new(AtomicUsize::new(0));
        let dead = Arc::new(AtomicBool::new(false));
        {
            let (d, k) = (discard_stop.clone(), dead.clone());
            std::thread::spawn(move || read_loop(reader, reply_tx, event_tx, d, k));
        }
        let conn = Arc::new(Conn {
            writer: Mutex::new(stream),
            replies: Mutex::new(reply_rx),
            events: Mutex::new(event_rx),
            discard_stop,
            dead,
            exchange: Mutex::new(()),
        });
        conn.command("SET self CLIENT_NAME user:omnis:voice")?;
        conn.command("SET self NOTIFICATION all on")?;
        Ok(conn)
    }

    fn write(&self, data: &[u8]) -> Result<(), String> {
        let mut writer = self.writer.lock().map_err(|_| "poisoned")?;
        writer.write_all(data).and_then(|_| writer.flush()).map_err(|e| e.to_string())
    }

    fn wait_reply(&self) -> Result<Reply, String> {
        let replies = self.replies.lock().map_err(|_| "poisoned")?;
        replies.recv_timeout(REPLY_TIMEOUT).map_err(|e| match e {
            RecvTimeoutError::Timeout => "speech-dispatcher did not answer".to_string(),
            RecvTimeoutError::Disconnected => "speech-dispatcher closed the connection".to_string(),
        })
    }

    /// One command and its reply. Codes 1xx-2xx are success.
    fn command(&self, line: &str) -> Result<Reply, String> {
        let _turn = self.exchange.lock().map_err(|_| "poisoned")?;
        self.write(format!("{line}\r\n").as_bytes())?;
        let reply = self.wait_reply()?;
        if reply.0 >= 300 {
            return Err(format!("speech-dispatcher refused a command ({})", reply.0));
        }
        Ok(reply)
    }

    /// `SPEAK` and the text; returns the message id.
    fn speak(&self, text: &str) -> Result<String, String> {
        let _turn = self.exchange.lock().map_err(|_| "poisoned")?;
        self.write(b"SPEAK\r\n")?;
        let (code, _) = self.wait_reply()?;
        if code != 230 {
            return Err("speech-dispatcher would not take text".into());
        }
        self.write(escape_text(text).as_bytes())?;
        let (code, lines) = self.wait_reply()?;
        if code != 225 {
            return Err("speech-dispatcher did not queue the text".into());
        }
        Ok(lines.first().cloned().unwrap_or_default())
    }

    fn stop(&self) {
        self.discard_stop.fetch_add(1, Ordering::SeqCst);
        if self.write(b"STOP self\r\n").is_err() {
            self.discard_stop.fetch_sub(1, Ordering::SeqCst);
        }
    }

    fn alive(&self) -> bool {
        !self.dead.load(Ordering::SeqCst)
    }
}

/// SSIP data mode: CRLF line ends, a leading dot doubled, and a lone dot closes the text.
pub fn escape_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    for line in text.replace('\0', "").replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        if line.starts_with('.') {
            out.push('.');
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out.push_str(".\r\n");
    out
}

/// speed 1.0 is rate 0; 2.0 is +100 and 0.5 is -50 (SSIP range -100..100).
pub fn rate_for(speed: f64) -> i32 {
    (((speed - 1.0) * 100.0).round() as i32).clamp(-100, 100)
}

pub struct SpeechDispatcher {
    conn: Arc<Mutex<Option<Arc<Conn>>>>,
    generation: Arc<AtomicU64>,
    /// One speech job at a time; a cancelled one gives the lock up within one poll.
    turn: Arc<Mutex<()>>,
    voices: Mutex<Option<Vec<Value>>>,
}

impl SpeechDispatcher {
    pub fn new() -> Self {
        SpeechDispatcher {
            conn: Arc::new(Mutex::new(None)),
            generation: Arc::new(AtomicU64::new(0)),
            turn: Arc::new(Mutex::new(())),
            voices: Mutex::new(None),
        }
    }

    fn connection(&self) -> Result<Arc<Conn>, String> {
        connection_in(&self.conn)
    }
}

/// The live connection, or a new one (which may start the daemon: call this off the core thread).
fn connection_in(slot: &Mutex<Option<Arc<Conn>>>) -> Result<Arc<Conn>, String> {
    let mut slot = slot.lock().map_err(|_| "poisoned")?;
    if let Some(existing) = slot.as_ref().filter(|c| c.alive()) {
        return Ok(existing.clone());
    }
    let fresh = Conn::connect()?;
    *slot = Some(fresh.clone());
    Ok(fresh)
}

impl Default for SpeechDispatcher {
    fn default() -> Self {
        Self::new()
    }
}

fn run(conn: Arc<Conn>, job: NativeJob, generation: Arc<AtomicU64>, mine: u64, turn: Arc<Mutex<()>>) {
    let stale = || generation.load(Ordering::SeqCst) != mine;
    let report = job.report.clone();
    let fail = |code: &'static str| {
        if !stale() {
            report(NativeEvent::Failed(code));
        }
    };
    let _turn = loop {
        match turn.try_lock() {
            Ok(guard) => break guard,
            Err(_) if stale() => return,
            Err(_) => std::thread::sleep(Duration::from_millis(10)),
        }
    };
    if stale() {
        return;
    }
    // Notifications of earlier, cancelled messages.
    if let Ok(events) = conn.events.lock() {
        while events.try_recv().is_ok() {}
    }
    let _ = conn.command(&format!("SET self RATE {}", rate_for(job.speed)));
    if job.voice.is_empty() {
        let language = preferred_locale();
        let base = language.split('-').next().unwrap_or("en").to_string();
        let _ = conn.command(&format!("SET self LANGUAGE {base}"));
    } else if !job.voice.chars().any(|c| c.is_control()) {
        let _ = conn.command(&format!("SET self SYNTHESIS_VOICE {}", job.voice));
    }
    let id = match conn.speak(&job.text) {
        Ok(id) => id,
        Err(_) => return fail("native_tts_unavailable"),
    };
    let deadline = Instant::now() + MAX_SPEECH;
    loop {
        if stale() {
            return;
        }
        if !conn.alive() || Instant::now() > deadline {
            return fail("native_tts_unavailable");
        }
        let received = match conn.events.lock() {
            Ok(events) => events.recv_timeout(Duration::from_millis(50)),
            Err(_) => return,
        };
        match received {
            Ok((event_id, kind)) if event_id == id => match kind.as_str() {
                "BEGIN" => report(NativeEvent::Started),
                "END" | "CANCELED" => {
                    if !stale() {
                        report(NativeEvent::Done);
                    }
                    return;
                }
                _ => {}
            },
            Ok(_) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return fail("native_tts_unavailable"),
        }
    }
}

impl NativeSynth for SpeechDispatcher {
    fn speak(&self, job: NativeJob) {
        let mine = self.generation.load(Ordering::SeqCst);
        let (generation, turn) = (self.generation.clone(), self.turn.clone());
        let slot = self.conn.clone();
        std::thread::spawn(move || match connection_in(&slot) {
            Ok(conn) => run(conn, job, generation, mine, turn),
            Err(_) => (job.report)(NativeEvent::Failed("native_tts_unavailable")),
        });
    }

    fn cancel_all(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(slot) = self.conn.lock() {
            if let Some(conn) = slot.as_ref().filter(|c| c.alive()) {
                conn.stop();
            }
        }
    }

    fn voices(&self) -> Vec<Value> {
        if let Ok(cache) = self.voices.lock() {
            if let Some(found) = cache.as_ref() {
                return found.clone();
            }
        }
        let Ok(conn) = self.connection() else { return Vec::new() };
        let Ok((_, lines)) = conn.command("LIST SYNTHESIS_VOICES") else { return Vec::new() };
        let list = parse_voices(&lines);
        if let Ok(mut cache) = self.voices.lock() {
            *cache = Some(list.clone());
        }
        list
    }
}

/// `name TAB language TAB variant` lines. Only the base voices are listed (variant `none`): the per-variant
/// expansion of eSpeak is hundreds of near duplicates.
pub fn parse_voices(lines: &[String]) -> Vec<Value> {
    lines
        .iter()
        .filter_map(|line| {
            let mut parts = line.split('\t');
            let (name, language, variant) = (parts.next()?, parts.next()?, parts.next().unwrap_or("none"));
            (variant.trim() == "none" && !name.is_empty())
                .then(|| json!({"id": name, "name": name, "language": language, "quality": "default"}))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_escaped_for_data_mode() {
        assert_eq!(escape_text("a\n.b"), "a\r\n..b\r\n.\r\n");
        assert_eq!(escape_text("one"), "one\r\n.\r\n");
    }

    #[test]
    fn speed_maps_to_the_ssip_rate() {
        assert_eq!((rate_for(1.0), rate_for(2.0), rate_for(0.5)), (0, 100, -50));
    }

    #[test]
    fn only_base_voices_are_listed() {
        let lines = vec![
            "Afrikaans\taf\tnone".to_string(),
            "Afrikaans+Adam\taf\tAdam".to_string(),
            "English\ten\tnone".to_string(),
        ];
        let voices = parse_voices(&lines);
        assert_eq!(voices.len(), 2);
        assert_eq!(voices[1]["language"], "en");
    }
}
