//! apps.* and windows.*: applications are found through Start menu shortcuts and the process table
//! and launched with `ShellExecuteExW` (or `shell:AppsFolder\<AppUserModelID>` for Store apps).
//! `term` posts `WM_CLOSE` to the application's top-level windows, `kill` is `TerminateProcess` with
//! an ownership check. Windows are listed with `EnumWindows` and moved with `SetWindowPos`. The live
//! backend is `LiveApps` in `winapps.rs` over the `Shell` and `ProcessApi` traits.
//! Fixture: `OMNIS_APPS_FIXTURE` (the Swift shape).

use std::path::PathBuf;

use omnis_helper_proto::{Call, ErrorCode, Params, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, Fail, FixtureCache, PLAN_REASON};
use crate::host::{locked, Host};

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
            Ok(None) => run(&mut **locked(&host.apps), call),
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
    ToolResult::ok(
        false,
        before,
        after,
        if kind == Kind::Kill { "a terminated process cannot be restored" } else { OWNS_UNDO },
    )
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
