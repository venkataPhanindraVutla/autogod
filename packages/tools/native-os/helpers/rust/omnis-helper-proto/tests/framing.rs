//! Parity with `native-os/server/src/bridge.test.ts` and the Swift `Tests/BridgeTests.swift`: the
//! same requests, the same replies, validated by the Rust port of the server's `parseHelperLine`.

use std::io::Cursor;

use omnis_helper_proto::contract::{parse_helper_line, Parsed};
use omnis_helper_proto::{
    serve, Bridge, Call, Dispatcher, ErrorCode, MapEnv, ToolResult, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES,
};
use serde_json::{json, Value};

fn states() -> Value {
    json!({
        "accessibility": "granted",
        "screen_recording": "denied",
        "microphone": "not_determined",
        "automation": "restricted",
    })
}

/// The Swift permissions pair, driven by a fixed fixture, standing in for a real group.
fn bridge() -> Bridge {
    let mut dispatcher = Dispatcher::new();
    dispatcher.register(
        "permissions.probe",
        Box::new(|call: &Call| {
            ToolResult::ok(call.dry_run, Value::Null, states(), "a permission probe changes nothing")
        }),
    );
    dispatcher.register(
        "permissions.require",
        Box::new(|call: &Call| {
            let Some(name) = call.params.str("permission") else {
                return ToolResult::unsupported(
                    call.dry_run,
                    "permission must be one of accessibility, screen_recording, microphone, automation",
                );
            };
            let Some(state) = states().get(name).and_then(Value::as_str).map(str::to_string) else {
                return ToolResult::unsupported(
                    call.dry_run,
                    "permission must be one of accessibility, screen_recording, microphone, automation",
                );
            };
            let snapshot = json!({"permission": name, "state": state});
            if state == "granted" {
                return ToolResult::ok(call.dry_run, snapshot.clone(), snapshot, "a permission check changes nothing");
            }
            let label = if name == "screen_recording" { "Screen Recording".to_string() } else { name.to_string() };
            ToolResult::denied(call.dry_run, format!("{label} is {state}")).with_before(snapshot)
        }),
    );
    Bridge::new(dispatcher)
}

fn request(id: &str, method: &str, params: Value, dry_run: Option<bool>) -> String {
    let mut body = json!({"id": id, "method": method});
    if !params.is_null() {
        body["params"] = params;
    }
    if let Some(flag) = dry_run {
        body["dry_run"] = json!(flag);
    }
    body.to_string()
}

fn call(bridge: &Bridge, id: &str, method: &str, params: Value, dry_run: Option<bool>) -> Parsed {
    let line = bridge.handle_line(&request(id, method, params, dry_run)).expect("a reply");
    parse_helper_line(&line, id).expect("reply matches the contract")
}

#[test]
fn probe_reports_each_permission_state() {
    let result = call(&bridge(), "probe", "permissions.probe", Value::Null, None);
    assert!(result.ok);
    assert!(result.error.is_none());
    assert_eq!(result.after, states());
    assert_eq!(result.undo_handle, None);
    assert_eq!(result.undo_unavailable_reason.as_deref(), Some("a permission probe changes nothing"));
}

#[test]
fn bridge_round_trip() {
    let bridge = bridge();
    let probe = call(&bridge, "round-1", "permissions.probe", Value::Null, Some(true));
    let allow = call(&bridge, "round-2", "permissions.require", json!({"permission": "accessibility"}), None);
    assert!(probe.dry_run);
    assert_eq!(probe.after, states());
    assert!(allow.ok);
    assert_eq!(allow.after, json!({"permission": "accessibility", "state": "granted"}));
}

#[test]
fn a_denied_permission_returns_a_typed_error_and_does_not_echo_params() {
    let result = call(
        &bridge(),
        "deny",
        "permissions.require",
        json!({"permission": "screen_recording", "note": "sk-shouldnotleak"}),
        None,
    );
    assert!(!result.ok);
    assert_eq!(result.error, Some((ErrorCode::Denied, "Screen Recording is denied".to_string())));
    assert_eq!(result.before, json!({"permission": "screen_recording", "state": "denied"}));
    assert_eq!(result.after, Value::Null);
    assert!(!format!("{result:?}").contains("sk-shouldnotleak"));
}

