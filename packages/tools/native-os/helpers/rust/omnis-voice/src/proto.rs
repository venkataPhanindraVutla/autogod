//! ADR-0009 appendix A, helper side: parsing, validation and the stdout writer. The macOS helper's
//! `Protocol.swift` is the reference; limits and error codes are the same.

use serde_json::{json, Map, Value};
use std::io::Write;
use std::sync::Mutex;

pub type JObj = Map<String, Value>;

pub const MAX_SEGMENTS: usize = 20;
pub const MAX_SEGMENT_CHARS: usize = 2000;
pub const MAX_GLOSSARY: usize = 200;
pub const MAX_GLOSSARY_CHARS: usize = 60;
pub const MAX_DESIGN_PROMPT: usize = 400;
pub const MAX_LINE_BYTES: usize = 1_000_000;

#[derive(Debug, Clone, PartialEq)]
pub struct CommandError {
    pub code: &'static str,
    pub message: &'static str,
}

fn bad(code: &'static str, message: &'static str) -> CommandError {
    CommandError { code, message }
}

#[derive(Debug, Clone, PartialEq)]
pub struct PersonaVoice {
    pub id: String,
    pub strategy: String,
    pub ref_voice: Option<String>,
    pub instruct: Option<String>,
    pub kokoro_voice: Option<String>,
    pub speed: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpeakSegment {
    pub text: String,
    pub neutral: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpeakRequest {
    pub segments: Vec<SpeakSegment>,
    pub persona: PersonaVoice,
    pub native_voice: String,
    pub volume: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Command {
    Status,
    ListenStart { engine: String, locale: String, glossary: Vec<String> },
    ListenStop,
    Speak(SpeakRequest),
    Stop,
    VoicesNative,
    PersonaPrepare { persona_id: String, prompt: String },
    ModelsInstall { names: Vec<String> },
}

pub fn parse_line(line: &str) -> Option<JObj> {
    match serde_json::from_str::<Value>(line) {
        Ok(Value::Object(object)) => Some(object),
        _ => None,
    }
}

fn string<'a>(o: &'a JObj, key: &str) -> Option<&'a str> {
    o.get(key).and_then(Value::as_str)
}

fn number(o: &JObj, key: &str) -> Option<f64> {
    o.get(key).and_then(Value::as_f64)
}

pub fn is_persona_id(id: &str) -> bool {
    let count = id.chars().count();
    count > 0
        && count <= 64
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && !id.starts_with('-')
        && !id.starts_with('_')
}

pub fn parse_command(o: &JObj) -> Result<Command, CommandError> {
    let name = string(o, "cmd").ok_or(bad("bad_command", "missing cmd"))?;
    match name {
        "status" => Ok(Command::Status),
        "stop" => Ok(Command::Stop),
        "listen.stop" => Ok(Command::ListenStop),
        "voices.native" => Ok(Command::VoicesNative),
        "listen.start" => {
            let engine = match string(o, "engine") {
                Some(e @ ("apple" | "parakeet")) => e.to_string(),
                _ => return Err(bad("bad_request", "engine must be apple or parakeet")),
            };
            let locale = string(o, "locale").unwrap_or("").to_string();
            if locale.chars().count() > 35 {
                return Err(bad("bad_request", "locale too long"));
            }
            let mut glossary = Vec::new();
            if let Some(raw) = o.get("glossary") {
                let list = raw
                    .as_array()
                    .filter(|l| l.len() <= MAX_GLOSSARY)
                    .ok_or(bad("bad_request", "glossary must be at most 200 strings"))?;
                for item in list {
                    match item.as_str() {
                        Some(text) if text.chars().count() <= MAX_GLOSSARY_CHARS => glossary.push(text.to_string()),
                        _ => {
                            return Err(bad("bad_request", "glossary entries must be strings of at most 60 characters"))
                        }
                    }
                }
            }
            Ok(Command::ListenStart { engine, locale, glossary })
        }
        "speak" => parse_speak(o).map(Command::Speak),
        "persona.prepare" => {
            let id = string(o, "persona_id")
                .filter(|id| is_persona_id(id))
                .ok_or(bad("bad_request", "persona_id must be lowercase letters, digits, - or _"))?;
            let prompt = string(o, "design_prompt")
                .filter(|p| !p.trim().is_empty() && p.chars().count() <= MAX_DESIGN_PROMPT)
                .ok_or(bad("bad_request", "design_prompt must be 1 to 400 characters"))?;
            Ok(Command::PersonaPrepare { persona_id: id.to_string(), prompt: prompt.to_string() })
        }
        "models.install" => {
            let list = o
                .get("names")
                .and_then(Value::as_array)
                .filter(|l| !l.is_empty() && l.len() <= 20)
                .ok_or(bad("bad_request", "names must be a non-empty list of model names"))?;
            let mut names = Vec::new();
            for item in list {
                match item.as_str() {
                    Some(n) if !n.is_empty() && n.chars().count() <= 80 => names.push(n.to_string()),
                    _ => return Err(bad("bad_request", "names must be a non-empty list of model names")),
                }
            }
            Ok(Command::ModelsInstall { names })
        }
        _ => Err(bad("bad_command", "unknown cmd")),
    }
}

fn parse_speak(o: &JObj) -> Result<SpeakRequest, CommandError> {
    let raw = o
        .get("segments")
        .and_then(Value::as_array)
        .filter(|l| !l.is_empty() && l.len() <= MAX_SEGMENTS)
        .ok_or(bad("bad_request", "segments must be 1 to 20 items"))?;
    let mut segments = Vec::new();
    for item in raw {
        let seg = item.as_object();
        let text =
            seg.and_then(|s| string(s, "text")).filter(|t| !t.is_empty() && t.chars().count() <= MAX_SEGMENT_CHARS);
        let register = seg.and_then(|s| string(s, "register")).filter(|r| *r == "persona" || *r == "neutral");
        match (text, register) {
            (Some(text), Some(register)) => {
                segments.push(SpeakSegment { text: text.to_string(), neutral: register == "neutral" })
            }
            _ => return Err(bad("bad_request", "each segment needs text (at most 2000 characters) and a register")),
        }
    }
    let persona_err = bad("bad_request", "persona needs an id and a strategy");
    let p = o.get("persona").and_then(Value::as_object).ok_or(persona_err.clone())?;
    let id = string(p, "id").filter(|id| is_persona_id(id)).ok_or(persona_err.clone())?;
    let strategy = string(p, "strategy")
        .filter(|s| ["designed", "instruct", "kokoro", "native"].contains(s))
        .ok_or(persona_err)?;
    let speed = if p.contains_key("speed") {
        number(p, "speed").ok_or(bad("bad_request", "speed must be between 0.5 and 2.0"))?
    } else {
        1.0
    };
    if !(0.5..=2.0).contains(&speed) {
        return Err(bad("bad_request", "speed must be between 0.5 and 2.0"));
    }
    for key in ["ref_voice", "instruct", "kokoro_voice"] {
        if p.get(key).is_some_and(|v| !v.is_string()) {
            return Err(bad("bad_request", "ref_voice, instruct and kokoro_voice must be strings"));
        }
    }
    let volume = if o.contains_key("volume") {
        number(o, "volume").ok_or(bad("bad_request", "volume must be between 0 and 1"))?
    } else {
        1.0
    };
    if !(0.0..=1.0).contains(&volume) {
        return Err(bad("bad_request", "volume must be between 0 and 1"));
    }
    let native_voice = string(o, "native_voice").unwrap_or("").to_string();
    if native_voice.chars().count() > 200 {
        return Err(bad("bad_request", "native_voice too long"));
    }
    let opt = |key: &str| string(p, key).map(str::to_string);
    Ok(SpeakRequest {
        segments,
        persona: PersonaVoice {
            id: id.to_string(),
            strategy: strategy.to_string(),
            ref_voice: opt("ref_voice"),
            instruct: opt("instruct"),
            kokoro_voice: opt("kokoro_voice"),
            speed,
        },
        native_voice,
        volume: volume as f32,
    })
}

/// The engine chain of a segment. Neutral segments never leave the native voice.
pub fn engine_chain(neutral: bool, strategy: &str) -> Vec<&'static str> {
    if neutral {
        return vec!["native"];
    }
    match strategy {
        "designed" => vec!["designed", "kokoro", "native"],
        "instruct" => vec!["instruct", "kokoro", "native"],
        "kokoro" => vec!["kokoro", "native"],
        _ => vec!["native"],
    }
}

