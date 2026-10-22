//! `search.query` (T-401): file names from the Windows Search index, for `files.search.query` when
//! Everything is not installed. The reply names files only (`files`, a `truncated` flag): size and
//! dates are read by the caller with `stat`, and every filter is checked again there, so this
//! method only has to narrow the index query. Live backend: `sys/search.rs` (WinRT
//! `Windows.Storage.Search` over the indexer), Windows only. Windows Search indexes the user profile
//! by default; a folder outside the index answers with an empty list, and the caller walks it.

use omnis_helper_proto::{Call, ToolResult};
use serde_json::json;

use crate::common::{schema, READ_REASON};

pub const METHODS: &[&str] = &["search.query"];

/// The most files one answer carries; one more is asked for, to know whether the list was cut.
pub const MAX_FILES: usize = 50_000;

#[derive(Clone, Debug, PartialEq)]
pub struct SearchRequest {
    pub root: String,
    pub extension: Option<String>,
    pub min_bytes: Option<u64>,
    pub max_bytes: Option<u64>,
    pub limit: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SearchAnswer {
    pub files: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum SearchError {
    /// The index is not there (service stopped, indexing off, not Windows).
    Unavailable(String),
    Denied(String),
    NotFound,
}

pub trait SearchBackend: Send + Sync {
    /// Files under `request.root` (all depths) from the index, at most `request.limit`.
    fn query(&self, request: &SearchRequest) -> Result<SearchAnswer, SearchError>;
}

/// A drive path (`C:\x`, `C:/x`) or a UNC path (`\\server\share`).
pub fn is_windows_absolute(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    drive || path.starts_with("\\\\")
}

fn valid_root(root: &str) -> bool {
    is_windows_absolute(root)
        && root.len() <= 1024
        && !root.chars().any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '*' | '?'))
        && !root.split(['\\', '/']).any(|part| part == "..")
}

/// The Advanced Query Syntax narrowing for the index: extension and size. Every value is a number
/// or `[A-Za-z0-9]`, so nothing a caller sends can add AQS operators. Empty when nothing narrows.
pub fn aqs_filter(request: &SearchRequest) -> String {
    let mut parts = Vec::new();
    if let Some(extension) = &request.extension {
        parts.push(format!("System.FileExtension:=\".{extension}\""));
    }
    if let Some(min) = request.min_bytes {
        parts.push(format!("System.Size:>={min}"));
    }
    if let Some(max) = request.max_bytes {
        parts.push(format!("System.Size:<={max}"));
    }
    parts.join(" AND ")
}

fn parse(call: &Call) -> Option<SearchRequest> {
    let root = call.params.str("root")?;
    if !valid_root(root) {
        return None;
    }
    let extension = match call.params.str("extension") {
        None => None,
        Some(text) if (1..=16).contains(&text.len()) && text.chars().all(|c| c.is_ascii_alphanumeric()) => {
            Some(text.to_ascii_lowercase())
        }
        Some(_) => return None,
    };
    let bytes = |key: &str| -> Result<Option<u64>, ()> {
        if !call.params.has(key) {
            return Ok(None);
        }
        call.params.int(key).filter(|n| *n >= 0).map(|n| Some(n as u64)).ok_or(())
    };
    let (min_bytes, max_bytes) = (bytes("min_bytes").ok()?, bytes("max_bytes").ok()?);
    let limit = if call.params.has("limit") {
        let n = call.params.int("limit").filter(|n| (1..=MAX_FILES as i64).contains(n))?;
        n as usize
    } else {
        MAX_FILES
    };
    Some(SearchRequest { root: root.to_string(), extension, min_bytes, max_bytes, limit })
}

pub fn handle(backend: &dyn SearchBackend, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    if call.method != "search.query" {
        return ToolResult::unsupported(dry, "the helper does not implement that method");
    }
    let Some(mut request) = parse(call) else { return schema(dry) };
    let wanted = request.limit;
    request.limit = wanted + 1;
    match backend.query(&request) {
        Ok(mut answer) => {
            let truncated = answer.files.len() > wanted;
            answer.files.truncate(wanted);
            ToolResult::read(
                dry,
                json!({"files": answer.files, "truncated": truncated, "source": "windows-search"}),
                READ_REASON,
            )
        }
        Err(SearchError::Denied(why)) => ToolResult::denied(dry, why),
        Err(SearchError::NotFound) => ToolResult::unsupported(dry, "the folder does not exist"),
        Err(SearchError::Unavailable(why)) => ToolResult::unsupported(dry, why),
    }
}
