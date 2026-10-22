//! The live `AppsBackend`: application lookup, launch, quit, kill and window control over two
//! traits, `Shell` (Start menu, `ShellExecuteExW`, `EnumWindows`, `SetWindowPos`) and `ProcessApi`.
//! The matching and ownership rules here are plain logic and are tested with fakes on any host.
//!
//! Spaces: the public `IVirtualDesktopManager` only answers "is this window on the current desktop"
//! and moves a window to a known desktop id. It cannot list, create, delete, name or switch
//! desktops, and the helper contract has no space methods, so nothing here exposes it.

use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::apps::{AppRec, AppsBackend, WinChange, WinRec};
use crate::common::Fail;
use crate::host::{ProcRow, ProcessApi, TerminateError};

/// One entry of the Start menu's apps folder (`shell:AppsFolder`), which lists desktop and Store apps.
#[derive(Clone, Debug, PartialEq)]
pub struct StartEntry {
    pub name: String,
    /// The parsing name: an AppUserModelID for Store apps, a path or id for desktop apps.
    pub parsing: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RawWindow {
    pub id: u64,
    pub pid: u32,
    pub x: i64,
    pub y: i64,
    pub width: i64,
    pub height: i64,
    pub minimized: bool,
    pub maximized: bool,
    pub fullscreen: bool,
}

pub trait Shell: Send + Sync {
    fn start_entries(&self) -> Vec<StartEntry>;
    /// `ShellExecuteExW` on `shell:AppsFolder\<parsing>`.
    fn launch(&self, parsing: &str) -> Result<(), Fail>;
    /// Visible top-level windows with a title, in z-order.
    fn windows(&self) -> Vec<RawWindow>;
    fn foreground(&self) -> Option<u64>;
    /// `PostMessageW(WM_CLOSE)`: asks the window to close, the application may ask to save first.
    fn close_window(&self, id: u64) -> bool;
    fn apply(&self, id: u64, change: &WinChange) -> bool;
}

pub struct LiveApps {
    pub shell: Arc<dyn Shell>,
    pub procs: Arc<dyn ProcessApi>,
    pub wait: Duration,
}

/// `Notepad.exe` and `notepad` are the same application; so are `Visual Studio Code` and `VisualStudioCode`.
pub fn same_app(process: &str, app: &str) -> bool {
    let stem = |text: &str| {
        let lowered = text.to_ascii_lowercase();
        lowered.strip_suffix(".exe").map(str::to_string).unwrap_or(lowered)
    };
    let process = stem(process);
    let app = stem(app);
    process == app || process == app.replace(' ', "")
}

/// The outer rectangle `SetWindowPos` needs for a visible frame `(x, y, width, height)`, given how far
/// the outer rectangle extends past the frame on each side `(left, top, right, bottom)`.
/// Returns `(x, y, width, height)` again.
pub fn expand_frame(frame: (i64, i64, i64, i64), delta: (i32, i32, i32, i32)) -> (i32, i32, i32, i32) {
    let (x, y, w, h) = frame;
    let (l, t, r, b) = (i64::from(delta.0), i64::from(delta.1), i64::from(delta.2), i64::from(delta.3));
    ((x - l) as i32, (y - t) as i32, (w + l + r) as i32, (h + t + b) as i32)
}

pub fn stem(process: &str) -> String {
    let name = process.rsplit(['\\', '/']).next().unwrap_or(process);
    name.strip_suffix(".exe").or_else(|| name.strip_suffix(".EXE")).unwrap_or(name).to_string()
}

impl LiveApps {
    fn processes(&self) -> Vec<ProcRow> {
        self.procs.list().unwrap_or_default()
    }

    fn entry(&self, name: &str, bundle_id: Option<&str>) -> Option<StartEntry> {
        let entries = self.shell.start_entries();
        match bundle_id {
            Some(id) => {
                entries.into_iter().find(|e| e.parsing.to_ascii_lowercase().starts_with(&id.to_ascii_lowercase()))
            }
            None => entries.into_iter().find(|e| e.name.eq_ignore_ascii_case(name)),
        }
    }