/// stdout, one JSON line per message. Safe from any thread.
pub struct Output {
    sink: Mutex<Box<dyn Write + Send>>,
}

impl Output {
    pub fn stdout() -> Output {
        Output { sink: Mutex::new(Box::new(std::io::stdout())) }
    }

    pub fn to(writer: Box<dyn Write + Send>) -> Output {
        Output { sink: Mutex::new(writer) }
    }

    pub fn emit(&self, object: Value) {
        let mut line = serde_json::to_string(&object).unwrap_or_else(|_| {
            r#"{"event":"error","code":"encode_failed","message":"could not encode a message"}"#.to_string()
        });
        line.push('\n');
        if let Ok(mut sink) = self.sink.lock() {
            let _ = sink.write_all(line.as_bytes());
            let _ = sink.flush();
        }
    }

    /// `{"id", "ok": true, ...fields}`: a direct reply.
    pub fn reply(&self, id: &str, fields: Value) {
        let mut object = fields.as_object().cloned().unwrap_or_default();
        object.insert("id".into(), json!(id));
        object.insert("ok".into(), json!(true));
        self.emit(Value::Object(object));
    }

    pub fn event(&self, name: &str, id: Option<&str>, fields: Value) {
        let mut object = fields.as_object().cloned().unwrap_or_default();
        object.insert("event".into(), json!(name));
        if let Some(id) = id {
            object.insert("id".into(), json!(id));
        }
        self.emit(Value::Object(object));
    }

