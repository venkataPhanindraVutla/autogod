use serde_json::{json, Map, Value};

/// The closed error set of `@omnis/capability-spec`. Nothing else may appear on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErrorCode {
    Unsupported,
    Denied,
    Timeout,
    Partial,
}

impl ErrorCode {
    pub const ALL: [ErrorCode; 4] = [ErrorCode::Unsupported, ErrorCode::Denied, ErrorCode::Timeout, ErrorCode::Partial];

    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::Unsupported => "E_UNSUPPORTED",
            ErrorCode::Denied => "E_DENIED",
            ErrorCode::Timeout => "E_TIMEOUT",
            ErrorCode::Partial => "E_PARTIAL",
        }
    }

    pub fn parse(text: &str) -> Option<ErrorCode> {
        ErrorCode::ALL.into_iter().find(|code| code.as_str() == text)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ToolError {
    pub code: ErrorCode,
    pub explanation: String,
}

/// `ToolResult` as the TypeScript bridge validates it: `undo_handle` is either a non-empty string
/// or null with a non-empty `undo_unavailable_reason`, and `error` is present exactly when `ok` is false.
#[derive(Clone, Debug, PartialEq)]
pub struct ToolResult {
    pub ok: bool,
    pub dry_run: bool,
    pub before: Value,
    pub after: Value,
    pub undo_handle: Option<String>,
    pub undo_unavailable_reason: Option<String>,
    pub error: Option<ToolError>,
}

impl ToolResult {
    pub fn ok(dry_run: bool, before: Value, after: Value, reason: &str) -> Self {
        ToolResult {
            ok: true,
            dry_run,
            before,
            after,
            undo_handle: None,
            undo_unavailable_reason: Some(reason.to_string()),
            error: None,
        }
    }

    /// A read: `before` is null, `after` is the state.
    pub fn read(dry_run: bool, after: Value, reason: &str) -> Self {
        Self::ok(dry_run, Value::Null, after, reason)
    }

    pub fn fail(dry_run: bool, code: ErrorCode, explanation: impl Into<String>) -> Self {
        let mut explanation = explanation.into();
        if explanation.is_empty() {
            explanation = "the request failed".to_string();
        }
        ToolResult {
            ok: false,
            dry_run,
            before: Value::Null,
            after: Value::Null,
            undo_handle: None,
            undo_unavailable_reason: Some("the request was rejected before it ran".to_string()),
            error: Some(ToolError { code, explanation }),
        }
    }

    pub fn unsupported(dry_run: bool, explanation: impl Into<String>) -> Self {
        Self::fail(dry_run, ErrorCode::Unsupported, explanation)
    }

    pub fn denied(dry_run: bool, explanation: impl Into<String>) -> Self {
        Self::fail(dry_run, ErrorCode::Denied, explanation)
    }

    pub fn with_before(mut self, before: Value) -> Self {
        self.before = before;
        self
    }

    pub fn with_after(mut self, after: Value) -> Self {
        self.after = after;
        self
    }

    pub fn with_reason(mut self, reason: &str) -> Self {
        self.undo_handle = None;
        self.undo_unavailable_reason = Some(reason.to_string());
        self
    }

    pub fn with_undo_handle(mut self, handle: impl Into<String>) -> Self {
        self.undo_handle = Some(handle.into());
        self.undo_unavailable_reason = None;
        self
    }

    pub fn to_value(&self) -> Value {
        let mut map = Map::new();
        map.insert("ok".into(), json!(self.ok));
        map.insert("dry_run".into(), json!(self.dry_run));
        map.insert("before".into(), self.before.clone());
        map.insert("after".into(), self.after.clone());
        map.insert("undo_handle".into(), self.undo_handle.clone().map(Value::String).unwrap_or(Value::Null));
        if let Some(reason) = &self.undo_unavailable_reason {
            map.insert("undo_unavailable_reason".into(), json!(reason));
        }
        if let Some(error) = &self.error {
            map.insert("error".into(), json!({"code": error.code.as_str(), "explanation": error.explanation}));
        }
        Value::Object(map)
    }
}
