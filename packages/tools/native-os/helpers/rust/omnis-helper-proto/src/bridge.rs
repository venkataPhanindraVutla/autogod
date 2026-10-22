use std::collections::BTreeMap;
use std::io::{self, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};

use serde_json::{json, Map, Value};

use crate::params::Params;
use crate::result::{ErrorCode, ToolResult};

/// A request line over this size is refused and its bytes are dropped (Swift `maxRequestBytes`).
pub const MAX_REQUEST_BYTES: usize = 1_048_576;
/// The TypeScript bridge gives up on a helper whose pending output passes 2,000,000 characters,
/// so a reply that big is replaced by an error instead of being sent.
pub const MAX_RESPONSE_BYTES: usize = 2_000_000;

pub struct Call<'a> {
    pub method: &'a str,
    pub params: &'a Params,
    pub dry_run: bool,
}

pub type Handler = Box<dyn Fn(&Call) -> ToolResult + Send + Sync>;

/// Method registration. `helper.capabilities` is answered here, from what is registered, so a
/// method that was never registered can never be advertised.
#[derive(Default)]
pub struct Dispatcher {
    handlers: BTreeMap<String, Handler>,
}

pub const CAPABILITIES_METHOD: &str = "helper.capabilities";

impl Dispatcher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, method: &str, handler: Handler) {
        self.handlers.insert(method.to_string(), handler);
    }

    pub fn methods(&self) -> Vec<String> {
        let mut names: Vec<String> = self.handlers.keys().cloned().collect();
        names.push(CAPABILITIES_METHOD.to_string());
        names.sort();
        names.dedup();
        names
    }

    pub fn dispatch(&self, call: &Call) -> ToolResult {
        if call.method == CAPABILITIES_METHOD {
            return ToolResult::read(
                call.dry_run,
                json!({ "methods": self.methods() }),
                "a capability list changes nothing",
            );
        }
        match self.handlers.get(call.method) {
            Some(handler) => match catch_unwind(AssertUnwindSafe(|| handler(call))) {
                Ok(result) => result,
                Err(_) => ToolResult::unsupported(call.dry_run, "the helper failed while handling the request"),
            },
            None => ToolResult::unsupported(call.dry_run, "the helper does not implement that method"),
        }
    }
}

pub struct Bridge {
    dispatcher: Dispatcher,
}

impl Bridge {
    pub fn new(dispatcher: Dispatcher) -> Self {
        Bridge { dispatcher }
    }

    pub fn dispatcher(&self) -> &Dispatcher {
        &self.dispatcher
    }

    /// One request line in, at most one reply line out (blank lines are ignored).
    pub fn handle_line(&self, line: &str) -> Option<String> {
        if line.len() > MAX_REQUEST_BYTES {
            return Some(too_large_response());
        }
        if line.chars().all(|c| matches!(c, ' ' | '\t' | '\n' | '\r')) {
            return None;
        }
        let reject =
            |id: Option<&str>, dry_run: bool, text: &str| Some(encode(id, &ToolResult::unsupported(dry_run, text)));
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return reject(None, false, "request is not valid JSON");
        };
        let Value::Object(object) = value else {
            return reject(None, false, "request must be a JSON object");
        };
        let id = match object.get("id") {
            None | Some(Value::Null) => None,
            Some(Value::String(text)) if !text.is_empty() && text.len() <= 128 => Some(text.as_str()),
            Some(_) => return reject(None, false, "request id must be a string"),
        };
        let dry_run = match object.get("dry_run") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => return reject(id, false, "dry_run must be a boolean"),
        };
        let Some(Value::String(method)) = object.get("method") else {
            return reject(id, dry_run, "request is missing a method");
        };
        let params = match object.get("params") {
            None => Params::default(),
            Some(Value::Object(map)) => Params(map.clone()),
            Some(_) => return reject(id, dry_run, "params must be an object"),
        };
        let result = self.dispatcher.dispatch(&Call { method, params: &params, dry_run });
        Some(encode(id, &result))
    }
}

fn too_large_response() -> String {
    encode(None, &ToolResult::unsupported(false, "request is too large"))
}

/// `{"id":..,"result":..}`; a reply over `MAX_RESPONSE_BYTES` becomes an error for the same id.
pub fn encode(id: Option<&str>, result: &ToolResult) -> String {
    let mut message = Map::new();
    message.insert("id".into(), id.map(|text| Value::String(text.to_string())).unwrap_or(Value::Null));
    message.insert("result".into(), result.to_value());
    let line = Value::Object(message).to_string();
    if line.len() <= MAX_RESPONSE_BYTES {
        return line;
    }
    let mut message = Map::new();
    message.insert("id".into(), id.map(|text| Value::String(text.to_string())).unwrap_or(Value::Null));
    message.insert(
        "result".into(),
        ToolResult::fail(result.dry_run, ErrorCode::Unsupported, "response is too large").to_value(),
    );
    Value::Object(message).to_string()
}

/// The stdin/stdout loop. Lines over `MAX_REQUEST_BYTES` are answered at once and the rest of the
/// line is discarded; a trailing CR is trimmed; invalid UTF-8 is a malformed request.
pub fn serve<R: Read, W: Write>(bridge: &Bridge, mut reader: R, mut writer: W) -> io::Result<()> {
    let mut buffer: Vec<u8> = Vec::new();
    let mut discarding = false;
    let mut chunk = [0u8; 8192];
    let emit = |writer: &mut W, line: Option<String>| -> io::Result<()> {
        if let Some(line) = line {
            writer.write_all(line.as_bytes())?;
            writer.write_all(b"\n")?;
            writer.flush()?;
        }
        Ok(())
    };
    loop {
        let count = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        for &byte in &chunk[..count] {
            if byte == b'\n' {
                if !discarding {
                    emit(&mut writer, bridge.handle_line(&decode_line(&buffer)))?;
                }
                buffer.clear();
                discarding = false;
                continue;
            }
            if discarding {
                continue;
            }
            buffer.push(byte);
            if buffer.len() > MAX_REQUEST_BYTES {
                discarding = true;
                buffer.clear();
                emit(&mut writer, Some(too_large_response()))?;
            }
        }
    }
    if !discarding && !buffer.is_empty() {
        emit(&mut writer, bridge.handle_line(&decode_line(&buffer)))?;
    }
    Ok(())
}

fn decode_line(bytes: &[u8]) -> String {
    let trimmed = bytes.strip_suffix(b"\r").unwrap_or(bytes);
    String::from_utf8(trimmed.to_vec()).unwrap_or_else(|_| "{".to_string())
}
