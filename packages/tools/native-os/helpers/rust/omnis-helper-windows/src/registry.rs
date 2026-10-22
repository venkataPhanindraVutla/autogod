//! registry.set_user_key: registers the browser bridge's native-messaging host. The only thing this
//! method can do is set the default value of two exact keys under HKEY_CURRENT_USER, to the path of
//! the manifest file `com.omnis.bridge.json`. It is not a general registry writer: any other key,
//! hive-qualified form, case variant, or value shape is refused before the registry is touched.
//! `key` is the path under HKCU; `value` is the absolute manifest path (the key's default value).

use std::sync::Mutex;

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::schema;
use crate::host::Host;

pub const METHODS: &[&str] = &["registry.set_user_key"];

/// The only keys this method will write (Chrome and Edge, per-user).
pub const ALLOWED_KEYS: [&str; 2] = [
    "Software\\Google\\Chrome\\NativeMessagingHosts\\com.omnis.bridge",
    "Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.omnis.bridge",
];
const MANIFEST_FILE: &str = "com.omnis.bridge.json";
const MAX_VALUE: usize = 520;

/// HKEY_CURRENT_USER string values, for the allowed keys only (the caller has already checked the key).
pub trait RegistryApi: Send + Sync {
    fn read_default(&self, key: &str) -> Result<Option<String>, String>;
    fn write_default(&self, key: &str, value: &str) -> Result<(), String>;
}

/// An absolute drive-letter path to `com.omnis.bridge.json`, with no control characters, quotes,
/// forward slashes, stream colons or `..` segments. UNC and root-relative paths are refused.
pub fn valid_manifest_path(value: &str) -> bool {
    let bytes = value.as_bytes();
    if value.len() > MAX_VALUE || bytes.len() < 4 {
        return false;
    }
    let drive = bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    if !drive || value.chars().any(|c| c.is_control() || matches!(c, '"' | '/' | '<' | '>' | '|' | '*' | '?')) {
        return false;
    }
    if value[2..].contains(':') {
        return false;
    }
    let segments: Vec<&str> = value[3..].split('\\').collect();
    segments.iter().all(|s| !s.is_empty() && *s != "." && *s != ".." && !s.ends_with(' ') && !s.ends_with('.'))
        && segments.last().is_some_and(|name| *name == MANIFEST_FILE)
}

fn state(value: Option<String>) -> Value {
    match value {
        Some(path) => json!({"exists": true, "value": path}),
        None => json!({"exists": false}),
    }
}

pub fn handle(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let (Some(key), Some(value)) = (call.params.str("key"), call.params.str("value")) else { return schema(dry) };
    // Exact, case-sensitive match against the two keys; nothing else is ever forwarded.
    if !ALLOWED_KEYS.contains(&key) {
        return ToolResult::fail(dry, ErrorCode::Denied, "only the Omnis browser bridge host keys can be set")
            .with_reason("nothing was changed");
    }
    if !valid_manifest_path(value) {
        return ToolResult::fail(
            dry,
            ErrorCode::Denied,
            "the value must be the absolute path of com.omnis.bridge.json on a drive",
        )
        .with_reason("nothing was changed");
    }
    let before = match host.registry.read_default(key) {
        Ok(found) => found,
        Err(_) => {
            return ToolResult::unsupported(dry, "the registry could not be read").with_reason("nothing was changed")
        }
    };
    if !dry {
        if host.registry.write_default(key, value).is_err() {
            return ToolResult::unsupported(dry, "the registry refused the change")
                .with_before(state(before))
                .with_reason("nothing was changed");
        }
        match host.registry.read_default(key) {
            Ok(Some(found)) if found == value => {}
            _ => {
                return ToolResult::fail(dry, ErrorCode::Partial, "the registry did not keep the value")
                    .with_before(state(before))
                    .with_reason("the caller records the undo from the before state")
            }
        }
    }
    ToolResult::ok(
        dry,
        state(before),
        state(Some(value.to_string())),
        "the caller records the undo from the before state",
    )
}

/// A registry that is not there: hosts other than Windows.
pub struct NoRegistry;

impl RegistryApi for NoRegistry {
    fn read_default(&self, _key: &str) -> Result<Option<String>, String> {
        Err("not Windows".to_string())
    }
    fn write_default(&self, _key: &str, _value: &str) -> Result<(), String> {
        Err("not Windows".to_string())
    }
}

/// Scripted registry for tests: every key it was asked to write is recorded.
#[derive(Default)]
pub struct FakeRegistry {
    pub values: Mutex<Vec<(String, String)>>,
    pub fail_write: Mutex<bool>,
    /// A write that is accepted but does not stick.
    pub drop_write: Mutex<bool>,
    pub writes: Mutex<Vec<String>>,
}

