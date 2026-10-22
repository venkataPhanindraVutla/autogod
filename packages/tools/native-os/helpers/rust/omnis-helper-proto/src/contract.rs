//! A Rust port of the TypeScript bridge's reply validation (`parseHelperLine` in
//! `native-os/server/src/bridge.ts`). Helpers run every reply through it in tests, so a shape the
//! server would reject as "does not match the contract" fails here first.

use serde_json::Value;

use crate::result::ErrorCode;

#[derive(Debug, PartialEq)]
pub struct Parsed {
    pub ok: bool,
    pub dry_run: bool,
    pub before: Value,
    pub after: Value,
    pub undo_handle: Option<String>,
    pub undo_unavailable_reason: Option<String>,
    pub error: Option<(ErrorCode, String)>,
}

pub fn parse_helper_line(line: &str, expected_id: &str) -> Result<Parsed, &'static str> {
    let value: Value = serde_json::from_str(line).map_err(|_| "helper response is not valid JSON")?;
    let object = value.as_object().ok_or("helper response does not match the contract")?;
    if object.get("id").and_then(Value::as_str) != Some(expected_id) {
        return Err("helper response does not match the contract");
    }
    parse_tool_result(object.get("result")).ok_or("helper response does not match the contract")
}

pub fn parse_tool_result(value: Option<&Value>) -> Option<Parsed> {
    let result = value?.as_object()?;
    let ok = result.get("ok")?.as_bool()?;
    let dry_run = result.get("dry_run")?.as_bool()?;
    let before = result.get("before")?.clone();
    let after = result.get("after")?.clone();
    let handle = result.get("undo_handle")?;
    let reason = result.get("undo_unavailable_reason");
    let (undo_handle, undo_reason) = match handle {
        Value::Null => {
            let text = reason?.as_str()?;
            if text.is_empty() {
                return None;
            }
            (None, Some(text.to_string()))
        }
        Value::String(text) if !text.is_empty() => {
            if reason.is_some() {
                return None;
            }
            (Some(text.clone()), None)
        }
        _ => return None,
    };
    let error = match result.get("error") {
        None => None,
        Some(Value::Null) => None,
        Some(body) => {
            let body = body.as_object()?;
            let code = ErrorCode::parse(body.get("code")?.as_str()?)?;
            let explanation = body.get("explanation")?.as_str()?;
            if explanation.is_empty() {
                return None;
            }
            Some((code, explanation.to_string()))
        }
    };
    if ok == error.is_some() {
        return None;
    }
    Some(Parsed { ok, dry_run, before, after, undo_handle, undo_unavailable_reason: undo_reason, error })
}
