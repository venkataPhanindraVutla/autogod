//! apps.* and windows.*: applications are found through `.desktop` entries and launched with
//! `gio launch` (or `gtk-launch`); running state, `term` and `kill` use `/proc` and signals, limited
//! to processes this user owns. Windows need X11 (`wmctrl`, `xprop`, `xdotool`); on Wayland they are
//! `E_UNSUPPORTED`. Fixture: `OMNIS_APPS_FIXTURE` (the Swift shape).

use std::path::{Path, PathBuf};

use nix::sys::signal::{kill, Signal};
use nix::unistd::Pid;
use omnis_helper_proto::{Call, ErrorCode, Params, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, Fail, FixtureCache, PLAN_REASON};
use crate::host::Host;
use crate::procfs;

pub const METHODS: &[&str] = &[
    "apps.inspect",
    "apps.launch",
    "apps.term",
    "apps.kill",
    "windows.inspect",
    "windows.list",
    "windows.set_frame",
    "windows.focus",
];

const OWNS_UNDO: &str = "the tool journal owns undo";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AppRec {
    pub name: String,
    pub bundle_id: String,
    pub path: Option<PathBuf>,
    pub installed: bool,
    pub running: bool,
    pub pid: Option<u32>,
    /// Every process of the application, for `term` and `kill`.
    pub pids: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct WinRec {
    pub id: String,
    pub app: String,
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
    pub minimized: bool,
    pub fullscreen: bool,
    pub maximized: bool,
    pub pid: Option<u32>,
}

#[derive(Clone, Debug, Default)]
pub struct WinChange {
    pub frame: Option<(i64, i64, i64, i64)>,
    pub minimized: Option<bool>,
    pub fullscreen: Option<bool>,
    pub maximized: Option<bool>,
    pub focus: bool,
}

pub trait AppsBackend {
    /// `Some` when window control is not possible, with the reason.
    fn window_gate(&mut self) -> Option<Fail>;
    fn find_app(&mut self, name: &str, bundle_id: Option<&str>) -> AppRec;
    /// `Ok(false)`: asked, but the application did not appear before the deadline.
    fn launch(&mut self, app: &AppRec) -> Result<bool, Fail>;
    fn quit(&mut self, app: &AppRec) -> Result<bool, Fail>;
    fn kill(&mut self, app: &AppRec) -> Result<bool, Fail>;
    fn windows(&mut self) -> Vec<WinRec>;
    fn focused_window_id(&mut self) -> Option<String>;
    fn apply(&mut self, id: &str, change: &WinChange) -> bool;
}

#[derive(Default)]
pub struct Apps {
    cache: FixtureCache<FixtureApps>,
}

impl Apps {
    pub fn handle(&self, host: &Host, call: &Call) -> ToolResult {
        match self.cache.open(host, "apps", FixtureApps::parse) {
            Err(why) => ToolResult::unsupported(call.dry_run, why),
            Ok(Some(mut state)) => run(&mut *state, call),
            Ok(None) => run(&mut LiveApps { host }, call),
        }
    }
}

// ---------------------------------------------------------------- validation and JSON

pub fn app_name_ok(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    !chars.is_empty()
        && chars.len() <= 128
        && chars[0].is_ascii_alphanumeric()
        && chars.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-'))
}

pub fn bundle_ok(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    !chars.is_empty()
        && chars.len() <= 200
        && chars[0].is_ascii_alphanumeric()
        && chars.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
}

fn window_json(w: &WinRec, focused: bool) -> Value {
    json!({
        "id": w.id,
        "app": w.app,
        "frame": {"x": w.x, "y": w.y, "width": w.width, "height": w.height},
        "minimized": w.minimized,
        "fullscreen": w.fullscreen,
        "maximized": w.maximized,
        "focused": focused,
    })
}

fn window_belongs(w: &WinRec, app: &AppRec) -> bool {
    w.app.eq_ignore_ascii_case(&app.name) || w.pid.is_some_and(|pid| app.pids.contains(&pid) || app.pid == Some(pid))
}

fn snapshot<B: AppsBackend + ?Sized>(be: &mut B, app: &AppRec) -> Value {
    let mut windows = Vec::new();
    if app.running && be.window_gate().is_none() {
        let focused = be.focused_window_id();
        for w in be.windows() {
            if window_belongs(&w, app) && app_name_ok(&w.app) {
                windows.push(window_json(&w, Some(&w.id) == focused.as_ref()));
                if windows.len() >= 64 {
                    break;
                }
            }
        }
    }
    let running = app.running && app.pid.is_some();
    json!({
        "installed": app.installed || running,
        "running": running,
        "pid": if running { json!(app.pid) } else { Value::Null },
        "windows": windows,
    })
}

fn resolve<B: AppsBackend + ?Sized>(be: &mut B, p: &Params) -> Option<AppRec> {
    let name = p.str("app").filter(|n| app_name_ok(n))?;
    let bundle = if p.has("bundle_id") { Some(p.str("bundle_id").filter(|b| bundle_ok(b))?) } else { None };
    Some(be.find_app(name, bundle))
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Launch,
    Term,
    Kill,
}

// ---------------------------------------------------------------- dispatch

pub fn run<B: AppsBackend + ?Sized>(be: &mut B, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    match call.method {
        "apps.inspect" => {
            let Some(app) = resolve(be, call.params) else { return schema(dry) };
            let snap = snapshot(be, &app);
            ToolResult::ok(dry, snap.clone(), snap, "an application read changes nothing")
        }
        "apps.launch" => change_app(be, call, Kind::Launch),
        "apps.term" => change_app(be, call, Kind::Term),
        "apps.kill" => change_app(be, call, Kind::Kill),
        "windows.list" => {
            if let Some(gate) = be.window_gate() {
                return gate.into_result(dry);
            }
            let focused = be.focused_window_id();
            let items: Vec<Value> = be
                .windows()
                .iter()
                .filter(|w| app_name_ok(&w.app))
                .take(64)
                .map(|w| window_json(w, Some(&w.id) == focused.as_ref()))
                .collect();
            let after = json!({"windows": items, "focused_id": focused});
            ToolResult::ok(dry, after.clone(), after, "a window list changes nothing")
        }
        "windows.inspect" => {
            if let Some(gate) = be.window_gate() {
                return gate.into_result(dry);
            }
            let Some(id) = call.params.str("window_id") else { return schema(dry) };
            let Some(w) = be.windows().into_iter().find(|w| w.id == id && app_name_ok(&w.app)) else {
                return ToolResult::unsupported(dry, "the window does not exist");
            };
            let focused = be.focused_window_id();
            let after = json!({"window": window_json(&w, Some(&w.id) == focused.as_ref()), "focused_id": focused});
            ToolResult::ok(dry, after.clone(), after, "a window read changes nothing")
        }
        "windows.set_frame" => {
            if let Some(gate) = be.window_gate() {
                return gate.into_result(dry);
            }
            let p = call.params;
            let (Some(id), Some(x), Some(y), Some(width), Some(height)) = (
                p.str("window_id"),
                p.int("x"),
                p.int("y"),
                p.int("width").filter(|n| *n > 0),
                p.int("height").filter(|n| *n > 0),
            ) else {
                return schema(dry);
            };
            let change = WinChange {
                frame: Some((x, y, width, height)),
                minimized: Some(p.bool("minimized").unwrap_or(false)),
                fullscreen: Some(p.bool("fullscreen").unwrap_or(false)),
                maximized: Some(p.bool("maximized").unwrap_or(false)),
                focus: p.bool("focused").unwrap_or(false),
            };
            apply_window(be, id, change, dry)
        }
        "windows.focus" => {
            if let Some(gate) = be.window_gate() {
                return gate.into_result(dry);
            }
            let p = call.params;
            let (Some(id), Some(action)) = (p.str("window_id"), p.str("action")) else { return schema(dry) };
            let mut change = WinChange::default();
            match action {
                "focus" => {
                    change.focus = true;
                    change.minimized = Some(false);
                }
                "minimize" => change.minimized = Some(true),
                "restore" => {
                    change.minimized = Some(false);
                    change.fullscreen = Some(false);
                    change.maximized = Some(false);
                }
                "maximize" | "fullscreen" => {
                    let (Some(x), Some(y), Some(width), Some(height)) =
                        (p.int("x"), p.int("y"), p.int("width").filter(|n| *n > 0), p.int("height").filter(|n| *n > 0))
                    else {
                        return schema(dry);
                    };
                    change.frame = Some((x, y, width, height));
                    change.minimized = Some(false);
                    change.fullscreen = Some(action == "fullscreen");
                    change.maximized = Some(action == "maximize");
                }
                _ => return schema(dry),
            }
            apply_window(be, id, change, dry)
        }
        _ => ToolResult::unsupported(dry, "the helper does not implement that method"),
    }
}

fn apply_window<B: AppsBackend + ?Sized>(be: &mut B, id: &str, change: WinChange, dry: bool) -> ToolResult {
    let Some(current) = be.windows().into_iter().find(|w| w.id == id) else {
        return ToolResult::unsupported(dry, "the window does not exist");
    };
    let focused_before = be.focused_window_id();
    let before = window_json(&current, Some(&current.id) == focused_before.as_ref());
    if dry {
        let mut planned = current.clone();
        if let Some((x, y, w, h)) = change.frame {
            (planned.x, planned.y, planned.width, planned.height) = (x, y, w, h);
        }
        planned.minimized = change.minimized.unwrap_or(planned.minimized);
        planned.fullscreen = change.fullscreen.unwrap_or(planned.fullscreen);
        planned.maximized = change.maximized.unwrap_or(planned.maximized);
        let focused = change.focus || Some(&current.id) == focused_before.as_ref();
        return ToolResult::ok(true, before, window_json(&planned, focused), PLAN_REASON);
    }
    let applied = be.apply(id, &change);
    let Some(reread) = be.windows().into_iter().find(|w| w.id == id) else {
        return ToolResult::fail(false, ErrorCode::Partial, "the window changed or closed during the change")
            .with_before(before);
    };
    let after = window_json(&reread, Some(&reread.id) == be.focused_window_id().as_ref());
    if !applied {
        return ToolResult::denied(false, "the window refused the change").with_before(before).with_after(after);
    }
    ToolResult::ok(false, before, after, OWNS_UNDO)
}

fn change_app<B: AppsBackend + ?Sized>(be: &mut B, call: &Call, kind: Kind) -> ToolResult {
    let dry = call.dry_run;
    let Some(app) = resolve(be, call.params) else { return schema(dry) };
    let before = snapshot(be, &app);
    if !app.installed && !app.running {
        return ToolResult::unsupported(dry, "the application is not installed").with_before(before);
    }
    match kind {
        Kind::Launch if app.running => {
            return ToolResult::ok(dry, before.clone(), before, "the application is already running")
        }
        Kind::Term | Kind::Kill if !app.running => {
            return ToolResult::ok(dry, before.clone(), before, "the application is not running")
        }
        _ => {}
    }
    if kind == Kind::Kill {
        // Floor under the tier-3 gate in TypeScript: never PID 0 or 1, never this process, and only a
        // process this user owns that the lookup could attribute to the application.
        match app.pid {
            Some(pid) if pid > 1 && pid != std::process::id() => {}
            _ => {
                return ToolResult::denied(dry, "the process cannot be attributed to a running application")
                    .with_before(before)
            }
        }
    }
    if dry {
        let label = match kind {
            Kind::Launch => "launch",
            Kind::Term => "quit",
            Kind::Kill => "kill",
        };
        return ToolResult::ok(true, before, json!({"planned": label, "app": app.name}), PLAN_REASON);
    }
    let done = match kind {
        Kind::Launch => be.launch(&app),
        Kind::Term => be.quit(&app),
        Kind::Kill => be.kill(&app),
    };
    let done = match done {
        Ok(done) => done,
        Err(fail) => return fail.into_result_before(false, before),
    };
    // The result is a read of the OS after the change, never the requested value.
    let reread = be.find_app(&app.name, if app.bundle_id.is_empty() { None } else { Some(&app.bundle_id) });
    let after = snapshot(be, &reread);
    if !done {
        let text = if kind == Kind::Launch {
            "the application did not start before the deadline"
        } else {
            "the application did not quit before the deadline"
        };
        return ToolResult::fail(false, ErrorCode::Timeout, text).with_before(before).with_after(after);
    }
    ToolResult::ok(false, before, after, if kind == Kind::Kill { "SIGKILL cannot be undone" } else { OWNS_UNDO })
}

// ---------------------------------------------------------------- fixture

pub struct FixtureApps {
    apps: Vec<AppRec>,
    wins: Vec<WinRec>,
    focused: Option<String>,
    accessibility: String,
    next_pid: u32,
}

impl FixtureApps {
    fn parse(json: &Value) -> Option<FixtureApps> {
        json.as_object()?;
        let apps = json
            .get("apps")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        Some(AppRec {
                            name: item.get("name")?.as_str()?.to_string(),
                            bundle_id: item.get("bundle_id").and_then(Value::as_str).unwrap_or("").to_string(),
                            path: None,
                            installed: item.get("installed").and_then(Value::as_bool).unwrap_or(true),
                            running: item.get("running").and_then(Value::as_bool).unwrap_or(false),
                            pid: item.get("pid").and_then(Value::as_u64).map(|p| p as u32),
                            pids: item.get("pid").and_then(Value::as_u64).map(|p| vec![p as u32]).unwrap_or_default(),
                        })
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .unwrap_or_else(|| Some(Vec::new()))?;
        let wins = json
            .get("windows")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        let frame = item.get("frame")?;
                        Some(WinRec {
                            id: item.get("id")?.as_str()?.to_string(),
                            app: item.get("app")?.as_str()?.to_string(),
                            x: frame.get("x")?.as_i64()?,
                            y: frame.get("y")?.as_i64()?,
                            width: frame.get("width")?.as_i64()?,
                            height: frame.get("height")?.as_i64()?,
                            minimized: item.get("minimized").and_then(Value::as_bool).unwrap_or(false),
                            fullscreen: item.get("fullscreen").and_then(Value::as_bool).unwrap_or(false),
                            maximized: item.get("maximized").and_then(Value::as_bool).unwrap_or(false),
                            pid: None,
                        })
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .unwrap_or_else(|| Some(Vec::new()))?;
        Some(FixtureApps {
            apps,
            wins,
            focused: json.get("focused_id").and_then(Value::as_str).map(str::to_string),
            accessibility: json.get("accessibility").and_then(Value::as_str).unwrap_or("granted").to_string(),
            next_pid: 4000,
        })
    }
}

impl AppsBackend for FixtureApps {
    fn window_gate(&mut self) -> Option<Fail> {
        match self.accessibility.as_str() {
            "granted" => None,
            "restricted" => Some(Fail::denied("window control is restricted")),
            _ => Some(Fail::denied("window control is not granted")),
        }
    }

    fn find_app(&mut self, name: &str, bundle_id: Option<&str>) -> AppRec {
        let lowered = name.to_lowercase();
        self.apps
            .iter()
            .find(|a| bundle_id.map_or(a.name.to_lowercase() == lowered, |b| a.bundle_id == b))
            .cloned()
            .unwrap_or(AppRec {
                name: name.to_string(),
                bundle_id: bundle_id.unwrap_or("").to_string(),
                ..AppRec::default()
            })
    }

    fn launch(&mut self, app: &AppRec) -> Result<bool, Fail> {
        let Some(found) = self.apps.iter_mut().find(|a| a.name == app.name) else { return Ok(false) };
        found.running = true;
        found.pid = Some(self.next_pid);
        found.pids = vec![self.next_pid];
        self.next_pid += 1;
        Ok(true)
    }

    fn quit(&mut self, app: &AppRec) -> Result<bool, Fail> {
        let Some(found) = self.apps.iter_mut().find(|a| a.name == app.name) else { return Ok(false) };
        found.running = false;
        found.pid = None;
        found.pids.clear();
        self.wins.retain(|w| w.app != app.name);
        Ok(true)
    }

    fn kill(&mut self, app: &AppRec) -> Result<bool, Fail> {
        self.quit(app)
    }

    fn windows(&mut self) -> Vec<WinRec> {
        self.wins.clone()
    }

    fn focused_window_id(&mut self) -> Option<String> {
        self.focused.clone()
    }

    fn apply(&mut self, id: &str, change: &WinChange) -> bool {
        let Some(w) = self.wins.iter_mut().find(|w| w.id == id) else { return false };
        if let Some((x, y, width, height)) = change.frame {
            (w.x, w.y, w.width, w.height) = (x, y, width, height);
        }
        w.minimized = change.minimized.unwrap_or(w.minimized);
        w.fullscreen = change.fullscreen.unwrap_or(w.fullscreen);
        w.maximized = change.maximized.unwrap_or(w.maximized);
        if change.focus {
            self.focused = Some(id.to_string());
        } else if change.minimized == Some(true) && self.focused.as_deref() == Some(id) {
            self.focused = None;
        }
        true
    }
}

// ---------------------------------------------------------------- live

pub struct LiveApps<'a> {
    host: &'a Host,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DesktopEntry {
    pub id: String,
    pub name: String,
    pub exec_programs: Vec<String>,
    pub wm_class: Option<String>,
    pub hidden: bool,
    pub path: PathBuf,
}

