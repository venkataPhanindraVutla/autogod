use super::*;
use crate::testing::{call, code, explanation, TestHost};
use omnis_helper_proto::{CommandOutput, MapEnv};
use std::fs;
use std::time::Duration;

fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
    let apps = Apps::default();
    call(&|c: &Call| apps.handle(&t.host, c), method, params, dry)
}

const CALCULATOR: &str = "[Desktop Entry]\nType=Application\nName=Calculator\nName[de]=Rechner\nExec=gnome-calculator %U\nStartupWMClass=Gnome-calculator\n";

struct World {
    _dir: tempfile::TempDir,
    proc_root: PathBuf,
    entry: PathBuf,
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let apps = dir.path().join("share/applications");
    fs::create_dir_all(&apps).unwrap();
    fs::write(apps.join("org.gnome.Calculator.desktop"), CALCULATOR).unwrap();
    fs::write(
        apps.join("hidden.desktop"),
        "[Desktop Entry]\nType=Application\nName=Hidden\nExec=hidden\nNoDisplay=true\n",
    )
    .unwrap();
    fs::write(apps.join("notes.txt"), "x").unwrap();
    let proc_root = dir.path().join("proc");
    fs::create_dir_all(&proc_root).unwrap();
    World { entry: apps.join("org.gnome.Calculator.desktop"), proc_root, _dir: dir }
}

fn host_for(w: &World) -> TestHost {
    let mut t = TestHost::with_env(
        MapEnv::default()
            .with("XDG_DATA_HOME", "/nonexistent-home")
            .with("XDG_DATA_DIRS", w._dir.path().join("share").to_str().unwrap()),
    );
    t.host.proc_root = w.proc_root.clone();
    t
}

fn fake_process(proc_root: &Path, pid: u32, ppid: u32, comm: &str) {
    let uid = nix::unistd::getuid().as_raw();
    let dir = proc_root.join(pid.to_string());
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("stat"), format!("{pid} ({comm}) S {ppid} {pid} {pid} 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 1 1 1 0"))
        .unwrap();
    fs::write(dir.join("status"), format!("Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n")).unwrap();
    fs::write(dir.join("statm"), "1 1 0 0 0 0 0").unwrap();
}

#[test]
fn desktop_entries_parse_exec_programs_and_skip_hidden_and_localized_names() {
    let entry = parse_desktop(CALCULATOR, "org.gnome.Calculator", Path::new("/x")).unwrap();
    assert_eq!(
        (entry.name.as_str(), entry.exec_programs.clone(), entry.wm_class.as_deref()),
        ("Calculator", vec!["gnome-calculator".to_string()], Some("Gnome-calculator"))
    );
    assert_eq!(exec_programs("env GDK_BACKEND=x11 /usr/bin/firefox %u"), vec!["firefox"]);
    assert_eq!(
        exec_programs("flatpak run --branch=stable org.mozilla.firefox @@u %U"),
        vec!["flatpak", "org.mozilla.firefox"]
    );
    assert!(parse_desktop("[Desktop Entry]\nType=Link\nName=X\n", "x", Path::new("/x")).is_none());
    let w = world();
    let t = host_for(&w);
    let ids: Vec<String> = desktop_entries(&t.host).into_iter().map(|e| e.id).collect();
    assert_eq!(ids, vec!["org.gnome.Calculator"]);
}

