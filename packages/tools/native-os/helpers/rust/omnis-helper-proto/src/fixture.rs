//! `OMNIS_<GROUP>_FIXTURE=<file>`: a JSON file replaces live reads in tests, the same switch the
//! Swift helper has (`OMNIS_AUDIO_FIXTURE`, `OMNIS_KEYCHAIN_FIXTURE`, ...). The file's shape is
//! each group's own; this module only finds, reads and size-limits it.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::env::Environment;

pub const MAX_FIXTURE_BYTES: u64 = 1_048_576;

/// `OMNIS_AUDIO_FIXTURE` for group `audio`.
pub fn variable(group: &str) -> String {
    format!("OMNIS_{}_FIXTURE", group.to_ascii_uppercase())
}

pub fn path(env: &dyn Environment, group: &str) -> Option<PathBuf> {
    env.var(&variable(group)).filter(|text| !text.is_empty()).map(PathBuf::from)
}

pub fn read_file(path: &Path) -> Result<Value, String> {
    let file = fs::File::open(path).map_err(|_| "fixture could not be read".to_string())?;
    let mut text = String::new();
    file.take(MAX_FIXTURE_BYTES + 1).read_to_string(&mut text).map_err(|_| "fixture could not be read".to_string())?;
    if text.len() as u64 > MAX_FIXTURE_BYTES {
        return Err("fixture is too large".to_string());
    }
    serde_json::from_str(&text).map_err(|_| "fixture is not valid JSON".to_string())
}

/// `Ok(None)` when the variable is unset (use the live backend); `Err` when it is set but unreadable.
pub fn load(env: &dyn Environment, group: &str) -> Result<Option<Value>, String> {
    match path(env, group) {
        None => Ok(None),
        Some(file) => read_file(&file).map(Some).map_err(|why| format!("{group} {why}")),
    }
}
