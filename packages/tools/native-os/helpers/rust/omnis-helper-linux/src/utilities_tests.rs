use super::*;
use crate::testing::{call, code, explanation, TestHost};
use omnis_helper_proto::{CommandOutput, MapEnv};

fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
    let util = Utilities::default();
    call(&|c: &Call| util.handle(&t.host, c), method, params, dry)
}

fn x11() -> TestHost {
    TestHost::with_env(MapEnv::default().with("DISPLAY", ":0"))
}

const XCLIP_OUT: &str = "xclip -selection clipboard -o";
const XCLIP_TYPES: &str = "xclip -selection clipboard -t TARGETS -o";

#[test]
fn the_calendar_methods_are_unsupported_with_the_documented_reason() {
    let t = TestHost::new();
    for method in [
        "utilities.calendar.query",
        "utilities.calendar.create",
        "utilities.calendar.update",
        "utilities.calendar.remove",
    ] {
        let r = go(&t, method, &[("store", "event")], false);
        assert_eq!((code(&r), explanation(&r).as_str()), ("E_UNSUPPORTED", CALENDAR));
    }
}

#[test]
fn clipboard_read_uses_xclip_on_x11_and_reports_types() {
    let t = x11();
    t.runner.on_ok(XCLIP_OUT, "hello world");
    t.runner.on_ok(XCLIP_TYPES, "TARGETS\nUTF8_STRING\ntext/plain\n");
    let r = go(&t, "utilities.clipboard.read", &[], false);
    assert_eq!(
        r.after,
        json!({"types": "TARGETS,UTF8_STRING,text/plain", "concealed": false, "source_bundle_id": "", "text": "hello world", "byte_length": 11})
    );
    assert!(!t.runner.argv_calls().iter().any(|c| c.starts_with("wl-")));
}

#[test]
fn clipboard_read_prefers_wl_paste_on_wayland_and_an_empty_clipboard_is_empty_text() {
    let t = TestHost::with_env(MapEnv::default().with("WAYLAND_DISPLAY", "wayland-0"));
    t.runner.on("wl-paste --no-newline", Ok(CommandOutput::failed(1, "Nothing is copied")));
    t.runner.on_ok("wl-paste --list-types", "");
    let r = go(&t, "utilities.clipboard.read", &[], false);
    assert_eq!((r.after["text"].clone(), r.after["byte_length"].clone()), (json!(""), json!(0)));
    assert_eq!(
        explanation(&go(&TestHost::new(), "utilities.clipboard.read", &[], false)),
        "no clipboard tool is available (install wl-clipboard on Wayland or xclip on X11)"
    );
}

#[test]
fn a_password_manager_marker_hides_the_text() {
    let t = x11();
    t.runner.on_ok(XCLIP_OUT, "hunter2");
    t.runner.on_ok(XCLIP_TYPES, "UTF8_STRING\nx-kde-passwordManagerHint\n");
    let r = go(&t, "utilities.clipboard.read", &[], false);
    assert_eq!(
        (r.after["concealed"].clone(), r.after["text"].clone(), r.after["byte_length"].clone()),
        (json!(true), json!(""), json!(0))
    );
    assert!(!r.to_value().to_string().contains("hunter2"));
}