fn rejected(line: &str, id: Option<&str>) -> (Parsed, Value) {
    let reply = bridge().handle_line(line).expect("a reply");
    let value: Value = serde_json::from_str(&reply).unwrap();
    let expected = value["id"].as_str().map(str::to_string);
    assert_eq!(expected.as_deref(), id);
    let parsed = parse_helper_line(&reply, id.unwrap_or("")).unwrap_or_else(|_| {
        // A null id cannot satisfy the id check; validate the result alone.
        omnis_helper_proto::contract::parse_tool_result(value.get("result")).expect("result matches the contract")
    });
    (parsed, value)
}

fn explanation(parsed: &Parsed) -> &str {
    parsed.error.as_ref().map(|(_, text)| text.as_str()).unwrap()
}

#[test]
fn malformed_requests_are_unsupported_and_never_echo_the_body() {
    let (parsed, _) = rejected("{not json sk-leak", None);
    assert_eq!(parsed.error.as_ref().unwrap().0, ErrorCode::Unsupported);
    assert_eq!(explanation(&parsed), "request is not valid JSON");
    let (parsed, _) = rejected("[1,2]", None);
    assert_eq!(explanation(&parsed), "request must be a JSON object");
    let (parsed, _) = rejected(r#"{"id":5,"method":"x"}"#, None);
    assert_eq!(explanation(&parsed), "request id must be a string");
    let (parsed, _) = rejected(&format!(r#"{{"id":"{}","method":"x"}}"#, "a".repeat(129)), None);
    assert_eq!(explanation(&parsed), "request id must be a string");
    let (parsed, _) = rejected(r#"{"id":"a","method":"x","dry_run":"yes"}"#, Some("a"));
    assert_eq!(explanation(&parsed), "dry_run must be a boolean");
    let (parsed, _) = rejected(r#"{"id":"a"}"#, Some("a"));
    assert_eq!(explanation(&parsed), "request is missing a method");
    let (parsed, _) = rejected(r#"{"id":"a","method":"x","params":[1]}"#, Some("a"));
    assert_eq!(explanation(&parsed), "params must be an object");
}

#[test]
fn an_unknown_method_is_unsupported_and_keeps_dry_run() {
    let result = call(&bridge(), "u", "nothing.here", Value::Null, Some(true));
    assert!(!result.ok && result.dry_run);
    assert_eq!(result.error, Some((ErrorCode::Unsupported, "the helper does not implement that method".to_string())));
}

#[test]
fn capabilities_lists_exactly_the_registered_methods() {
    let result = call(&bridge(), "c", "helper.capabilities", Value::Null, None);
    assert_eq!(result.after, json!({"methods": ["helper.capabilities", "permissions.probe", "permissions.require"]}));
}

#[test]
fn a_request_without_an_id_gets_a_null_id_reply() {
    let reply = bridge().handle_line(r#"{"method":"permissions.probe"}"#).unwrap();
    let value: Value = serde_json::from_str(&reply).unwrap();
    assert_eq!(value["id"], Value::Null);
    assert_eq!(value["result"]["ok"], json!(true));
}

#[test]
fn blank_lines_are_ignored() {
    assert!(bridge().handle_line("").is_none());
    assert!(bridge().handle_line("  \t\r").is_none());
}

fn run(input: Vec<u8>) -> Vec<String> {
    let mut output = Vec::new();
    serve(&bridge(), Cursor::new(input), &mut output).unwrap();
    String::from_utf8(output).unwrap().lines().map(str::to_string).collect()
}

#[test]
fn serve_frames_lines_handles_crlf_and_a_final_line_without_newline() {
    let mut input = Vec::new();
    input.extend_from_slice(request("1", "permissions.probe", Value::Null, None).as_bytes());
    input.extend_from_slice(b"\r\n\n");
    input.extend_from_slice(request("2", "permissions.probe", Value::Null, None).as_bytes());
    let replies = run(input);
    assert_eq!(replies.len(), 2);
    assert!(parse_helper_line(&replies[0], "1").unwrap().ok);
    assert!(parse_helper_line(&replies[1], "2").unwrap().ok);
}

#[test]
fn invalid_utf8_is_a_malformed_request() {
    let replies = run(b"\xff\xfe\n".to_vec());
    assert_eq!(replies.len(), 1);
    assert!(replies[0].contains("request is not valid JSON"));
}

#[test]
fn an_oversized_request_is_refused_once_and_the_next_line_still_works() {
    let mut input = vec![b'a'; MAX_REQUEST_BYTES + 10];
    input.push(b'\n');
    input.extend_from_slice(request("after", "permissions.probe", Value::Null, None).as_bytes());
    input.push(b'\n');
    let replies = run(input);
    assert_eq!(replies.len(), 2);
    assert!(replies[0].contains("request is too large"));
    assert!(parse_helper_line(&replies[1], "after").unwrap().ok);
}

#[test]
fn a_reply_over_the_two_megabyte_cap_becomes_an_error_for_the_same_id() {
    let mut dispatcher = Dispatcher::new();
    dispatcher.register(
        "big.read",
        Box::new(|call: &Call| {
            ToolResult::read(
                call.dry_run,
                json!({"blob": "x".repeat(MAX_RESPONSE_BYTES + 1)}),
                "a read changes nothing",
            )
        }),
    );
    let bridge = Bridge::new(dispatcher);
    let line = bridge.handle_line(&request("big", "big.read", Value::Null, None)).unwrap();
    assert!(line.len() < 1000);
    let parsed = parse_helper_line(&line, "big").unwrap();
    assert_eq!(parsed.error, Some((ErrorCode::Unsupported, "response is too large".to_string())));
}

#[test]
fn a_panicking_handler_does_not_take_the_helper_down() {
    let mut dispatcher = Dispatcher::new();
    dispatcher.register("boom", Box::new(|_: &Call| panic!("secret sk-leak")));
    let bridge = Bridge::new(dispatcher);
    let line = bridge.handle_line(&request("b", "boom", Value::Null, None)).unwrap();
    assert!(!line.contains("sk-leak"));
    assert!(!parse_helper_line(&line, "b").unwrap().ok);
}

#[test]
fn the_reply_validator_rejects_what_the_server_rejects() {
    let good = r#"{"id":"a","result":{"ok":true,"dry_run":false,"before":null,"after":null,"undo_handle":null,"undo_unavailable_reason":"x"}}"#;
    assert!(parse_helper_line(good, "a").is_ok());
    for bad in [
        r#"{"id":"a","result":{"ok":true,"dry_run":false,"before":null,"after":null,"undo_handle":null}}"#,
        r#"{"id":"a","result":{"ok":true,"dry_run":false,"before":null,"after":null,"undo_handle":"h","undo_unavailable_reason":"x"}}"#,
        r#"{"id":"a","result":{"ok":false,"dry_run":false,"before":null,"after":null,"undo_handle":null,"undo_unavailable_reason":"x"}}"#,
        r#"{"id":"a","result":{"ok":false,"dry_run":false,"before":null,"after":null,"undo_handle":null,"undo_unavailable_reason":"x","error":{"code":"E_OTHER","explanation":"x"}}}"#,
        r#"{"id":"b","result":{"ok":true,"dry_run":false,"before":null,"after":null,"undo_handle":null,"undo_unavailable_reason":"x"}}"#,
    ] {
        assert!(parse_helper_line(bad, "a").is_err(), "{bad}");
    }
}

#[test]
fn fixture_loading_follows_the_group_variable() {
    use omnis_helper_proto::fixture;
    let dir = std::env::temp_dir().join(format!("omnis-proto-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("audio.json");
    std::fs::write(&file, r#"{"volume":40}"#).unwrap();
    assert_eq!(fixture::variable("audio"), "OMNIS_AUDIO_FIXTURE");
    assert_eq!(fixture::load(&MapEnv::default(), "audio"), Ok(None));
    let env = MapEnv::default().with("OMNIS_AUDIO_FIXTURE", file.to_str().unwrap());
    assert_eq!(fixture::load(&env, "audio"), Ok(Some(json!({"volume": 40}))));
    let missing = MapEnv::default().with("OMNIS_AUDIO_FIXTURE", dir.join("none.json").to_str().unwrap());
    assert_eq!(fixture::load(&missing, "audio"), Err("audio fixture could not be read".to_string()));
    std::fs::write(&file, "nope").unwrap();
    assert_eq!(fixture::load(&env, "audio"), Err("audio fixture is not valid JSON".to_string()));
    std::fs::remove_dir_all(&dir).unwrap();
}