    /// A failed direct reply: `{"id", "ok": false, "code", "message"}`, no `event` key.
    pub fn fail(&self, id: Option<&str>, code: &str, message: &str) {
        let mut object = JObj::new();
        object.insert("ok".into(), json!(false));
        object.insert("code".into(), json!(code));
        object.insert("message".into(), json!(message));
        if let Some(id) = id {
            object.insert("id".into(), json!(id));
        }
        self.emit(Value::Object(object));
    }

    /// An asynchronous failure, after the command was acknowledged (or with no command).
    pub fn error(&self, id: Option<&str>, code: &str, message: &str) {
        self.event("error", id, json!({"code": code, "message": message}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Result<Command, CommandError> {
        parse_command(&parse_line(text).unwrap())
    }

    #[test]
    fn rejects_out_of_contract_lines_with_the_swift_codes() {
        assert_eq!(parse(r#"{"id":"x","cmd":"explode"}"#).unwrap_err().code, "bad_command");
        assert_eq!(parse(r#"{"id":"x","cmd":"listen.start","engine":"whisper"}"#).unwrap_err().code, "bad_request");
        let long = format!(r#"{{"cmd":"listen.start","engine":"parakeet","glossary":["{}"]}}"#, "a".repeat(61));
        assert_eq!(parse(&long).unwrap_err().code, "bad_request");
        let speak =
            r#"{"cmd":"speak","segments":[{"text":"a","register":"loud"}],"persona":{"id":"v","strategy":"native"}}"#;
        assert_eq!(parse(speak).unwrap_err().code, "bad_request");
        let bool_speed = r#"{"cmd":"speak","segments":[{"text":"a","register":"neutral"}],"persona":{"id":"v","strategy":"native","speed":true}}"#;
        assert_eq!(parse(bool_speed).unwrap_err().code, "bad_request");
    }

    #[test]
    fn parses_a_speak_command() {
        let line = r#"{"cmd":"speak","segments":[{"text":"hi","register":"neutral"},{"text":"yo","register":"persona"}],
            "persona":{"id":"velvet","strategy":"designed","ref_voice":"/x.wav","speed":1.2},"native_voice":"v","volume":0.5}"#;
        let Command::Speak(request) = parse(line).unwrap() else { panic!() };
        assert_eq!(request.segments.len(), 2);
        assert!(request.segments[0].neutral && !request.segments[1].neutral);
        assert_eq!(request.persona.ref_voice.as_deref(), Some("/x.wav"));
        assert_eq!(request.volume, 0.5);
    }

    #[test]
    fn neutral_chains_never_include_the_sidecar() {
        for strategy in ["designed", "instruct", "kokoro", "native"] {
            assert_eq!(engine_chain(true, strategy), vec!["native"]);
        }
        assert_eq!(engine_chain(false, "designed"), vec!["designed", "kokoro", "native"]);
    }

    #[test]
    fn persona_ids_follow_the_contract() {
        assert!(is_persona_id("velvet-2"));
        assert!(!is_persona_id("Bad Id") && !is_persona_id("-x") && !is_persona_id(""));
    }
}
