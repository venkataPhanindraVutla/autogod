//! The live suite: the real helper binary against real services. It only runs when
//! `OMNIS_LINUX_LIVE=1`, and expects what `docker/linux-helper-session.sh` sets up inside the test
//! container: a PulseAudio server with a null sink (`omnis_test`) and a null source (`omnis_mic`),
//! a session D-Bus with an unlocked GNOME Keyring, an Xvfb display with openbox, and `/proc`.
//! Nothing here touches the host: the container has no systemd, no NetworkManager and no battery,
//! and those paths are asserted to degrade to `E_UNSUPPORTED` rather than fake a result.

#![cfg(target_os = "linux")]

mod support;

use std::fs::File;
use std::net::TcpListener;
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};
use support::{explanation, Helper};

fn live() -> bool {
    std::env::var("OMNIS_LINUX_LIVE").as_deref() == Ok("1")
}

macro_rules! live_only {
    () => {
        if !live() {
            eprintln!("skipped: set OMNIS_LINUX_LIVE=1 inside the Linux test container");
            return;
        }
    };
}

const PASS_THROUGH: &[&str] = &[
    "HOME",
    "USER",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_HOME",
    "XDG_DATA_DIRS",
    "XDG_SESSION_TYPE",
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "PULSE_RUNTIME_PATH",
    "PULSE_SERVER",
];

fn start() -> Helper {
    let owned: Vec<(String, String)> =
        PASS_THROUGH.iter().filter_map(|name| std::env::var(name).ok().map(|v| ((*name).to_string(), v))).collect();
    let borrowed: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    Helper::start(&borrowed)
}