/// `[Desktop Entry]` keys we use; localized `Name[xx]` keys are ignored.
pub fn parse_desktop(text: &str, id: &str, path: &Path) -> Option<DesktopEntry> {
    let mut in_entry = false;
    let mut entry = DesktopEntry { id: id.to_string(), path: path.to_path_buf(), ..DesktopEntry::default() };
    let mut is_application = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_entry = line == "[Desktop Entry]";
            continue;
        }
        if !in_entry {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        match key {
            "Type" => is_application = value == "Application",
            "Name" => entry.name = value.to_string(),
            "Exec" => entry.exec_programs = exec_programs(value),
            "StartupWMClass" => entry.wm_class = Some(value.to_string()),
            "NoDisplay" | "Hidden" if value == "true" => entry.hidden = true,
            _ => {}
        }
    }
    (is_application && !entry.name.is_empty()).then_some(entry)
}

/// The program names an `Exec=` line can show up as in `/proc`: `env A=b prog`, `flatpak run app.id`, `prog %U`.
pub fn exec_programs(exec: &str) -> Vec<String> {
    let mut tokens: Vec<&str> = exec.split_whitespace().collect();
    if tokens.first() == Some(&"env") {
        tokens.remove(0);
        while tokens.first().is_some_and(|t| t.contains('=')) {
            tokens.remove(0);
        }
    }
    let base = |t: &str| t.trim_matches('"').rsplit('/').next().unwrap_or("").to_string();
    let mut out = Vec::new();
    if let Some(first) = tokens.first() {
        out.push(base(first));
        if base(first) == "flatpak" {
            if let Some(app) = tokens.iter().skip(1).find(|t| !t.starts_with('-') && **t != "run") {
                out.push(app.to_string());
            }
        }
    }
    out.retain(|p| !p.is_empty() && !p.starts_with('%'));
    out
}

