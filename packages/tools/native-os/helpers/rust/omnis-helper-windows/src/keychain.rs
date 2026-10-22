//! keychain.get|set|delete|exists on Windows Credential Manager (`CredReadW`, `CredWriteW`,
//! `CredDeleteW`): generic credentials with the target name `<service>:<account>`, persisted for the
//! logon session's user. Secrets travel only in the request and reply JSON and in the API call; no
//! process is spawned and nothing is logged. Services outside the `omnis.` namespace are refused
//! before any API call. Fixture: `OMNIS_KEYCHAIN_FIXTURE=<file>` holds `{"items":[{service,account,secret}]}`.

use std::path::Path;

use omnis_helper_proto::{Call, ToolResult};
use serde_json::{json, Value};

use crate::common::printable;
use crate::host::{Host, SecretError, SecretStore};

pub const METHODS: &[&str] = &["keychain.get", "keychain.set", "keychain.delete", "keychain.exists"];

const NAMESPACE: &str = "omnis.";
const MAX_SERVICE: usize = 128;
const MAX_ACCOUNT: usize = 128;
const MAX_SECRET_BYTES: usize = 16_384;

fn fail(dry: bool, code: omnis_helper_proto::ErrorCode, text: &str) -> ToolResult {
    ToolResult::fail(dry, code, text).with_reason("the request failed before a reversible change was committed")
}

fn unsupported(dry: bool, text: &str) -> ToolResult {
    fail(dry, omnis_helper_proto::ErrorCode::Unsupported, text)
}

fn state(exists: bool) -> Value {
    json!({"exists": exists})
}

/// What a store error says to the caller. Never carries the OS error text, which can name a target.
fn store_error(dry: bool, error: SecretError) -> ToolResult {
    match error {
        SecretError::Unavailable(_) => unsupported(dry, "Windows Credential Manager is not available"),
        SecretError::Locked => fail(dry, omnis_helper_proto::ErrorCode::Denied, "the credential store is locked"),
        SecretError::Failed(_) => unsupported(dry, "Credential Manager refused the request"),
    }
}

pub fn handle(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let p = call.params;
    let Some(service) = p.str("service") else { return unsupported(dry, "service must be a string") };
    // Namespace guard first: nothing below runs, and no API call is made, for a foreign service.
    if !service.starts_with(NAMESPACE) {
        return fail(dry, omnis_helper_proto::ErrorCode::Denied, "the service is outside the omnis. namespace");
    }
    if service.len() > MAX_SERVICE || !printable(service) {
        return unsupported(dry, &format!("service must be printable and at most {MAX_SERVICE} characters"));
    }
    let Some(account) = p.str("account").filter(|a| !a.is_empty() && a.len() <= MAX_ACCOUNT && printable(a)) else {
        return unsupported(dry, &format!("account must be 1-{MAX_ACCOUNT} printable characters"));
    };
    let secret = if call.method == "keychain.set" {
        match p.str("secret").filter(|s| !s.is_empty() && s.len() <= MAX_SECRET_BYTES) {
            Some(s) => Some(s),
            None => {
                return unsupported(
                    dry,
                    &format!("secret must be a non-empty string of at most {MAX_SECRET_BYTES} bytes"),
                )
            }
        }
    } else {
        None
    };
    match omnis_helper_proto::fixture::path(host.env.as_ref(), "keychain") {
        Some(path) => run(&FixtureStore { path: path.as_path() }, call, service, account, secret),
        None => run(&*host.secrets, call, service, account, secret),
    }
}