fn retry<T>(mut attempt: impl FnMut() -> Option<T>) -> Option<T> {
    for _ in 0..40 {
        if let Some(found) = attempt() {
            return Some(found);
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    None
}

#[test]
fn audio_volume_route_gain_and_per_app_volume_on_a_pulse_null_sink() {
    live_only!();
    let mut h = start();
    let devices = h.call("audio.list_devices", json!({}));
    assert!(devices.ok, "{devices:?}");
    let outputs: Vec<&str> =
        devices.after["outputs"].as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap()).collect();
    assert!(outputs.contains(&"omnis_test"), "{outputs:?}");
    let route = h.call("audio.set_route", json!({"role": "output", "device_id": "omnis_test"}));
    assert!(route.ok, "{route:?}");
    assert_eq!(route.after["output_id"], json!("omnis_test"));

    let set = h.call("audio.write_output", json!({"volume": "35", "muted": "false"}));
    assert!(set.ok, "{set:?}");
    assert_eq!(set.after, json!({"volume": 35, "muted": false}));
    let muted = h.call("audio.write_output", json!({"volume": "60", "muted": "true"}));
    assert_eq!(muted.after, json!({"volume": 60, "muted": true}));
    assert_eq!(muted.before, json!({"volume": 35, "muted": false}));
    assert_eq!(h.call("audio.read_output", json!({})).after, json!({"volume": 60, "muted": true}));
    let dry = h.call_with("audio.write_output", json!({"volume": "5", "muted": "false"}), Some(true));
    assert!(dry.ok && dry.dry_run);
    assert_eq!(h.call("audio.read_output", json!({})).after["volume"], json!(60), "a dry run changed nothing");

    let inputs: Vec<String> =
        devices.after["inputs"].as_array().unwrap().iter().map(|d| d["id"].as_str().unwrap().to_string()).collect();
    assert!(inputs.contains(&"omnis_mic".to_string()), "monitors are excluded, the null source is listed: {inputs:?}");
    assert!(h.call("audio.set_route", json!({"role": "input", "device_id": "omnis_mic"})).ok);
    let gain = h.call("audio.write_input_gain", json!({"gain": "42"}));
    assert!(gain.ok, "{gain:?}");
    assert_eq!(gain.after, json!({"gain": 42, "device_id": "omnis_mic"}));

    let mut player = Command::new("pacat")
        .args([
            "--playback",
            "--device=omnis_test",
            "--rate=8000",
            "--format=u8",
            "--channels=1",
            "--property=application.name=OmnisProbe",
        ])
        .stdin(File::open("/dev/zero").unwrap())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("pacat starts");
    let stream = retry(|| {
        let apps = h.call("audio.apps.list", json!({}));
        apps.after["apps"].as_array().and_then(|list| list.iter().find(|a| a["name"] == json!("OmnisProbe")).cloned())
    });
    let stream = stream.expect("the playing stream shows up in the sink-input list");
    assert_eq!(stream["muted"], json!(false));
    let adjusted = h.call("audio.apps.set_volume", json!({"app": "OmnisProbe", "volume": "40"}));
    let _ = player.kill();
    let _ = player.wait();
    assert!(adjusted.ok, "{adjusted:?}");
    assert_eq!(adjusted.after[0]["volume"], json!(40));
}

#[test]
fn keychain_round_trip_on_an_unlocked_secret_service() {
    live_only!();
    let mut h = start();
    let id = json!({"service": "omnis.live.test", "account": "linux-helper"});
    let with = |secret: &str| json!({"service": "omnis.live.test", "account": "linux-helper", "secret": secret});
    assert_eq!(h.call("keychain.exists", id.clone()).after, json!({"exists": false}));
    let set = h.call("keychain.set", with("s3cret-value"));
    assert!(set.ok, "{set:?}");
    assert!(!format!("{set:?}").contains("s3cret-value"));
    assert_eq!(h.call("keychain.exists", id.clone()).after, json!({"exists": true}));
    assert_eq!(h.call("keychain.get", id.clone()).after, json!({"exists": true, "secret": "s3cret-value"}));
    assert!(h.call("keychain.set", with("rotated")).ok, "set replaces an existing item");
    assert_eq!(h.call("keychain.get", id.clone()).after["secret"], json!("rotated"));
    let gone = h.call("keychain.delete", id.clone());
    assert_eq!((gone.before, gone.after), (json!({"exists": true}), json!({"exists": false})));
    assert_eq!(h.call("keychain.get", id).after, json!({"exists": false}));
    let foreign = h.call("keychain.get", json!({"service": "login.example", "account": "a"}));
    assert_eq!(explanation(&foreign), "the service is outside the omnis. namespace");
}

#[test]
fn processes_listeners_and_kill_tree_on_the_real_proc() {
    live_only!();
    let mut h = start();
    let me = std::process::id();
    let list = h.call("proc.list", json!({"pid": me.to_string()}));
    assert_eq!(list.after["processes"][0]["pid"], json!(me));

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let found = h.call("proc.listeners", json!({"port": port.to_string()}));
    assert_eq!(found.after["listeners"][0]["pid"], json!(me), "{found:?}");
    assert_eq!(found.after["listeners"][0]["address"], json!("127.0.0.1"));

    let mut tree = Command::new("/bin/sh")
        .args(["-c", "sleep 60 & sleep 60 & wait"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    let shell = tree.id();
    let kids = h.call("proc.list", json!({"ppid": shell.to_string()}));
    assert_eq!(kids.after["processes"].as_array().unwrap().len(), 2);
    let dry = h.call_with("proc.kill_tree", json!({"pid": shell.to_string()}), Some(true));
    assert!(dry.ok, "{dry:?}");
    assert_eq!(dry.before["pids"].as_array().unwrap().len(), 3);
    let killed = h.call("proc.kill_tree", json!({"pid": shell.to_string()}));
    let _ = tree.wait();
    assert!(killed.ok, "{killed:?}");
    assert_eq!(killed.after["remaining"], json!([]));
    assert_eq!(h.call("proc.list", json!({"ppid": shell.to_string()})).after["processes"], json!([]));
    let refused = h.call("proc.kill_tree", json!({"pid": "1"}));
    assert_eq!(explanation(&refused), "the init process cannot be signalled");
}

#[test]
fn power_reads_proc_and_degrades_without_logind_upower_and_a_battery() {
    live_only!();
    let mut h = start();
    let r = h.call("power.resources", json!({}));
    assert!(r.ok, "{r:?}");
    let cpu = r.after["cpu_percent"].as_i64().unwrap();
    assert!((0..=100).contains(&cpu));
    assert!(r.after["memory"]["used_bytes"].as_i64().unwrap() > 0);
    assert!(!r.after["per_core"].as_array().unwrap().is_empty());
    let battery = h.call("power.battery", json!({}));
    assert!(!battery.ok, "a container has no battery and must not invent one");
    // No logind here: even a confirmed transition cannot happen, and says so.
    let sleep = h.call("power.transition", json!({"action": "sleep", "confirmed": "true"}));
    assert!(!sleep.ok, "{sleep:?}");
    assert_eq!(explanation(&sleep), "logind is not available");
    let profile = h.call("power.profile", json!({}));
    assert!(explanation(&profile).starts_with("power profiles are not available"));
}

#[test]
fn clipboard_round_trip_through_xclip_on_xvfb() {
    live_only!();
    let mut h = start();
    let text = "clipboard line 1\nline 2 with ünïcode";
    let write = h.call("utilities.clipboard.write", json!({"text": text}));
    assert!(write.ok, "{write:?}");
    let read = h.call("utilities.clipboard.read", json!({}));
    assert_eq!(read.after["text"], json!(text));
    assert_eq!(read.after["byte_length"], json!(text.len()));
    assert_eq!(read.after["concealed"], json!(false));
    let calendar = h.call("utilities.calendar.query", json!({"store": "event"}));
    assert_eq!(explanation(&calendar), omnis_helper_linux::utilities::CALENDAR);
}

#[test]
fn display_mode_reads_xrandr_on_xvfb() {
    live_only!();
    let mut h = start();
    let mode = h.call("display.mode.read", json!({"target": "external"}));
    assert!(mode.ok, "{mode:?}");
    assert!(mode.after["width"].as_i64().unwrap() > 0);
    assert!(!mode.after["available"].as_array().unwrap().is_empty());
    let brightness = h.call("display.brightness.read", json!({"target": "builtin"}));
    assert_eq!(explanation(&brightness), "this machine has no controllable built-in backlight");
    let ddc = h.call("display.brightness.read", json!({"target": "external"}));
    assert_eq!(explanation(&ddc), omnis_helper_linux::display::DDC);
}

#[test]
fn apps_and_windows_on_xvfb_with_openbox() {
    live_only!();
    let mut h = start();
    let inspect = h.call("apps.inspect", json!({"app": "Omnis XTerm"}));
    assert_eq!(
        inspect.after["installed"],
        json!(true),
        "the session script installs a .desktop entry for xterm: {inspect:?}"
    );
    assert_eq!(inspect.after["running"], json!(false));
    let launch = h.call("apps.launch", json!({"app": "Omnis XTerm"}));
    assert!(launch.ok, "{launch:?}");
    assert_eq!(launch.after["running"], json!(true));

    let window = retry(|| {
        let list = h.call("windows.list", json!({}));
        list.after["windows"].as_array().and_then(|w| w.iter().find(|w| w["app"] == json!("XTerm")).cloned())
    })
    .expect("the xterm window is listed");
    let id = window["id"].as_str().unwrap().to_string();
    let moved =
        h.call("windows.set_frame", json!({"window_id": id, "x": "40", "y": "50", "width": "500", "height": "300"}));
    assert!(moved.ok, "{moved:?}");
    // xterm snaps its size to whole character cells, so the read-back may be a few pixels under what was asked.
    let near = |key: &str, want: i64| (moved.after["frame"][key].as_i64().unwrap() - want).abs() <= 24;
    assert!(near("width", 500) && near("height", 300), "{moved:?}");
    assert_ne!(moved.after["frame"]["width"], window["frame"]["width"], "the window really changed size");
    let focus = h.call("windows.focus", json!({"window_id": id, "action": "focus"}));
    assert!(focus.ok, "{focus:?}");
    assert_eq!(focus.after["focused"], json!(true));

    let term = h.call("apps.term", json!({"app": "Omnis XTerm"}));
    assert!(term.ok, "{term:?}");
    assert_eq!(term.after["running"], json!(false));
}

#[test]
fn what_a_bare_container_lacks_is_reported_not_faked() {
    live_only!();
    let mut h = start();
    let wifi = h.call("net.wifi.status", json!({}));
    assert_eq!(explanation(&wifi), "NetworkManager (nmcli) is not installed");
    let bluetooth = h.call("net.bluetooth.status", json!({}));
    assert!(!bluetooth.ok);
    let volumes = h.call("storage.volumes", json!({}));
    assert!(volumes.ok, "{volumes:?}");
    assert!(volumes.after["volumes"].is_array());
    let perms = h.call("permissions.probe", json!({}));
    for name in ["accessibility", "screen_recording", "microphone", "automation"] {
        assert_eq!(perms.after[name], json!("not_applicable"));
    }
    let notify = h.call("utilities.notify.post", json!({"title": "t", "body": "b"}));
    assert_eq!(
        explanation(&notify),
        "the notification could not be posted",
        "no notification daemon runs in the container"
    );
    let none: Value = serde_json::to_value(&notify.after).unwrap();
    assert_eq!(none, Value::Null);
}