pub fn applications_dirs(host: &Host) -> Vec<PathBuf> {
    let home = host.var("HOME").map(PathBuf::from);
    let data_home = host
        .var("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".local/share")));
    let data_dirs = host
        .var("XDG_DATA_DIRS")
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "/usr/local/share:/usr/share".to_string());
    let mut dirs: Vec<PathBuf> = data_home.into_iter().map(|d| d.join("applications")).collect();
    dirs.extend(data_dirs.split(':').filter(|d| !d.is_empty()).map(|d| Path::new(d).join("applications")));
    dirs
}

pub fn desktop_entries(host: &Host) -> Vec<DesktopEntry> {
    let mut seen = std::collections::HashSet::new();
    let mut entries = Vec::new();
    for dir in applications_dirs(host) {
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        let mut files: Vec<PathBuf> =
            read.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "desktop")).collect();
        files.sort();
        for path in files {
            let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else { continue };
            if !seen.insert(id.clone()) {
                continue; // an earlier directory (the user's) overrides a later one
            }
            if let Some(entry) = std::fs::read_to_string(&path).ok().and_then(|text| parse_desktop(&text, &id, &path)) {
                if !entry.hidden {
                    entries.push(entry);
                }
            }
        }
    }
    entries
}

fn matches_program(info: &procfs::ProcInfo, programs: &[String]) -> bool {
    let exe = info.exe.as_ref().and_then(|p| p.file_name()).and_then(|n| n.to_str()).map(str::to_string);
    programs.iter().any(|program| {
        // /proc/<pid>/comm is cut at 15 bytes.
        let comm_cut: String = program.chars().take(15).collect();
        info.name == *program || info.name == comm_cut || exe.as_deref() == Some(program.as_str())
    })
}