#[test]
fn clipboard_write_sends_the_text_on_stdin_only_and_reads_it_back() {
    let t = x11();
    t.runner.on_ok(XCLIP_OUT, "old");
    t.runner.on_ok(XCLIP_OUT, "s3cret value");
    t.runner.on_ok(XCLIP_TYPES, "UTF8_STRING\n");
    t.runner.on_ok("xclip -selection clipboard -i", "");
    let r = go(&t, "utilities.clipboard.write", &[("text", "s3cret value")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before, json!({"concealed": false, "byte_length": 3}));
    assert_eq!(r.after["text"], json!("s3cret value"));
    assert!(!t.runner.argv_contains("s3cret"));
    assert_eq!(t.runner.stdin_of("xclip"), vec![b"s3cret value".to_vec()]);
    let dry = go(&t, "utilities.clipboard.write", &[("text", "x")], true);
    assert_eq!(dry.after, json!({"byte_length": 1}));
    let stuck = x11();
    stuck.runner.on_ok(XCLIP_OUT, "old");
    stuck.runner.on_ok(XCLIP_TYPES, "UTF8_STRING\n");
    stuck.runner.on_ok("xclip -selection clipboard -i", "");
    assert_eq!(code(&go(&stuck, "utilities.clipboard.write", &[("text", "new")], false)), "E_PARTIAL");
    assert_eq!(explanation(&go(&x11(), "utilities.clipboard.write", &[], false)), "arguments do not match the schema");
}

#[test]
fn clipboard_write_falls_back_to_the_other_tool() {
    let t = TestHost::with_env(MapEnv::default().with("WAYLAND_DISPLAY", "w"));
    // wl-copy is not installed; xclip carries the write, and the read-back also falls through to xclip.
    t.runner.on_ok(XCLIP_OUT, "old");
    t.runner.on_ok(XCLIP_OUT, "fresh");
    t.runner.on_ok(XCLIP_TYPES, "UTF8_STRING\n");
    t.runner.on_ok("xclip -selection clipboard -i", "");
    assert!(go(&t, "utilities.clipboard.write", &[("text", "fresh")], false).ok);
}

#[test]
fn notifications_go_over_the_session_bus_and_are_listed() {
    let t = TestHost::new();
    let util = Utilities::default();
    let run = |m: &str, p: &[(&str, &str)], dry: bool| call(&|c: &Call| util.handle(&t.host, c), m, p, dry);
    let r = run("utilities.notify.post", &[("title", "Build done"), ("body", "ok")], false);
    assert_eq!(r.after, json!({"delivered": true}));
    assert_eq!(*t.session.sent.lock().unwrap(), vec![("Build done".to_string(), "ok".to_string())]);
    assert_eq!(
        run("utilities.notify.list", &[], false).after,
        json!({"items": [{"id": "n-1", "title": "Build done"}]})
    );
    assert_eq!(
        run("utilities.notify.post", &[("title", "x"), ("body", "")], true).after,
        json!({"delivered": false, "planned": "post"})
    );
    assert_eq!(t.session.sent.lock().unwrap().len(), 1);
    assert_eq!(
        explanation(&run("utilities.notify.post", &[("title", ""), ("body", "b")], false)),
        "arguments do not match the schema"
    );
    *t.session.fail.lock().unwrap() = true;
    assert_eq!(
        explanation(&run("utilities.notify.post", &[("title", "a"), ("body", "b")], false)),
        "the notification could not be posted"
    );
}

#[test]
fn do_not_disturb_maps_to_gnome_banners_and_reads_back() {
    let t = TestHost::new();
    let get = "gsettings get org.gnome.desktop.notifications show-banners";
    t.runner.on_ok(get, "true\n");
    t.runner.on_ok(get, "false\n");
    t.runner.on_ok("gsettings set org.gnome.desktop.notifications show-banners false", "");
    let r = go(&t, "utilities.notify.focus", &[("enabled", "true"), ("shortcut", "Omnis Focus")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after, json!({"enabled": true}));
    assert_eq!(
        explanation(&go(&TestHost::new(), "utilities.notify.focus", &[("enabled", "true"), ("shortcut", "x")], false)),
        "Do Not Disturb has no toggle here (GNOME settings are not available)"
    );
    assert_eq!(
        explanation(&go(&t, "utilities.notify.focus", &[("enabled", "true"), ("shortcut", "bad;name")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn the_fixture_serves_clipboard_and_focus() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("u.json");
    std::fs::write(&file, r#"{"pasteboard":{"types":["text/plain"],"text":"hi","source":"app"},"focus":{"installed":true,"enabled":false,"readable":false}}"#).unwrap();
    let t = TestHost::with_env(MapEnv::default().with("OMNIS_UTILITIES_FIXTURE", file.to_str().unwrap()));
    let util = Utilities::default();
    let run = |m: &str, p: &[(&str, &str)]| call(&|c: &Call| util.handle(&t.host, c), m, p, false);
    assert_eq!(run("utilities.clipboard.read", &[]).after["source_bundle_id"], json!("app"));
    assert_eq!(run("utilities.clipboard.write", &[("text", "new")]).after["text"], json!("new"));
    assert_eq!(code(&run("utilities.notify.focus", &[("enabled", "true"), ("shortcut", "x")])), "E_PARTIAL");
    assert!(run("utilities.notify.post", &[("title", "t"), ("body", "b")]).ok);
    assert!(t.runner.calls().is_empty() && t.session.sent.lock().unwrap().is_empty());
}
