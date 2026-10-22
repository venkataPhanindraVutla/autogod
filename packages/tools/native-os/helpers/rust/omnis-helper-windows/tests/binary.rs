//! The helper's wire loop (`serve`, the same one the binary runs over stdin and stdout) against a
//! test host: the wire format, the capability list, fixtures, and the guarantee that a secret never
//! shows up in a reply. The binary itself is not spawned: it is built on request (see Cargo.toml).

use std::io::Cursor;
use std::sync::Arc;

use omnis_helper_proto::contract::{parse_helper_line, Parsed};
use omnis_helper_proto::{serve, Bridge, ErrorCode, MapEnv};
use omnis_helper_windows::build_bridge;
use omnis_helper_windows::testing::TestHost;
use serde_json::{json, Value};

/// The helper's wire loop over in-memory pipes: the same `serve` the binary runs on stdin and stdout.
struct Helper {
    bridge: Bridge,
    next: u32,
}

impl Helper {
    fn start(env: &[(&str, &str)]) -> Helper {
        let mut map = MapEnv::default();
        for (key, value) in env {
            map = map.with(key, value);
        }
        Helper { bridge: build_bridge(Arc::new(TestHost::with_env(map).host)), next: 0 }
    }

    fn raw(&mut self, line: &str) -> String {
        let mut output = Vec::new();
        serve(&self.bridge, Cursor::new(format!("{line}\n")), &mut output).unwrap();
        String::from_utf8(output).unwrap().trim_end().to_string()
    }

    fn call(&mut self, method: &str, params: Value) -> Parsed {
        self.next += 1;
        let id = format!("t{}", self.next);
        let reply = self.raw(&json!({"id": id, "method": method, "params": params}).to_string());
        parse_helper_line(&reply, &id).unwrap_or_else(|why| panic!("{why}: {reply}"))
    }
}

#[test]
fn capabilities_list_is_sorted_and_names_only_what_is_implemented() {
    let mut helper = Helper::start(&[]);
    let reply = helper.call("helper.capabilities", json!({}));
    let methods: Vec<String> =
        reply.after["methods"].as_array().unwrap().iter().map(|m| m.as_str().unwrap().to_string()).collect();
    let mut sorted = methods.clone();
    sorted.sort();
    assert_eq!(methods, sorted);
    assert!(methods.contains(&"audio.apps.set_volume".to_string()));
    assert!(methods.contains(&"proc.kill_tree".to_string()));
    assert!(!methods.iter().any(|m| m.starts_with("input.") || m.starts_with("gui.")));
    let unknown = helper.call("gui.ax.click", json!({}));
    assert_eq!(unknown.error, Some((ErrorCode::Unsupported, "the helper does not implement that method".to_string())));
}

#[test]
fn malformed_input_gets_a_typed_reply_and_the_process_keeps_serving() {
    let mut helper = Helper::start(&[]);
    for (line, text) in [
        ("{broken sk-leak", "request is not valid JSON"),
        ("[]", "request must be a JSON object"),
        (r#"{"id":"x"}"#, "request is missing a method"),
    ] {
        let reply = helper.raw(line);
        assert!(reply.contains(text), "{reply}");
        assert!(!reply.contains("sk-leak"));
    }
    assert!(helper.call("permissions.probe", json!({})).ok);
}

#[test]
fn keychain_over_a_fixture_never_echoes_the_secret_on_set_and_enforces_the_namespace() {
    let dir = std::env::temp_dir().join(format!("omnis-win-helper-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("keychain.json");
    let _ = std::fs::remove_file(&file);
    let mut helper = Helper::start(&[("OMNIS_KEYCHAIN_FIXTURE", file.to_str().unwrap())]);
    let id = json!({"service": "omnis.test", "account": "me"});
    let set = helper.call("keychain.set", json!({"service": "omnis.test", "account": "me", "secret": "tok-123456"}));
    assert!(set.ok);
    assert!(!format!("{set:?}").contains("tok-123456"));
    assert_eq!(helper.call("keychain.get", id.clone()).after, json!({"exists": true, "secret": "tok-123456"}));
    let foreign = helper.call("keychain.get", json!({"service": "login.example.com", "account": "me"}));
    assert_eq!(foreign.error.map(|(code, _)| code), Some(ErrorCode::Denied));
    assert!(helper.call("keychain.delete", id).ok);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_live_backends_say_so_instead_of_faking_a_result() {
    let mut helper = Helper::start(&[]);
    let volume = helper.call("audio.read_output", json!({}));
    assert!(!volume.ok);
    assert_eq!(volume.error.map(|(code, _)| code), Some(ErrorCode::Unsupported));
    let power = helper.call("power.battery", json!({}));
    assert_eq!(power.error.map(|(code, _)| code), Some(ErrorCode::Unsupported));
    let calendar = helper.call("utilities.calendar.query", json!({}));
    assert!(calendar.error.unwrap().1.starts_with("Windows has no system calendar store"));
}

#[test]
fn a_fixture_drives_the_audio_group_end_to_end() {
    let dir = std::env::temp_dir().join(format!("omnis-win-helper-audio-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("audio.json");
    std::fs::write(
        &file,
        r#"{"volume":30,"muted":false,"input_gain":50,"inputs":[{"id":"m","name":"Mic"}],"outputs":[{"id":"s","name":"Spk"}],"input_id":"m","output_id":"s","apps":[{"id":"a1","name":"chrome","pid":9,"volume":100}]}"#,
    )
    .unwrap();
    let mut helper = Helper::start(&[("OMNIS_AUDIO_FIXTURE", file.to_str().unwrap())]);
    let write = helper.call("audio.write_output", json!({"volume": "55", "muted": "true"}));
    assert!(write.ok);
    assert_eq!(write.after, json!({"volume": 55, "muted": true}));
    let apps = helper.call("audio.apps.set_volume", json!({"app": "chrome", "volume": "20"}));
    assert_eq!(apps.after[0]["volume"], json!(20));
    let _ = std::fs::remove_dir_all(&dir);
}