impl LiveApps<'_> {
    fn programs_for(&self, name: &str, entry: Option<&DesktopEntry>) -> Vec<String> {
        let mut programs = entry.map(|e| e.exec_programs.clone()).unwrap_or_default();
        programs.push(name.to_lowercase());
        programs.push(name.to_string());
        programs
    }

    fn running_pids(&self, programs: &[String]) -> Vec<u32> {
        let uid = self.host.uid();
        let me = std::process::id();
        let all = procfs::list(&self.host.proc_root);
        // A zombie is already dead; it only waits for its parent to collect the status.
        let matched: Vec<&procfs::ProcInfo> = all
            .iter()
            .filter(|p| p.uid == uid && p.pid != me && p.state != 'Z' && p.state != 'X' && matches_program(p, programs))
            .collect();
        matched.iter().map(|p| p.pid).collect()
    }

    /// The application's leader: the lowest matching pid whose parent is not also a match.
    fn leader(&self, pids: &[u32]) -> Option<u32> {
        let all = procfs::list(&self.host.proc_root);
        pids.iter()
            .copied()
            .filter(|pid| all.iter().find(|p| p.pid == *pid).is_some_and(|p| !pids.contains(&p.ppid)))
            .min()
            .or_else(|| pids.iter().copied().min())
    }

    fn signal(&self, pids: &[u32], signal: Signal) -> Result<(), Fail> {
        let me = std::process::id();
        for pid in pids {
            if *pid <= 1 || *pid == me {
                continue;
            }
            if let Err(errno) = kill(Pid::from_raw(*pid as i32), signal) {
                if errno != nix::errno::Errno::ESRCH {
                    return Err(Fail::denied("the process refused the signal"));
                }
            }
        }
        Ok(())
    }

    fn all_gone(&self, programs: &[String]) -> bool {
        let pids = self.running_pids(programs);
        let all = procfs::list(&self.host.proc_root);
        pids.iter().all(|pid| all.iter().find(|p| p.pid == *pid).is_none_or(|p| p.state == 'Z' || p.state == 'X'))
    }

    fn wmctrl(&self, args: &[&str]) -> bool {
        self.host.stdout("wmctrl", args).is_some()
    }

    fn window_states(&self, id: &str) -> (bool, bool, bool) {
        let Some(text) = self.host.stdout("xprop", &["-id", id, "_NET_WM_STATE"]) else { return (false, false, false) };
        let hidden = text.contains("_NET_WM_STATE_HIDDEN");
        let fullscreen = text.contains("_NET_WM_STATE_FULLSCREEN");
        let maximized = text.contains("_NET_WM_STATE_MAXIMIZED_VERT") && text.contains("_NET_WM_STATE_MAXIMIZED_HORZ");
        (hidden, fullscreen, maximized)
    }
}