    fn pids_of(&self, app: &AppRec) -> Vec<u32> {
        let me = self.procs.self_pid();
        self.processes().iter().filter(|p| p.pid != me && same_app(&p.name, &app.name)).map(|p| p.pid).collect()
    }

    fn wait_for(&self, condition: &mut dyn FnMut() -> bool) -> bool {
        let deadline = Instant::now() + self.wait;
        loop {
            if condition() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

impl AppsBackend for LiveApps {
    fn window_gate(&mut self) -> Option<Fail> {
        None
    }

    fn find_app(&mut self, name: &str, bundle_id: Option<&str>) -> AppRec {
        let entry = self.entry(name, bundle_id);
        let mut rec = AppRec {
            name: name.to_string(),
            bundle_id: bundle_id.unwrap_or("").to_string(),
            installed: entry.is_some(),
            ..AppRec::default()
        };
        let pids = self.pids_of(&rec);
        if let Some(first) = pids.iter().min() {
            rec.running = true;
            rec.pid = Some(*first);
            rec.pids = pids;
        }
        rec
    }

    fn launch(&mut self, app: &AppRec) -> Result<bool, Fail> {
        let bundle = (!app.bundle_id.is_empty()).then_some(app.bundle_id.as_str());
        let Some(entry) = self.entry(&app.name, bundle) else {
            return Err(Fail::unsupported("the application is not in the Start menu"));
        };
        self.shell.launch(&entry.parsing)?;
        let probe = app.clone();
        Ok(self.wait_for(&mut || !self.pids_of(&probe).is_empty()))
    }

    fn quit(&mut self, app: &AppRec) -> Result<bool, Fail> {
        let pids = self.pids_of(app);
        let windows: Vec<u64> = self.shell.windows().iter().filter(|w| pids.contains(&w.pid)).map(|w| w.id).collect();
        if windows.is_empty() {
            return Err(Fail::unsupported("the application has no window to ask to close; use kill"));
        }
        for id in windows {
            self.shell.close_window(id);
        }
        let probe = app.clone();
        Ok(self.wait_for(&mut || self.pids_of(&probe).is_empty()))
    }

    fn kill(&mut self, app: &AppRec) -> Result<bool, Fail> {
        let me = self.procs.self_pid();
        let rows = self.processes();
        let mine: Vec<&ProcRow> = rows.iter().filter(|p| p.pid != me && same_app(&p.name, &app.name)).collect();
        // One process this user does not own refuses the whole kill before anything is ended.
        if mine.iter().any(|p| !p.owned) {
            return Err(Fail::denied("the application has a process this user does not own"));
        }
        for p in &mine {
            match self.procs.terminate(p.pid) {
                Ok(()) | Err(TerminateError::Gone) => {}
                Err(TerminateError::Denied) => return Err(Fail::denied("permission was refused")),
                Err(TerminateError::Failed) => return Err(Fail::unsupported("a process could not be ended")),
            }
        }
        let probe = app.clone();
        Ok(self.wait_for(&mut || self.pids_of(&probe).is_empty()))
    }

    fn windows(&mut self) -> Vec<WinRec> {
        let rows = self.processes();
        self.shell
            .windows()
            .into_iter()
            .filter_map(|w| {
                let owner = rows.iter().find(|p| p.pid == w.pid)?;
                Some(WinRec {
                    id: w.id.to_string(),
                    app: stem(&owner.name),
                    x: w.x,
                    y: w.y,
                    width: w.width,
                    height: w.height,
                    minimized: w.minimized,
                    fullscreen: w.fullscreen,
                    maximized: w.maximized,
                    pid: Some(w.pid),
                })
            })
            .collect()
    }

    fn focused_window_id(&mut self) -> Option<String> {
        self.shell.foreground().map(|id| id.to_string())
    }

    fn apply(&mut self, id: &str, change: &WinChange) -> bool {
        id.parse::<u64>().is_ok_and(|id| self.shell.apply(id, change))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use omnis_helper_proto::{Call, Params};

    use super::*;
    use crate::apps::run;
    use crate::testing::FakeProcs;

    #[derive(Default)]
    struct FakeShell {
        entries: Vec<StartEntry>,
        windows: Mutex<Vec<RawWindow>>,
        launched: Mutex<Vec<String>>,
        closed: Mutex<Vec<u64>>,
        applied: Mutex<Vec<(u64, WinChange)>>,
        refuse_launch: bool,
        /// Launch adds this process.
        spawns: Option<(u32, String)>,
        procs: Option<Arc<FakeProcs>>,
        /// Closing a window ends its process.
        close_ends_process: bool,
        focus: Mutex<Option<u64>>,
    }

    impl Shell for FakeShell {
        fn start_entries(&self) -> Vec<StartEntry> {
            self.entries.clone()
        }

        fn launch(&self, parsing: &str) -> Result<(), Fail> {
            if self.refuse_launch {
                return Err(Fail::denied("the shell refused to start it"));
            }
            self.launched.lock().unwrap().push(parsing.to_string());
            if let (Some((pid, name)), Some(procs)) = (&self.spawns, &self.procs) {
                procs.add(*pid, 1, name, true);
            }
            Ok(())
        }

        fn windows(&self) -> Vec<RawWindow> {
            self.windows.lock().unwrap().clone()
        }

        fn foreground(&self) -> Option<u64> {
            *self.focus.lock().unwrap()
        }

        fn close_window(&self, id: u64) -> bool {
            self.closed.lock().unwrap().push(id);
            if self.close_ends_process {
                let pid = self.windows.lock().unwrap().iter().find(|w| w.id == id).map(|w| w.pid);
                if let (Some(pid), Some(procs)) = (pid, &self.procs) {
                    procs.rows.lock().unwrap().retain(|p| p.pid != pid);
                }
            }
            true
        }

        fn apply(&self, id: u64, change: &WinChange) -> bool {
            self.applied.lock().unwrap().push((id, change.clone()));
            let mut windows = self.windows.lock().unwrap();
            let Some(w) = windows.iter_mut().find(|w| w.id == id) else { return false };
            if let Some((x, y, width, height)) = change.frame {
                (w.x, w.y, w.width, w.height) = (x, y, width, height);
            }
            w.minimized = change.minimized.unwrap_or(w.minimized);
            w.maximized = change.maximized.unwrap_or(w.maximized);
            if change.focus {
                *self.focus.lock().unwrap() = Some(id);
            }
            true
        }
    }

    fn notepad_window() -> RawWindow {
        RawWindow {
            id: 777,
            pid: 100,
            x: 10,
            y: 20,
            width: 800,
            height: 600,
            minimized: false,
            maximized: false,
            fullscreen: false,
        }
    }

    fn setup(shell: FakeShell) -> (LiveApps, Arc<FakeProcs>, Arc<FakeShell>) {
        let procs = Arc::new(FakeProcs::default());
        *procs.me.lock().unwrap() = 9999;
        let mut shell = shell;
        shell.procs = Some(procs.clone());
        let shell = Arc::new(shell);
        (LiveApps { shell: shell.clone(), procs: procs.clone(), wait: Duration::ZERO }, procs, shell)
    }

    fn go(be: &mut LiveApps, method: &str, params: &[(&str, &str)]) -> omnis_helper_proto::ToolResult {
        let params = Params::from_pairs(params);
        let result = run(be, &Call { method, params: &params, dry_run: false });
        crate::testing::assert_contract(&result);
        result
    }

    fn notepad_entries() -> Vec<StartEntry> {
        vec![
            StartEntry { name: "Notepad".into(), parsing: "C:\\Windows\\notepad.exe".into() },
            StartEntry { name: "Calculator".into(), parsing: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App".into() },
        ]
    }

    #[test]
    fn the_visible_frame_is_widened_by_the_invisible_borders() {
        assert_eq!(expand_frame((100, 100, 800, 600), (7, 0, 7, 7)), (93, 100, 814, 607));
        assert_eq!(expand_frame((0, 0, 10, 10), (0, 0, 0, 0)), (0, 0, 10, 10));
    }

    #[test]
    fn process_names_match_with_or_without_extension_and_spaces() {
        assert!(same_app("Notepad.exe", "notepad"));
        assert!(same_app("Code.exe", "Code"));
        assert!(same_app("VisualStudioCode.exe", "Visual Studio Code"));
        assert!(!same_app("notepad++.exe", "notepad"));
        assert_eq!(stem("C:\\Windows\\notepad.exe"), "notepad");
    }

    #[test]
    fn inspect_reports_installed_running_and_the_windows_of_that_app_only() {
        let shell = FakeShell { entries: notepad_entries(), ..FakeShell::default() };
        let (mut be, procs, shell) = setup(shell);
        procs.add(100, 1, "notepad.exe", true);
        procs.add(200, 1, "explorer.exe", true);
        shell.windows.lock().unwrap().push(notepad_window());
        shell.windows.lock().unwrap().push(RawWindow { id: 888, pid: 200, ..notepad_window() });
        let r = go(&mut be, "apps.inspect", &[("app", "Notepad")]);
        assert_eq!(r.after["installed"], true);
        assert_eq!(r.after["running"], true);
        assert_eq!(r.after["pid"], 100);
        let windows = r.after["windows"].as_array().unwrap();
        assert_eq!(windows.len(), 1);
        assert_eq!(windows[0]["id"], "777");
        assert_eq!(windows[0]["frame"]["width"], 800);
        let missing = go(&mut be, "apps.inspect", &[("app", "Nothing")]);
        assert_eq!(
            (missing.after["installed"].clone(), missing.after["running"].clone()),
            (false.into(), false.into())
        );
    }

    #[test]
    fn a_bundle_id_selects_the_store_app_by_its_package_prefix() {
        let shell = FakeShell { entries: notepad_entries(), ..FakeShell::default() };
        let (mut be, _, _) = setup(shell);
        let rec = be.find_app("Calc", Some("Microsoft.WindowsCalculator"));
        assert!(rec.installed);
        assert!(!be.find_app("Calc", Some("Contoso.Nothing")).installed);
    }

    #[test]
    fn launch_goes_through_the_apps_folder_and_reads_the_process_back() {
        let shell =
            FakeShell { entries: notepad_entries(), spawns: Some((321, "notepad.exe".into())), ..FakeShell::default() };
        let (mut be, _, shell) = setup(shell);
        let r = go(&mut be, "apps.launch", &[("app", "Notepad")]);
        assert!(r.ok, "{r:?}");
        assert_eq!(shell.launched.lock().unwrap().as_slice(), ["C:\\Windows\\notepad.exe"]);
        assert_eq!((r.before["running"].clone(), r.after["running"].clone()), (false.into(), true.into()));
        assert_eq!(r.after["pid"], 321);
        // Already running: nothing is launched again.
        let again = go(&mut be, "apps.launch", &[("app", "Notepad")]);
        assert!(again.ok);
        assert_eq!(shell.launched.lock().unwrap().len(), 1);
    }

    #[test]
    fn launch_that_never_shows_a_process_times_out_and_an_unknown_app_is_unsupported() {
        let (mut be, _, _) = setup(FakeShell { entries: notepad_entries(), ..FakeShell::default() });
        let r = go(&mut be, "apps.launch", &[("app", "Notepad")]);
        assert_eq!(crate::testing::code(&r), "E_TIMEOUT");
        let unknown = go(&mut be, "apps.launch", &[("app", "Nothing")]);
        assert_eq!(crate::testing::explanation(&unknown), "the application is not installed");
        let (mut be, _, _) =
            setup(FakeShell { entries: notepad_entries(), refuse_launch: true, ..FakeShell::default() });
        assert_eq!(crate::testing::code(&go(&mut be, "apps.launch", &[("app", "Notepad")])), "E_DENIED");
    }

    #[test]
    fn term_asks_each_window_to_close_and_waits_for_the_process() {
        let shell = FakeShell { entries: notepad_entries(), close_ends_process: true, ..FakeShell::default() };
        let (mut be, procs, shell) = setup(shell);
        procs.add(100, 1, "notepad.exe", true);
        shell.windows.lock().unwrap().push(notepad_window());
        let r = go(&mut be, "apps.term", &[("app", "Notepad")]);
        assert!(r.ok, "{r:?}");
        assert_eq!(shell.closed.lock().unwrap().as_slice(), [777]);
        assert_eq!(r.after["running"], false);
    }

    #[test]
    fn term_that_the_application_ignores_is_a_timeout_and_a_windowless_app_needs_kill() {
        let shell = FakeShell { entries: notepad_entries(), ..FakeShell::default() };
        let (mut be, procs, shell) = setup(shell);
        procs.add(100, 1, "notepad.exe", true);
        shell.windows.lock().unwrap().push(notepad_window());
        assert_eq!(crate::testing::code(&go(&mut be, "apps.term", &[("app", "Notepad")])), "E_TIMEOUT");
        shell.windows.lock().unwrap().clear();
        let r = go(&mut be, "apps.term", &[("app", "Notepad")]);
        assert_eq!(crate::testing::explanation(&r), "the application has no window to ask to close; use kill");
    }

    #[test]
    fn kill_ends_every_process_of_the_app_and_never_a_foreign_or_helper_process() {
        let (mut be, procs, _) = setup(FakeShell { entries: notepad_entries(), ..FakeShell::default() });
        procs.add(100, 1, "notepad.exe", true);
        procs.add(101, 100, "notepad.exe", true);
        procs.add(9999, 1, "notepad.exe", true); // the helper itself, same image name
        let r = go(&mut be, "apps.kill", &[("app", "notepad")]);
        assert!(r.ok, "{r:?}");
        let mut ended = procs.terminated.lock().unwrap().clone();
        ended.sort();
        assert_eq!(ended, vec![100, 101]);
        assert!(procs.alive(9999));
        assert_eq!(r.undo_unavailable_reason.as_deref(), Some("a terminated process cannot be restored"));
    }

    #[test]
    fn kill_refuses_when_one_process_belongs_to_someone_else_and_ends_nothing() {
        let (mut be, procs, _) = setup(FakeShell { entries: notepad_entries(), ..FakeShell::default() });
        procs.add(100, 1, "notepad.exe", true);
        procs.add(101, 1, "notepad.exe", false);
        let r = go(&mut be, "apps.kill", &[("app", "notepad")]);
        assert_eq!(crate::testing::code(&r), "E_DENIED");
        assert!(procs.terminated.lock().unwrap().is_empty());
        *procs.denied.lock().unwrap() = vec![100];
        procs.rows.lock().unwrap().retain(|p| p.pid == 100);
        assert_eq!(crate::testing::code(&go(&mut be, "apps.kill", &[("app", "notepad")])), "E_DENIED");
    }

    #[test]
    fn windows_are_listed_set_and_focused_through_the_shell_and_read_back() {
        let shell = FakeShell { entries: notepad_entries(), ..FakeShell::default() };
        let (mut be, procs, shell) = setup(shell);
        procs.add(100, 1, "notepad.exe", true);
        shell.windows.lock().unwrap().push(notepad_window());
        *shell.focus.lock().unwrap() = Some(777);
        let list = go(&mut be, "windows.list", &[]);
        assert_eq!(list.after["focused_id"], "777");
        assert_eq!(list.after["windows"][0]["app"], "notepad");
        let set = go(
            &mut be,
            "windows.set_frame",
            &[("window_id", "777"), ("x", "0"), ("y", "0"), ("width", "400"), ("height", "300")],
        );
        assert!(set.ok, "{set:?}");
        assert_eq!(set.after["frame"], serde_json::json!({"x": 0, "y": 0, "width": 400, "height": 300}));
        let min = go(&mut be, "windows.focus", &[("window_id", "777"), ("action", "minimize")]);
        assert_eq!(min.after["minimized"], true);
        let gone = go(&mut be, "windows.inspect", &[("window_id", "5")]);
        assert_eq!(crate::testing::explanation(&gone), "the window does not exist");
    }

    #[test]
    fn a_window_with_no_known_owner_is_not_listed() {
        let (mut be, _, shell) = setup(FakeShell::default());
        shell.windows.lock().unwrap().push(notepad_window());
        assert!(be.windows().is_empty());
    }
}
