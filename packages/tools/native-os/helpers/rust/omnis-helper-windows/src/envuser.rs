//! `env.user.read` and `env.user.write` (T-401): the user's environment variables in
//! `HKCU\Environment`, for `dev.env.set` with `target: "registry"`. Only text values (`REG_SZ`,
//! `REG_EXPAND_SZ`) are edited; any other type is reported as `other` and never overwritten. A write
//! reads the value back, then tells running programs the environment changed. The caller keeps the
//! backup that undo restores; this module only reads, writes, verifies. Machine variables (`HKLM`)
//! are out of reach by construction. Live backend: `sys/envuser.rs`, Windows only.
//!
//! A write reply never echoes the value (it may be a secret); a read does, because the caller needs
//! it for its backup and for `PATH` edits, and decides what to show.

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, CALLER_UNDO, PLAN_REASON, READ_REASON};

pub const METHODS: &[&str] = &["env.user.read", "env.user.write"];

const MAX_VALUE_CHARS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// `REG_SZ`
    Text,
    /// `REG_EXPAND_SZ`: `%NAME%` is expanded when a program reads it.
    Expandable,
    /// Any other registry type (number, binary, list): never edited.
    Other,
}

impl Kind {
    pub fn wire(self) -> &'static str {
        match self {
            Kind::Text => "string",
            Kind::Expandable => "expandable",
            Kind::Other => "other",
        }
    }

    fn parse(text: &str) -> Option<Kind> {
        match text {
            "string" => Some(Kind::Text),
            "expandable" => Some(Kind::Expandable),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub kind: Kind,
    /// `None` for `Kind::Other`.
    pub value: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum EnvError {
    Unavailable(String),
    Denied(String),
    Failed(String),
}

pub trait UserEnvBackend: Send + Sync {
    fn names(&self) -> Result<Vec<String>, EnvError>;
    fn read(&self, name: &str) -> Result<Option<Entry>, EnvError>;
    fn write(&self, name: &str, value: &str, kind: Kind) -> Result<(), EnvError>;
    /// `true` when a value was removed.
    fn delete(&self, name: &str) -> Result<bool, EnvError>;
    /// Tells running programs the environment changed (`WM_SETTINGCHANGE`); best effort.
    fn broadcast(&self);
}

/// `[A-Za-z_][A-Za-z0-9_]{0,127}`, the same names `dev.env.set` accepts.
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false };
    name.len() <= 128
        && (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn valid_value(value: &str) -> bool {
    value.chars().count() <= MAX_VALUE_CHARS && !value.chars().any(char::is_control)
}

fn fail(error: EnvError, dry: bool) -> ToolResult {
    match error {
        EnvError::Denied(why) => ToolResult::denied(dry, why),
        EnvError::Unavailable(why) | EnvError::Failed(why) => ToolResult::unsupported(dry, why),
    }
}

fn state(entry: &Option<Entry>) -> Value {
    match entry {
        None => json!({"exists": false, "kind": null}),
        Some(e) => json!({"exists": true, "kind": e.kind.wire()}),
    }
}

pub fn handle(backend: &dyn UserEnvBackend, call: &Call) -> ToolResult {
    match call.method {
        "env.user.read" => read(backend, call),
        "env.user.write" => write(backend, call),
        _ => ToolResult::unsupported(call.dry_run, "the helper does not implement that method"),
    }
}

fn read(backend: &dyn UserEnvBackend, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    if !call.params.has("name") {
        return match backend.names() {
            Ok(mut names) => {
                names.sort_by_key(|n| n.to_ascii_lowercase());
                ToolResult::read(dry, json!({"names": names}), READ_REASON)
            }
            Err(error) => fail(error, dry),
        };
    }
    let Some(name) = call.params.str("name").filter(|n| valid_name(n)) else { return schema(dry) };
    match backend.read(name) {
        Ok(entry) => {
            let value = entry.as_ref().and_then(|e| e.value.clone());
            ToolResult::read(
                dry,
                json!({"name": name, "exists": entry.is_some(), "kind": entry.as_ref().map(|e| e.kind.wire()), "value": value}),
                READ_REASON,
            )
        }
        Err(error) => fail(error, dry),
    }
}

enum Change {
    Set(String, Kind),
    Delete,
}

fn write(backend: &dyn UserEnvBackend, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let Some(name) = call.params.str("name").filter(|n| valid_name(n)) else { return schema(dry) };
    let change = if call.params.bool("delete") == Some(true) {
        if call.params.has("value") {
            return schema(dry);
        }
        Change::Delete
    } else {
        let Some(value) = call.params.str("value").filter(|v| valid_value(v)) else { return schema(dry) };
        let kind = match call.params.str("kind") {
            None => Kind::Text,
            Some(text) => match Kind::parse(text) {
                Some(kind) => kind,
                None => return schema(dry),
            },
        };
        Change::Set(value.to_string(), kind)
    };
    let before = match backend.read(name) {
        Ok(entry) => entry,
        Err(error) => return fail(error, dry),
    };
    if before.as_ref().is_some_and(|e| e.kind == Kind::Other) {
        return ToolResult::unsupported(dry, "the variable is not a text value and is not edited here");
    }
    let before_state = state(&before);
    let planned = match &change {
        Change::Delete => json!({"exists": false, "kind": null}),
        Change::Set(_, kind) => json!({"exists": true, "kind": kind.wire()}),
    };
    if dry {
        return ToolResult::ok(true, before_state, planned, PLAN_REASON);
    }
    let applied = match &change {
        Change::Delete => backend.delete(name).map(|_| ()),
        Change::Set(value, kind) => backend.write(name, value, *kind),
    };
    if let Err(error) = applied {
        return fail(error, false).with_before(before_state);
    }
    let after = match backend.read(name) {
        Ok(entry) => entry,
        Err(error) => return fail(error, false).with_before(before_state),
    };
    let confirmed = match (&change, &after) {
        (Change::Delete, None) => true,
        (Change::Set(value, kind), Some(entry)) => {
            entry.kind == *kind && entry.value.as_deref() == Some(value.as_str())
        }
        _ => false,
    };
    if !confirmed {
        return ToolResult::fail(false, ErrorCode::Partial, "the registry did not confirm the change")
            .with_before(before_state)
            .with_after(state(&after));
    }
    backend.broadcast();
    ToolResult::ok(false, before_state, state(&after), CALLER_UNDO)
}