#[test]
fn inspect_reports_installed_running_and_the_leader_pid() {
    let w = world();
    let t = host_for(&w);
    let idle = go(&t, "apps.inspect", &[("app", "calculator")], false);
    assert_eq!(idle.after, json!({"installed": true, "running": false, "pid": null, "windows": []}));
    fake_process(&w.proc_root, 500, 1, "gnome-calculato");
    fake_process(&w.proc_root, 501, 500, "gnome-calculato");
    let running = go(&t, "apps.inspect", &[("app", "Calculator")], false);
    assert_eq!((running.after["running"].clone(), running.after["pid"].clone()), (json!(true), json!(500)));
    let by_id = go(&t, "apps.inspect", &[("app", "anything"), ("bundle_id", "org.gnome.Calculator")], false);
    assert_eq!(by_id.after["running"], json!(true));
    let unknown = go(&t, "apps.inspect", &[("app", "Nope")], false);
    assert_eq!(unknown.after["installed"], json!(false));
    assert_eq!(
        explanation(&go(&t, "apps.inspect", &[("app", "bad/name")], false)),
        "arguments do not match the schema"
    );
    assert_eq!(
        explanation(&go(&t, "apps.inspect", &[("app", "ok"), ("bundle_id", "-bad")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn launch_uses_gio_with_the_desktop_file_and_waits_for_the_process() {
    let w = world();
    let mut t = host_for(&w);
    t.host.wait = Duration::from_secs(3);
    t.runner.on_ok(&format!("gio launch {}", w.entry.display()), "");
    let proc_root = w.proc_root.clone();
    let spawner = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        fake_process(&proc_root, 900, 1, "gnome-calculato");
    });
    let r = go(&t, "apps.launch", &[("app", "Calculator")], false);
    spawner.join().unwrap();
    assert!(r.ok, "{r:?}");
    assert_eq!(
        (r.before["running"].clone(), r.after["running"].clone(), r.after["pid"].clone()),
        (json!(false), json!(true), json!(900))
    );
}

#[test]
fn launch_failures_are_typed_and_nothing_launches_in_a_dry_run() {
    let w = world();
    let t = host_for(&w);
    let none = go(&t, "apps.launch", &[("app", "Calculator")], false);
    assert_eq!(code(&none), "E_UNSUPPORTED");
    assert!(explanation(&none).starts_with("the application could not be launched"));
    t.runner.on_ok(&format!("gio launch {}", w.entry.display()), "");
    let slow = go(&t, "apps.launch", &[("app", "Calculator")], false);
    assert_eq!(
        (code(&slow), explanation(&slow).as_str()),
        ("E_TIMEOUT", "the application did not start before the deadline")
    );
    let missing = go(&t, "apps.launch", &[("app", "Ghost")], false);
    assert_eq!(explanation(&missing), "the application is not installed");
    let dry = go(&t, "apps.launch", &[("app", "Calculator")], true);
    assert_eq!(dry.after, json!({"planned": "launch", "app": "Calculator"}));
    // Only the two real attempts ran gio; the dry run launched nothing.
    assert_eq!(t.runner.argv_calls().iter().filter(|c| c.starts_with("gio")).count(), 2);
    fake_process(&w.proc_root, 77, 1, "gnome-calculato");
    assert_eq!(
        go(&t, "apps.launch", &[("app", "Calculator")], false).undo_unavailable_reason.as_deref(),
        Some("the application is already running")
    );
}

#[test]
fn kill_has_the_floor_and_term_of_a_stopped_app_is_a_no_op() {
    let w = world();
    let t = host_for(&w);
    assert_eq!(
        go(&t, "apps.term", &[("app", "Calculator")], false).undo_unavailable_reason.as_deref(),
        Some("the application is not running")
    );
    fake_process(&w.proc_root, 1, 0, "gnome-calculato");
    let r = go(&t, "apps.kill", &[("app", "Calculator")], false);
    assert_eq!(
        (code(&r), explanation(&r).as_str()),
        ("E_DENIED", "the process cannot be attributed to a running application")
    );
    let dry = go(&t, "apps.kill", &[("app", "Calculator")], true);
    assert_eq!(code(&dry), "E_DENIED");
}

#[cfg(target_os = "linux")]
#[test]
fn term_and_kill_signal_a_real_process_owned_by_this_user() {
    use std::process::Command;
    let dir = tempfile::tempdir().unwrap();
    let apps = dir.path().join("applications");
    fs::create_dir_all(&apps).unwrap();
    fs::write(apps.join("sleeper.desktop"), "[Desktop Entry]\nType=Application\nName=Sleeper\nExec=sleep 60\n")
        .unwrap();
    let mut t = TestHost::with_env(
        MapEnv::default().with("XDG_DATA_HOME", dir.path().to_str().unwrap()).with("XDG_DATA_DIRS", "/nonexistent"),
    );
    t.host.proc_root = PathBuf::from("/proc");
    t.host.wait = Duration::from_secs(3);
    let mut child = Command::new("sleep").arg("60").spawn().unwrap();
    let term = go(&t, "apps.term", &[("app", "Sleeper")], false);
    let _ = child.wait();
    assert!(term.ok, "{term:?}");
    assert_eq!(term.after["running"], json!(false));
    let mut child = Command::new("sleep").arg("60").spawn().unwrap();
    let killed = go(&t, "apps.kill", &[("app", "Sleeper")], false);
    let _ = child.wait();
    assert!(killed.ok, "{killed:?}");
    assert_eq!(killed.undo_unavailable_reason.as_deref(), Some("SIGKILL cannot be undone"));
}

const WMCTRL: &str = "0x04600003  0 1234   100  50   800  600  gnome-calculator.Gnome-calculator  host Calculator\n0x05000007  0 99     0   0  1920 1080  desktop_window.Nautilus  host Desktop\n";
const X11: &[(&str, &str)] = &[("DISPLAY", ":0")];

fn x11_host() -> TestHost {
    let mut env = MapEnv::default();
    for (k, v) in X11 {
        env = env.with(k, v);
    }
    let t = TestHost::with_env(env);
    t.runner.on_ok("wmctrl -m", "Name: GNOME Shell\n");
    t.runner.on_ok("xprop -root _NET_ACTIVE_WINDOW", "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x4600003\n");
    t.runner.on_ok(
        "xprop -id 0x4600003 _NET_WM_STATE",
        "_NET_WM_STATE(ATOM) = _NET_WM_STATE_MAXIMIZED_VERT, _NET_WM_STATE_MAXIMIZED_HORZ\n",
    );
    t.runner.on_ok("xprop -id 0x5000007 _NET_WM_STATE", "_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN\n");
    t
}

#[test]
fn wmctrl_lines_parse_and_windows_list_reports_state_and_focus() {
    let (id, pid, x, y, w, h, class) = parse_wmctrl_line(
        "0x04600003  0 1234   100  50   800  600  gnome-calculator.Gnome-calculator  host Calculator",
    )
    .unwrap();
    assert_eq!(
        (id.as_str(), pid, x, y, w, h, class.as_str()),
        ("0x4600003", 1234, 100, 50, 800, 600, "Gnome-calculator")
    );
    assert!(parse_wmctrl_line("short line").is_none());
    let t = x11_host();
    t.runner.on_ok("wmctrl -lGpx", WMCTRL);
    let r = go(&t, "windows.list", &[], false);
    assert_eq!(r.after["focused_id"], json!("0x4600003"));
    let first = &r.after["windows"][0];
    assert_eq!(
        (first["maximized"].clone(), first["focused"].clone(), first["frame"]["width"].clone()),
        (json!(true), json!(true), json!(800))
    );
    assert_eq!(r.after["windows"][1]["minimized"], json!(true));
}

#[test]
fn window_control_is_unsupported_on_wayland_without_a_display_or_without_wmctrl() {
    let wayland = TestHost::with_env(MapEnv::default().with("XDG_SESSION_TYPE", "wayland").with("DISPLAY", ":0"));
    assert_eq!(
        explanation(&go(&wayland, "windows.list", &[], false)),
        "window control needs an X11 session; this is a Wayland session"
    );
    assert_eq!(
        explanation(&go(&TestHost::new(), "windows.list", &[], false)),
        "window control needs a display; none is available to the helper"
    );
    let bare = TestHost::with_env(MapEnv::default().with("DISPLAY", ":0"));
    assert_eq!(
        explanation(&go(&bare, "windows.list", &[], false)),
        "window control needs wmctrl and a window manager that answers it"
    );
}

#[test]
fn set_frame_runs_wmctrl_and_reads_the_window_back() {
    let t = x11_host();
    let moved = WMCTRL.replace("100  50   800  600", "10   20   640  480");
    t.runner.on_ok("wmctrl -lGpx", WMCTRL);
    t.runner.on_ok("wmctrl -lGpx", &moved);
    t.runner.on_prefix("wmctrl -i -r", Ok(CommandOutput::ok("")));
    let r = go(
        &t,
        "windows.set_frame",
        &[("window_id", "0x4600003"), ("x", "10"), ("y", "20"), ("width", "640"), ("height", "480")],
        false,
    );
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before["frame"]["width"], json!(800));
    assert_eq!(r.after["frame"], json!({"x": 10, "y": 20, "width": 640, "height": 480}));
    let calls = t.runner.argv_calls();
    assert!(calls.contains(&"wmctrl -i -r 0x4600003 -e 0,10,20,640,480".to_string()), "{calls:?}");
    assert!(calls.contains(&"wmctrl -i -r 0x4600003 -b remove,fullscreen".to_string()));
    let dry = go(
        &x11_host_with_list(),
        "windows.set_frame",
        &[("window_id", "0x4600003"), ("x", "0"), ("y", "0"), ("width", "10"), ("height", "10")],
        true,
    );
    assert!(dry.ok && dry.dry_run);
    assert_eq!(dry.after["frame"]["width"], json!(10));
    assert_eq!(
        explanation(&go(
            &x11_host_with_list(),
            "windows.set_frame",
            &[("window_id", "0x999"), ("x", "0"), ("y", "0"), ("width", "10"), ("height", "10")],
            false
        )),
        "the window does not exist"
    );
    assert_eq!(
        explanation(&go(&x11_host_with_list(), "windows.set_frame", &[("window_id", "0x4600003"), ("x", "0")], false)),
        "arguments do not match the schema"
    );
}

fn x11_host_with_list() -> TestHost {
    let t = x11_host();
    t.runner.on_ok("wmctrl -lGpx", WMCTRL);
    t
}

#[test]
fn focus_minimize_and_a_refused_change() {
    let t = x11_host_with_list();
    t.runner.on_ok("wmctrl -i -a 0x4600003", "");
    let focus = go(&t, "windows.focus", &[("window_id", "0x4600003"), ("action", "focus")], false);
    assert!(focus.ok, "{focus:?}");
    assert!(t.runner.argv_calls().contains(&"wmctrl -i -a 0x4600003".to_string()));
    let t = x11_host_with_list();
    t.runner.on_ok("xdotool windowminimize 0x4600003", "");
    assert!(go(&t, "windows.focus", &[("window_id", "0x4600003"), ("action", "minimize")], false).ok);
    let refused = x11_host_with_list();
    refused.runner.on("xdotool windowminimize 0x4600003", Ok(CommandOutput::failed(1, "")));
    let r = go(&refused, "windows.focus", &[("window_id", "0x4600003"), ("action", "minimize")], false);
    assert_eq!((code(&r), explanation(&r).as_str()), ("E_DENIED", "the window refused the change"));
    assert_eq!(
        explanation(&go(
            &x11_host_with_list(),
            "windows.focus",
            &[("window_id", "0x4600003"), ("action", "maximize")],
            false
        )),
        "arguments do not match the schema"
    );
    assert_eq!(
        explanation(&go(
            &x11_host_with_list(),
            "windows.focus",
            &[("window_id", "0x4600003"), ("action", "dance")],
            false
        )),
        "arguments do not match the schema"
    );
}

#[test]
fn the_fixture_serves_apps_and_windows_in_memory() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("apps.json");
    fs::write(
        &file,
        r#"{"accessibility":"granted","apps":[{"name":"Calculator","bundle_id":"org.gnome.Calculator","installed":true,"running":false},{"name":"Edit","running":true,"pid":321}],"windows":[{"id":"w1","app":"Edit","frame":{"x":0,"y":0,"width":100,"height":100}}],"focused_id":"w1"}"#,
    )
    .unwrap();
    let t = TestHost::with_env(MapEnv::default().with("OMNIS_APPS_FIXTURE", file.to_str().unwrap()));
    let apps = Apps::default();
    let go = |m: &str, p: &[(&str, &str)]| call(&|c: &Call| apps.handle(&t.host, c), m, p, false);
    assert_eq!(go("apps.inspect", &[("app", "edit")]).after["windows"][0]["focused"], json!(true));
    let launched = go("apps.launch", &[("app", "Calculator")]);
    assert_eq!(launched.after["pid"], json!(4000));
    assert_eq!(go("apps.kill", &[("app", "Edit")]).after["running"], json!(false));
    assert_eq!(explanation(&go("windows.inspect", &[("window_id", "w1")])), "the window does not exist");
    assert!(t.runner.calls().is_empty());
}