impl RegistryApi for FakeRegistry {
    fn read_default(&self, key: &str) -> Result<Option<String>, String> {
        Ok(self.values.lock().unwrap().iter().find(|(k, _)| k == key).map(|(_, v)| v.clone()))
    }
    fn write_default(&self, key: &str, value: &str) -> Result<(), String> {
        if *self.fail_write.lock().unwrap() {
            return Err("denied".to_string());
        }
        self.writes.lock().unwrap().push(key.to_string());
        if *self.drop_write.lock().unwrap() {
            return Ok(());
        }
        let mut values = self.values.lock().unwrap();
        values.retain(|(k, _)| k != key);
        values.push((key.to_string(), value.to_string()));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};

    const CHROME: &str = ALLOWED_KEYS[0];
    const EDGE: &str = ALLOWED_KEYS[1];
    const FILE: &str = "C:\\Users\\me\\AppData\\Local\\Omnis\\com.omnis.bridge.json";

    fn go(t: &TestHost, params: &[(&str, &str)], dry: bool) -> ToolResult {
        call(&|c: &Call| handle(&t.host, c), "registry.set_user_key", params, dry)
    }

    #[test]
    fn sets_the_chrome_and_edge_keys_and_reads_them_back() {
        let t = TestHost::new();
        for key in [CHROME, EDGE] {
            let r = go(&t, &[("key", key), ("value", FILE)], false);
            assert!(r.ok, "{r:?}");
            assert_eq!(
                (r.before.clone(), r.after.clone()),
                (json!({"exists": false}), json!({"exists": true, "value": FILE}))
            );
        }
        assert_eq!(t.registry.writes.lock().unwrap().as_slice(), [CHROME, EDGE]);
        // A second set reports the previous value.
        let again = go(&t, &[("key", CHROME), ("value", "D:\\x\\com.omnis.bridge.json")], false);
        assert_eq!(again.before, json!({"exists": true, "value": FILE}));
    }

    #[test]
    fn any_other_key_is_refused_before_the_registry_is_touched() {
        let t = TestHost::new();
        for key in [
            "Software\\Microsoft\\Windows\\CurrentVersion\\Run",
            "Software\\Google\\Chrome\\NativeMessagingHosts\\com.other.host",
            "software\\google\\chrome\\nativemessaginghosts\\com.omnis.bridge",
            "HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.omnis.bridge",
            "Software\\Google\\Chrome\\NativeMessagingHosts\\com.omnis.bridge\\sub",
            "Software\\Google\\Chrome\\NativeMessagingHosts\\com.omnis.bridge ",
            "SOFTWARE\\Classes\\ms-settings\\shell\\open\\command",
            "",
        ] {
            let r = go(&t, &[("key", key), ("value", FILE)], false);
            assert_eq!(code(&r), "E_DENIED", "{key}");
        }
        assert!(t.registry.writes.lock().unwrap().is_empty());
        assert!(t.registry.values.lock().unwrap().is_empty());
    }

    #[test]
    fn only_a_drive_path_to_the_manifest_file_is_a_valid_value() {
        let t = TestHost::new();
        for value in [
            "calc.exe",
            "C:\\Windows\\System32\\cmd.exe",
            "\\\\server\\share\\com.omnis.bridge.json",
            "\\Users\\x\\com.omnis.bridge.json",
            "C:/Users/x/com.omnis.bridge.json",
            "C:\\Users\\..\\Windows\\com.omnis.bridge.json",
            "C:\\Users\\x\\com.omnis.bridge.json\u{0}.exe",
            "\"C:\\Users\\x\\com.omnis.bridge.json\"",
            "C:\\Users\\x\\other.json",
            "C:\\Users\\x\\com.omnis.bridge.json:stream",
            "C:\\com.omnis.bridge.json ",
            "",
        ] {
            let r = go(&t, &[("key", CHROME), ("value", value)], false);
            assert_eq!(code(&r), "E_DENIED", "{value:?}");
        }
        assert!(t.registry.writes.lock().unwrap().is_empty());
        assert!(valid_manifest_path("C:\\com.omnis.bridge.json"));
        assert!(!valid_manifest_path(&format!("C:\\{}\\com.omnis.bridge.json", "a".repeat(600))));
    }

    #[test]
    fn a_dry_run_writes_nothing_and_failures_are_typed() {
        let t = TestHost::new();
        let dry = go(&t, &[("key", EDGE), ("value", FILE)], true);
        assert!(dry.ok && dry.dry_run);
        assert!(t.registry.writes.lock().unwrap().is_empty());
        *t.registry.fail_write.lock().unwrap() = true;
        let denied = go(&t, &[("key", EDGE), ("value", FILE)], false);
        assert_eq!(explanation(&denied), "the registry refused the change");
        *t.registry.fail_write.lock().unwrap() = false;
        *t.registry.drop_write.lock().unwrap() = true;
        assert_eq!(code(&go(&t, &[("key", EDGE), ("value", FILE)], false)), "E_PARTIAL");
        assert_eq!(explanation(&go(&t, &[("key", EDGE)], false)), "arguments do not match the schema");
    }
}