fn run(store: &dyn SecretStore, call: &Call, service: &str, account: &str, secret: Option<&str>) -> ToolResult {
    let dry = call.dry_run;
    let existed = match store.exists(service, account) {
        Ok(found) => found,
        Err(error) => return store_error(dry, error),
    };
    match call.method {
        "keychain.exists" => ToolResult::ok(dry, state(existed), state(existed), "an existence check changes nothing"),
        "keychain.get" => {
            if !existed {
                return ToolResult::ok(dry, state(false), state(false), "a read changes nothing");
            }
            match store.get(service, account) {
                Err(error) => store_error(dry, error),
                Ok(None) => ToolResult::ok(dry, state(false), state(false), "a read changes nothing"),
                Ok(Some(bytes)) => match String::from_utf8(bytes) {
                    Err(_) => unsupported(dry, "the stored value is not UTF-8 text"),
                    Ok(text) => ToolResult::ok(
                        dry,
                        state(true),
                        json!({"exists": true, "secret": text}),
                        "a read changes nothing",
                    ),
                },
            }
        }
        "keychain.set" => {
            let Some(secret) = secret else { return unsupported(dry, "secret must be a non-empty string") };
            if !dry {
                if let Err(error) = store.set(service, account, secret.as_bytes()) {
                    return store_error(dry, error);
                }
                // Read back the existence only: the secret is never read out to confirm a write.
                match store.exists(service, account) {
                    Ok(true) => {}
                    Ok(false) => {
                        return fail(
                            dry,
                            omnis_helper_proto::ErrorCode::Partial,
                            "Credential Manager did not keep the secret",
                        )
                    }
                    Err(error) => return store_error(dry, error),
                }
            }
            // No undo handle: the previous secret is deliberately never copied out of the store.
            ToolResult::ok(
                dry,
                state(existed),
                state(true),
                "the previous secret is not retained, so a set cannot be undone",
            )
        }
        _ => {
            if existed && !dry {
                match store.delete(service, account) {
                    Err(error) => return store_error(dry, error),
                    Ok(_) => match store.exists(service, account) {
                        Ok(false) => {}
                        Ok(true) => {
                            return fail(
                                dry,
                                omnis_helper_proto::ErrorCode::Partial,
                                "Credential Manager did not delete the secret",
                            )
                        }
                        Err(error) => return store_error(dry, error),
                    },
                }
            }
            ToolResult::ok(
                dry,
                state(existed),
                state(false),
                "the deleted secret is not retained, so a delete cannot be undone",
            )
        }
    }
}

/// The Swift fixture: a JSON file of items, rewritten atomically on every change. No file yet is an empty store.
struct FixtureStore<'a> {
    path: &'a Path,
}

impl FixtureStore<'_> {
    fn load(&self) -> Result<Vec<(String, String, String)>, SecretError> {
        if !self.path.exists() {
            return Ok(Vec::new());
        }
        let value =
            omnis_helper_proto::fixture::read_file(self.path).map_err(|_| SecretError::Failed("fixture".into()))?;
        value["items"]
            .as_array()
            .ok_or_else(|| SecretError::Failed("fixture".into()))?
            .iter()
            .map(|item| {
                Some((
                    item["service"].as_str()?.to_string(),
                    item["account"].as_str()?.to_string(),
                    item["secret"].as_str()?.to_string(),
                ))
            })
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| SecretError::Failed("fixture".into()))
    }

    fn save(&self, items: &[(String, String, String)]) -> Result<(), SecretError> {
        let body = json!({"items": items.iter().map(|(s, a, k)| json!({"service": s, "account": a, "secret": k})).collect::<Vec<_>>()});
        let temp = self.path.with_extension("tmp");
        std::fs::write(&temp, body.to_string())
            .and_then(|_| std::fs::rename(&temp, self.path))
            .map_err(|_| SecretError::Failed("fixture".into()))
    }
}

