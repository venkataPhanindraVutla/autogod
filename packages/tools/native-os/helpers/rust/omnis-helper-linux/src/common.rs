//! Result builders and the read-then-write-then-read-back shape shared by every group.

use omnis_helper_proto::{ErrorCode, ToolResult};
use serde_json::Value;

pub const SCHEMA: &str = "arguments do not match the schema";
pub const READ_REASON: &str = "a read changes nothing";
pub const PLAN_REASON: &str = "dry run applies nothing";
pub const CALLER_UNDO: &str = "the caller records the undo from the read-back";

pub fn schema(dry_run: bool) -> ToolResult {
    ToolResult::unsupported(dry_run, SCHEMA)
}

pub fn missing_tool(dry_run: bool, tool: &str) -> ToolResult {
    ToolResult::unsupported(dry_run, format!("{tool} is not installed"))
}

pub fn failure(dry_run: bool, code: ErrorCode, text: &str, before: Value) -> ToolResult {
    ToolResult::fail(dry_run, code, text).with_before(before)
}

/// A failed step of a change: `E_DENIED` and `E_TIMEOUT` pass through, anything else is unsupported.
#[derive(Debug, Clone)]
pub struct Fail {
    pub code: ErrorCode,
    pub text: String,
}

impl Fail {
    pub fn new(code: ErrorCode, text: impl Into<String>) -> Fail {
        Fail { code, text: text.into() }
    }

    pub fn unsupported(text: impl Into<String>) -> Fail {
        Fail::new(ErrorCode::Unsupported, text)
    }

    pub fn denied(text: impl Into<String>) -> Fail {
        Fail::new(ErrorCode::Denied, text)
    }

    pub fn into_result(self, dry_run: bool) -> ToolResult {
        ToolResult::fail(dry_run, self.code, self.text)
    }

    pub fn into_result_before(self, dry_run: bool, before: Value) -> ToolResult {
        ToolResult::fail(dry_run, self.code, self.text).with_before(before)
    }
}

pub type Step<T> = Result<T, Fail>;

/// Read, then write (never in a dry run), then read again; `after` is the second read.
/// `plan` computes what a dry run reports. `check` decides whether the read-back is what was asked.
#[allow(clippy::too_many_arguments)] // read, plan, apply, settle and check are the five steps of one flow
pub fn change<S: ?Sized>(
    backend: &mut S,
    dry_run: bool,
    read: &dyn Fn(&mut S) -> Step<Value>,
    plan: &dyn Fn(&Value) -> Value,
    apply: &dyn Fn(&mut S) -> Step<()>,
    settle: &dyn Fn(),
    check: &dyn Fn(&Value, &Value) -> bool,
    reason: &str,
) -> ToolResult {
    let before = match read(backend) {
        Ok(state) => state,
        Err(fail) => return fail.into_result(dry_run),
    };
    if dry_run {
        return ToolResult::ok(true, before.clone(), plan(&before), PLAN_REASON);
    }
    if let Err(fail) = apply(backend) {
        return fail.into_result_before(false, before);
    }
    settle();
    let after = match read(backend) {
        Ok(state) => state,
        Err(fail) => return fail.into_result_before(false, before),
    };
    if !check(&before, &after) {
        return ToolResult::fail(false, ErrorCode::Partial, "the change did not reach the requested state")
            .with_before(before)
            .with_after(after);
    }
    ToolResult::ok(false, before, after, reason)
}

/// Scalar readers over `serde_json::Value` for fixtures.
pub fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

pub fn whole(value: &Value, key: &str) -> Option<i64> {
    value.get(key).and_then(Value::as_i64)
}

pub fn flag(value: &Value, key: &str) -> Option<bool> {
    value.get(key).and_then(Value::as_bool)
}

pub fn printable(text: &str) -> bool {
    text.chars().all(|c| (' '..='~').contains(&c))
}

/// In-memory state for a group's fixture. Like the Swift helper, writes change this process's copy
/// only and the file is never written (the keychain fixture is the one exception, as in Swift).
pub struct FixtureCache<T> {
    slot: std::sync::Mutex<Option<(std::path::PathBuf, T)>>,
}

impl<T> Default for FixtureCache<T> {
    fn default() -> Self {
        FixtureCache { slot: std::sync::Mutex::new(None) }
    }
}

pub struct FixtureGuard<'a, T>(std::sync::MutexGuard<'a, Option<(std::path::PathBuf, T)>>);

impl<T> std::ops::Deref for FixtureGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0.as_ref().expect("loaded").1
    }
}

impl<T> std::ops::DerefMut for FixtureGuard<'_, T> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.0.as_mut().expect("loaded").1
    }
}

impl<T> FixtureCache<T> {
    /// `Ok(None)`: the group's fixture variable is unset, use the live backend.
    /// `Err`: it is set but the file is unreadable or has the wrong shape.
    pub fn open(
        &self,
        host: &crate::host::Host,
        group: &str,
        parse: impl Fn(&Value) -> Option<T>,
    ) -> Result<Option<FixtureGuard<'_, T>>, String> {
        let Some(path) = omnis_helper_proto::fixture::path(host.env.as_ref(), group) else {
            return Ok(None);
        };
        let mut slot = self.slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let stale = slot.as_ref().is_none_or(|(loaded, _)| loaded != &path);
        if stale {
            let value = omnis_helper_proto::fixture::read_file(&path).map_err(|why| format!("{group} {why}"))?;
            let state = parse(&value).ok_or_else(|| format!("{group} fixture could not be read"))?;
            *slot = Some((path, state));
        }
        Ok(Some(FixtureGuard(slot)))
    }
}

/// A safe single token for argv positions that name a device, output or window.
pub fn token(text: &str, max: usize) -> bool {
    !text.is_empty()
        && text.len() <= max
        && !text.starts_with('-')
        && text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '@' | '/' | '+' | '='))
}
