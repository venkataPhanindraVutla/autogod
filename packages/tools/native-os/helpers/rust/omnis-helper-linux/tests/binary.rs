//! The built binary over its real stdin/stdout: the wire format, the capability list, and the
//! `--pty` framing. No live system is needed, so this runs on any Unix (macOS included).

mod support;

use std::collections::BTreeSet;

use omnis_helper_linux::{apps, audio, connectivity, display, keychain, permissions, power, process, utilities};
use omnis_helper_proto::ErrorCode;
use serde_json::json;
use support::{explanation, Helper};

fn fixture(dir: &tempfile::TempDir, name: &str, body: &str) -> String {
    let path = dir.path().join(name);
    std::fs::write(&path, body).unwrap();
    path.to_str().unwrap().to_string()
}

#[test]
fn the_bridge_cases_of_the_typescript_suite_pass_against_the_binary() {
    let dir = tempfile::tempdir().unwrap();
    let states = r#"{"accessibility":"granted","screen_recording":"denied","microphone":"not_determined","automation":"restricted"}"#;
    let file = fixture(&dir, "perm.json", states);
    let mut helper = Helper::start(&[("OMNIS_PERMISSION_FIXTURE", &file)]);
    let probe = helper.call("permissions.probe", json!({}));
    assert!(probe.ok);
    assert_eq!(probe.after, serde_json::from_str::<serde_json::Value>(states).unwrap());
    assert_eq!(probe.undo_unavailable_reason.as_deref(), Some("a permission probe changes nothing"));
    let dry = helper.call_with("permissions.probe", json!({}), Some(true));
    assert!(dry.dry_run);
    let allow = helper.call("permissions.require", json!({"permission": "accessibility"}));
    assert_eq!(allow.after, json!({"permission": "accessibility", "state": "granted"}));
    let denied =
        helper.call("permissions.require", json!({"permission": "screen_recording", "note": "sk-shouldnotleak"}));
    assert_eq!(denied.error, Some((ErrorCode::Denied, "Screen Recording is denied".to_string())));
    assert_eq!(denied.before, json!({"permission": "screen_recording", "state": "denied"}));
    assert!(!format!("{denied:?}").contains("sk-shouldnotleak"));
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
    let unknown = helper.call("nothing.here", json!({}));
    assert_eq!(explanation(&unknown), "the helper does not implement that method");
    assert!(helper.call("permissions.probe", json!({})).ok);
}

#[test]
fn capabilities_list_exactly_what_the_group_modules_register() {
    let mut expected: BTreeSet<String> = BTreeSet::from(["helper.capabilities".to_string()]);
    for group in [
        audio::METHODS,
        display::METHODS,
        connectivity::METHODS,
        power::METHODS,
        apps::METHODS,
        utilities::METHODS,
        keychain::METHODS,
        permissions::METHODS,
        process::METHODS,
    ] {
        for method in group {
            assert!(expected.insert((*method).to_string()), "{method} has two owners");
        }
    }
    let mut helper = Helper::start(&[]);
    let result = helper.call("helper.capabilities", json!({}));
    let listed: BTreeSet<String> =
        result.after["methods"].as_array().unwrap().iter().map(|m| m.as_str().unwrap().to_string()).collect();
    assert_eq!(listed, expected);
    // The Swift helper's method names are all there, plus the ADR-0010 additions.
    for name in [
        "audio.apps.list",
        "audio.apps.set_volume",
        "proc.list",
        "proc.listeners",
        "proc.kill_tree",
        "keychain.get",
        "permissions.probe",
        "power.transition",
        "windows.focus",
        "storage.eject",
    ] {
        assert!(listed.contains(name), "{name}");
    }
    assert!(!listed.contains("gui.ax.find"), "no method is advertised that the Linux helper cannot serve");
    assert!(!listed.contains("daemon.halt"));
}

#[test]
fn every_advertised_method_is_wired_to_a_handler() {
    // Empty params never reach a destructive path: they are schema errors or harmless reads.
    // The only forbidden answer is the dispatcher's "unknown method".
    let dir = tempfile::tempdir().unwrap();
    let empty = fixture(&dir, "empty-kc.json", r#"{"items":[]}"#);
    let mut helper = Helper::start(&[("OMNIS_KEYCHAIN_FIXTURE", &empty), ("HOME", dir.path().to_str().unwrap())]);
    let listed = helper.call("helper.capabilities", json!({}));
    for method in listed.after["methods"].as_array().unwrap() {
        let method = method.as_str().unwrap();
        if method == "helper.capabilities" {
            continue;
        }
        let result = helper.call_with(method, json!({}), Some(true));
        assert_ne!(explanation(&result), "the helper does not implement that method", "{method}");
    }
}

#[cfg(unix)]
mod pty {
    use std::process::Command;

    use super::support::BINARY;

    /// Runs `helper --pty -- <args>` under sh with fd 3 and fd 2 captured in files, like the executor's pipes.
    fn run(inner: &str) -> (i32, String, String, String) {
        let dir = tempfile::tempdir().unwrap();
        let p = |name: &str| dir.path().join(name).to_str().unwrap().to_string();
        let script = format!(
            "'{BINARY}' --pty -- /bin/sh -c '{inner}' 3>'{pid}' 2>'{err}' >'{out}'; echo $? >'{code}'",
            pid = p("pid"),
            err = p("err"),
            out = p("out"),
            code = p("code"),
        );
        let status = Command::new("/bin/sh").args(["-c", &script]).status().unwrap();
        assert!(status.success());
        let read = |name: &str| std::fs::read_to_string(dir.path().join(name)).unwrap_or_default();
        (read("code").trim().parse().unwrap(), read("out"), read("err"), read("pid"))
    }

    #[test]
    fn stdout_goes_through_the_pty_stderr_stays_separate_and_the_pid_is_on_fd_3() {
        let (code, out, err, pid) = run("echo to-out; echo to-err >&2; exit 3");
        assert_eq!(code, 3);
        assert_eq!(out, "to-out\r\n");
        assert_eq!(err, "to-err\n");
        assert!(pid.trim().parse::<u32>().unwrap() > 1);
    }

    #[test]
    fn a_missing_program_exits_127() {
        let dir = tempfile::tempdir().unwrap();
        let status = Command::new(BINARY)
            .args(["--pty", "--", "/nonexistent/prog"])
            .stdin(std::process::Stdio::null())
            .current_dir(dir.path())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(127));
    }
}