pub fn parse_wmctrl_line(line: &str) -> Option<(String, i64, i64, i64, i64, i64, String)> {
    // id desktop pid x y w h wmclass host title...
    let f: Vec<&str> = line.split_whitespace().collect();
    if f.len() < 9 {
        return None;
    }
    let id = i64::from_str_radix(f[0].trim_start_matches("0x"), 16).ok()?;
    let class = f[7].rsplit('.').next().unwrap_or(f[7]).to_string();
    Some((
        format!("0x{id:x}"),
        f[2].parse().ok()?,
        f[3].parse().ok()?,
        f[4].parse().ok()?,
        f[5].parse().ok()?,
        f[6].parse().ok()?,
        class,
    ))
}

impl AppsBackend for LiveApps<'_> {
    fn window_gate(&mut self) -> Option<Fail> {
        if self.host.is_wayland() {
            return Some(Fail::unsupported("window control needs an X11 session; this is a Wayland session"));
        }
        if self.host.var("DISPLAY").is_none() {
            return Some(Fail::unsupported("window control needs a display; none is available to the helper"));
        }
        if !self.host.available("wmctrl", &["-m"]) {
            return Some(Fail::unsupported("window control needs wmctrl and a window manager that answers it"));
        }
        None
    }

    fn find_app(&mut self, name: &str, bundle_id: Option<&str>) -> AppRec {
        let lowered = name.to_lowercase();
        let entries = desktop_entries(self.host);
        let entry = entries.iter().find(|e| match bundle_id {
            Some(b) => e.id.eq_ignore_ascii_case(b),
            None => {
                e.name.to_lowercase() == lowered
                    || e.id.to_lowercase() == lowered
                    || e.exec_programs.iter().any(|p| p.to_lowercase() == lowered)
            }
        });
        let programs = self.programs_for(name, entry);
        let pids = self.running_pids(&programs);
        let pid = self.leader(&pids);
        let bundle = entry.map(|e| e.id.clone()).or_else(|| bundle_id.map(str::to_string)).unwrap_or_default();
        AppRec {
            name: entry.map(|e| e.name.clone()).filter(|n| app_name_ok(n)).unwrap_or_else(|| name.to_string()),
            bundle_id: if bundle_ok(&bundle) { bundle } else { String::new() },
            path: entry.map(|e| e.path.clone()),
            installed: entry.is_some(),
            running: !pids.is_empty(),
            pid,
            pids,
        }
    }

    fn launch(&mut self, app: &AppRec) -> Result<bool, Fail> {
        let programs = self
            .programs_for(&app.name, desktop_entries(self.host).iter().find(|e| Some(&e.path) == app.path.as_ref()));
        let started = match &app.path {
            Some(path) => {
                let file = path.to_string_lossy().to_string();
                self.host.stdout("gio", &["launch", &file]).is_some()
                    || (!app.bundle_id.is_empty() && self.host.stdout("gtk-launch", &[&app.bundle_id]).is_some())
            }
            None => false,
        };
        if !started {
            return Err(Fail::unsupported(
                "the application could not be launched (gio and gtk-launch are unavailable or refused)",
            ));
        }
        Ok(self.host.wait_until(&mut || !self.running_pids(&programs).is_empty()))
    }

    fn quit(&mut self, app: &AppRec) -> Result<bool, Fail> {
        self.signal(&app.pids, Signal::SIGTERM)?;
        let programs = self
            .programs_for(&app.name, desktop_entries(self.host).iter().find(|e| Some(&e.path) == app.path.as_ref()));
        Ok(self.host.wait_until(&mut || self.all_gone(&programs)))
    }

    fn kill(&mut self, app: &AppRec) -> Result<bool, Fail> {
        self.signal(&app.pids, Signal::SIGKILL)?;
        let programs = self
            .programs_for(&app.name, desktop_entries(self.host).iter().find(|e| Some(&e.path) == app.path.as_ref()));
        Ok(self.host.wait_until(&mut || self.all_gone(&programs)))
    }

    fn windows(&mut self) -> Vec<WinRec> {
        let Some(text) = self.host.stdout("wmctrl", &["-lGpx"]) else { return Vec::new() };
        text.lines()
            .filter_map(parse_wmctrl_line)
            .take(256)
            .map(|(id, pid, x, y, width, height, class)| {
                let (minimized, fullscreen, maximized) = self.window_states(&id);
                WinRec {
                    id,
                    app: class,
                    x,
                    y,
                    width,
                    height,
                    minimized,
                    fullscreen,
                    maximized,
                    pid: u32::try_from(pid).ok().filter(|p| *p > 0),
                }
            })
            .collect()
    }

    fn focused_window_id(&mut self) -> Option<String> {
        let text = self.host.stdout("xprop", &["-root", "_NET_ACTIVE_WINDOW"])?;
        let hex = text.split('#').nth(1)?.trim().split(',').next()?.trim_start_matches("0x");
        i64::from_str_radix(hex, 16).ok().filter(|n| *n != 0).map(|n| format!("0x{n:x}"))
    }

    fn apply(&mut self, id: &str, change: &WinChange) -> bool {
        if !id.starts_with("0x") || !id[2..].chars().all(|c| c.is_ascii_hexdigit()) {
            return false;
        }
        let mut ok = true;
        let flags = |add: bool, what: &str| format!("{},{what}", if add { "add" } else { "remove" });
        if let Some(fullscreen) = change.fullscreen {
            ok &= self.wmctrl(&["-i", "-r", id, "-b", &flags(fullscreen, "fullscreen")]);
        }
        let maximize_flags = "maximized_vert,maximized_horz";
        if change.maximized == Some(false) || (change.frame.is_some() && change.maximized.is_none()) {
            // A maximized window ignores a move; drop the flag first.
            ok &= self.wmctrl(&["-i", "-r", id, "-b", &flags(false, maximize_flags)]);
        }
        if let Some((x, y, w, h)) = change.frame {
            ok &= self.wmctrl(&["-i", "-r", id, "-e", &format!("0,{x},{y},{w},{h}")]);
        }
        if change.maximized == Some(true) {
            ok &= self.wmctrl(&["-i", "-r", id, "-b", &flags(true, maximize_flags)]);
        }
        match change.minimized {
            Some(true) => ok &= self.host.stdout("xdotool", &["windowminimize", id]).is_some(),
            Some(false) if change.focus => {}
            Some(false) => {
                let (hidden, _, _) = self.window_states(id);
                if hidden {
                    ok &= self.wmctrl(&["-i", "-a", id]);
                }
            }
            None => {}
        }
        if change.focus {
            ok &= self.wmctrl(&["-i", "-a", id]);
        }
        self.host.settle();
        ok
    }
}

#[cfg(test)]
#[path = "apps_tests.rs"]
mod tests;