impl SecretStore for FixtureStore<'_> {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        Ok(self.load()?.into_iter().find(|(s, a, _)| s == service && a == account).map(|(_, _, k)| k.into_bytes()))
    }

    fn exists(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        Ok(self.load()?.iter().any(|(s, a, _)| s == service && a == account))
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), SecretError> {
        let mut items = self.load()?;
        items.retain(|(s, a, _)| !(s == service && a == account));
        items.push((service.to_string(), account.to_string(), String::from_utf8_lossy(secret).into_owned()));
        self.save(&items)
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        let mut items = self.load()?;
        let before = items.len();
        items.retain(|(s, a, _)| !(s == service && a == account));
        self.save(&items)?;
        Ok(items.len() < before)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};
    use omnis_helper_proto::MapEnv;

    fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
        call(&|c: &Call| handle(&t.host, c), method, params, dry)
    }

    const ID: [(&str, &str); 2] = [("service", "omnis.comms.gmail"), ("account", "me@example.com")];

    fn with(extra: &[(&'static str, &'static str)]) -> Vec<(&'static str, &'static str)> {
        let mut all = ID.to_vec();
        all.extend_from_slice(extra);
        all
    }

    #[test]
    fn set_get_exists_delete_round_trip_over_the_credential_store() {
        let t = TestHost::new();
        let secret = "tok-ABCDEF123456";
        let set = go(&t, "keychain.set", &with(&[("secret", secret)]), false);
        assert!(set.ok, "{set:?}");
        assert_eq!((set.before.clone(), set.after.clone()), (json!({"exists": false}), json!({"exists": true})));
        assert!(!set.to_value().to_string().contains(secret), "a set never echoes the secret");
        assert_eq!(go(&t, "keychain.exists", &ID, false).after, json!({"exists": true}));
        let get = go(&t, "keychain.get", &ID, false);
        assert_eq!(get.after, json!({"exists": true, "secret": secret}));
        assert_eq!(get.before, json!({"exists": true}));
        let del = go(&t, "keychain.delete", &ID, false);
        assert_eq!((del.before, del.after), (json!({"exists": true}), json!({"exists": false})));
        assert_eq!(go(&t, "keychain.get", &ID, false).after, json!({"exists": false}));
    }

    #[test]
    fn the_namespace_guard_runs_before_any_store_call() {
        let t = TestHost::new();
        *t.secrets.error.lock().unwrap() = Some("would fail if reached".into());
        let r = go(&t, "keychain.get", &[("service", "login.example.com"), ("account", "a")], false);
        assert_eq!((code(&r), explanation(&r).as_str()), ("E_DENIED", "the service is outside the omnis. namespace"));
        for bad in [[("service", "omnis.x"), ("account", "")], [("service", "omnis.\u{7f}x"), ("account", "a")]] {
            assert_eq!(code(&go(&t, "keychain.exists", &bad, false)), "E_UNSUPPORTED");
        }
        assert_eq!(
            explanation(&go(&t, "keychain.set", &with(&[("secret", "")]), false)),
            "secret must be a non-empty string of at most 16384 bytes"
        );
        assert_eq!(explanation(&go(&t, "keychain.exists", &[("account", "a")], false)), "service must be a string");
    }

    #[test]
    fn a_dry_run_changes_nothing_and_a_delete_of_nothing_is_ok() {
        let t = TestHost::new();
        let dry = go(&t, "keychain.set", &with(&[("secret", "x")]), true);
        assert!(dry.dry_run && dry.ok);
        assert_eq!(go(&t, "keychain.exists", &ID, false).after, json!({"exists": false}));
        let gone = go(&t, "keychain.delete", &ID, false);
        assert!(gone.ok);
        assert_eq!(gone.before, json!({"exists": false}));
    }

    #[test]
    fn store_errors_are_typed_and_never_carry_library_text() {
        let locked = TestHost::new();
        *locked.secrets.locked.lock().unwrap() = true;
        let r = go(&locked, "keychain.get", &ID, false);
        assert_eq!((code(&r), explanation(&r).as_str()), ("E_DENIED", "the credential store is locked"));
        let none = TestHost::new();
        *none.secrets.error.lock().unwrap() = Some("ERROR_NO_SUCH_LOGON_SESSION for omnis.comms.gmail".into());
        let r = go(&none, "keychain.set", &with(&[("secret", "s")]), false);
        assert_eq!(explanation(&r), "Windows Credential Manager is not available");
        assert!(!r.to_value().to_string().contains("LOGON_SESSION"));
    }

    #[test]
    fn the_fixture_is_a_json_file_and_never_the_real_credential_store() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("kc.json");
        let t = TestHost::with_env(MapEnv::default().with("OMNIS_KEYCHAIN_FIXTURE", file.to_str().unwrap()));
        assert_eq!(go(&t, "keychain.exists", &ID, false).after, json!({"exists": false}));
        assert!(go(&t, "keychain.set", &with(&[("secret", "one")]), false).ok);
        assert!(go(&t, "keychain.set", &with(&[("secret", "two")]), false).ok);
        assert_eq!(go(&t, "keychain.get", &ID, false).after["secret"], json!("two"));
        assert!(std::fs::read_to_string(&file).unwrap().contains("\"account\":\"me@example.com\""));
        assert!(go(&t, "keychain.delete", &ID, false).ok);
        assert!(t.secrets.items.lock().unwrap().is_empty());
        std::fs::write(&file, "nope").unwrap();
        assert_eq!(explanation(&go(&t, "keychain.get", &ID, false)), "Credential Manager refused the request");
    }
}
