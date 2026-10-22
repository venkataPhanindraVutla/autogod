//! T-401 groups against fake backends: `search.query`, `env.user.*`, `screen.capture`,
//! `smtc.*`. Validation, read-back, error mapping and reply shapes run on any host; the live
//! Windows code behind the traits is compile-checked only.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use omnis_helper_proto::{Call, ErrorCode, Params, ToolResult};
use omnis_helper_windows::envuser::{self, Entry, EnvError, Kind, UserEnvBackend};
use omnis_helper_windows::extras::{offline, Extras};
use omnis_helper_windows::media::{self, estimate_position, pick, Action, MediaBackend, MediaError, Play, Session};
use omnis_helper_windows::screen::{self, build_dib, Area, Frame, ScreenBackend, ScreenError};
use omnis_helper_windows::search::{
    self, aqs_filter, is_windows_absolute, SearchAnswer, SearchBackend, SearchError, SearchRequest,
};
use omnis_helper_windows::testing::{assert_contract, code, explanation, TestHost};
use serde_json::{json, Value};

fn params(pairs: &[(&str, &str)]) -> Params {
    Params::from_pairs(pairs)
}

fn check(result: ToolResult) -> ToolResult {
    assert_contract(&result);
    result
}

// ---------------------------------------------------------------- search

struct FakeSearch {
    files: Vec<String>,
    error: Mutex<Option<SearchError>>,
    seen: Mutex<Vec<SearchRequest>>,
}

impl FakeSearch {
    fn new(files: &[&str]) -> FakeSearch {
        FakeSearch {
            files: files.iter().map(|f| f.to_string()).collect(),
            error: Mutex::new(None),
            seen: Mutex::new(Vec::new()),
        }
    }
}

impl SearchBackend for FakeSearch {
    fn query(&self, request: &SearchRequest) -> Result<SearchAnswer, SearchError> {
        self.seen.lock().unwrap().push(request.clone());
        if let Some(error) = self.error.lock().unwrap().take() {
            return Err(error);
        }
        Ok(SearchAnswer { files: self.files.iter().take(request.limit).cloned().collect() })
    }
}

fn search_call(be: &FakeSearch, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(search::handle(be, &Call { method: "search.query", params: &p, dry_run: dry }))
}

#[test]
fn search_lists_files_and_narrows_the_index_query() {
    let be = FakeSearch::new(&["C:\\Work\\a.md", "C:\\Work\\sub\\b.md"]);
    let r = search_call(
        &be,
        &[("root", "C:\\Work"), ("extension", "MD"), ("min_bytes", "10"), ("max_bytes", "500")],
        false,
    );
    assert!(r.ok);
    assert_eq!(r.after["files"], json!(["C:\\Work\\a.md", "C:\\Work\\sub\\b.md"]));
    assert_eq!(r.after["truncated"], json!(false));
    let seen = be.seen.lock().unwrap();
    assert_eq!(seen[0].extension.as_deref(), Some("md"));
    assert_eq!(aqs_filter(&seen[0]), "System.FileExtension:=\".md\" AND System.Size:>=10 AND System.Size:<=500");
    assert_eq!(seen[0].limit, search::MAX_FILES + 1, "one more than wanted, to know whether the list was cut");
}

#[test]
fn search_reports_truncation_instead_of_cutting_silently() {
    let be = FakeSearch::new(&["C:\\w\\1", "C:\\w\\2", "C:\\w\\3"]);
    let r = search_call(&be, &[("root", "C:\\w"), ("limit", "2")], false);
    assert_eq!(r.after["files"].as_array().unwrap().len(), 2);
    assert_eq!(r.after["truncated"], json!(true));
}

#[test]
fn search_validates_every_param_before_the_backend_runs() {
    let be = FakeSearch::new(&[]);
    for bad in [
        vec![],
        vec![("root", "relative\\dir")],
        vec![("root", "/usr/bin")],
        vec![("root", "C:\\a\\..\\b")],
        vec![("root", "C:\\a|b")],
        vec![("root", "C:\\a"), ("extension", "m d")],
        vec![("root", "C:\\a"), ("extension", "\" OR System.Size:>0")],
        vec![("root", "C:\\a"), ("min_bytes", "-1")],
        vec![("root", "C:\\a"), ("max_bytes", "lots")],
        vec![("root", "C:\\a"), ("limit", "0")],
        vec![("root", "C:\\a"), ("limit", "50001")],
    ] {
        let r = search_call(&be, &bad, false);
        assert_eq!(code(&r), "E_UNSUPPORTED", "{bad:?}");
        assert_eq!(explanation(&r), "arguments do not match the schema", "{bad:?}");
    }
    assert!(be.seen.lock().unwrap().is_empty());
    assert!(is_windows_absolute("C:/x") && is_windows_absolute("\\\\srv\\share") && !is_windows_absolute("C:x"));
}

#[test]
fn search_maps_backend_failures_to_the_closed_codes() {
    for (error, expected) in [
        (SearchError::Denied("the folder cannot be read".into()), "E_DENIED"),
        (SearchError::Unavailable("Windows Search could not be queried".into()), "E_UNSUPPORTED"),
        (SearchError::NotFound, "E_UNSUPPORTED"),
    ] {
        let be = FakeSearch::new(&[]);
        *be.error.lock().unwrap() = Some(error);
        assert_eq!(code(&search_call(&be, &[("root", "C:\\w")], false)), expected);
    }
}

// ---------------------------------------------------------------- env.user

#[derive(Default)]
struct FakeEnv {
    values: Mutex<BTreeMap<String, Entry>>,
    drop_writes: bool,
    deny_writes: bool,
    broadcasts: Mutex<u32>,
}

impl FakeEnv {
    fn with(entries: &[(&str, Kind, Option<&str>)]) -> FakeEnv {
        let env = FakeEnv::default();
        for (name, kind, value) in entries {
            env.values
                .lock()
                .unwrap()
                .insert(name.to_string(), Entry { kind: *kind, value: value.map(str::to_string) });
        }
        env
    }
}

impl UserEnvBackend for FakeEnv {
    fn names(&self) -> Result<Vec<String>, EnvError> {
        Ok(self.values.lock().unwrap().keys().cloned().collect())
    }
    fn read(&self, name: &str) -> Result<Option<Entry>, EnvError> {
        Ok(self.values.lock().unwrap().get(name).cloned())
    }
    fn write(&self, name: &str, value: &str, kind: Kind) -> Result<(), EnvError> {
        if self.deny_writes {
            return Err(EnvError::Denied("the registry refused the write".into()));
        }
        if !self.drop_writes {
            self.values.lock().unwrap().insert(name.to_string(), Entry { kind, value: Some(value.to_string()) });
        }
        Ok(())
    }
    fn delete(&self, name: &str) -> Result<bool, EnvError> {
        Ok(self.values.lock().unwrap().remove(name).is_some())
    }
    fn broadcast(&self) {
        *self.broadcasts.lock().unwrap() += 1;
    }
}

fn env_call(be: &FakeEnv, method: &'static str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(envuser::handle(be, &Call { method, params: &p, dry_run: dry }))
}

#[test]
fn env_read_lists_names_sorted_and_returns_one_value_with_its_kind() {
    let be = FakeEnv::with(&[
        ("Zed", Kind::Text, Some("z")),
        ("path", Kind::Expandable, Some("%A%;C:\\b")),
        ("Count", Kind::Other, None),
    ]);
    let names = env_call(&be, "env.user.read", &[], false);
    assert_eq!(names.after["names"], json!(["Count", "path", "Zed"]));
    let one = env_call(&be, "env.user.read", &[("name", "path")], false);
    assert_eq!(one.after, json!({"name": "path", "exists": true, "kind": "expandable", "value": "%A%;C:\\b"}));
    let other = env_call(&be, "env.user.read", &[("name", "Count")], false);
    assert_eq!(other.after, json!({"name": "Count", "exists": true, "kind": "other", "value": null}));
    let none = env_call(&be, "env.user.read", &[("name", "Nope")], false);
    assert_eq!(none.after, json!({"name": "Nope", "exists": false, "kind": null, "value": null}));
    assert_eq!(code(&env_call(&be, "env.user.read", &[("name", "bad name")], false)), "E_UNSUPPORTED");
}

#[test]
fn env_write_sets_reads_back_broadcasts_and_never_echoes_the_value() {
    let be = FakeEnv::with(&[("EDITOR", Kind::Text, Some("notepad"))]);
    let r =
        env_call(&be, "env.user.write", &[("name", "EDITOR"), ("value", "sk-secret-value"), ("kind", "string")], false);
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(r.before, json!({"exists": true, "kind": "string"}));
    assert_eq!(r.after, json!({"exists": true, "kind": "string"}));
    assert!(!serde_json::to_string(&r.to_value()).unwrap().contains("sk-secret-value"));
    assert_eq!(be.values.lock().unwrap()["EDITOR"].value.as_deref(), Some("sk-secret-value"));
    assert_eq!(*be.broadcasts.lock().unwrap(), 1);
}

#[test]
fn env_write_creates_expandable_values_and_deletes() {
    let be = FakeEnv::default();
    let r =
        env_call(&be, "env.user.write", &[("name", "Path"), ("value", "C:\\bin;%X%"), ("kind", "expandable")], false);
    assert_eq!(r.before, json!({"exists": false, "kind": null}));
    assert_eq!(r.after, json!({"exists": true, "kind": "expandable"}));
    let gone = env_call(&be, "env.user.write", &[("name", "Path"), ("delete", "true")], false);
    assert!(gone.ok);
    assert_eq!(gone.after, json!({"exists": false, "kind": null}));
    assert!(be.values.lock().unwrap().is_empty());
}

#[test]
fn env_write_dry_run_changes_nothing_and_a_non_text_value_is_never_overwritten() {
    let be = FakeEnv::with(&[("Count", Kind::Other, None)]);
    let dry = env_call(&be, "env.user.write", &[("name", "FOO"), ("value", "1")], true);
    assert!(dry.ok && dry.dry_run);
    assert!(!be.values.lock().unwrap().contains_key("FOO"));
    assert_eq!(*be.broadcasts.lock().unwrap(), 0);
    let blocked = env_call(&be, "env.user.write", &[("name", "Count"), ("value", "1")], false);
    assert_eq!(code(&blocked), "E_UNSUPPORTED");
    assert!(explanation(&blocked).contains("not a text value"));
    assert_eq!(be.values.lock().unwrap()["Count"].kind, Kind::Other);
}

#[test]
fn env_write_reports_partial_when_the_registry_does_not_confirm_and_denied_when_refused() {
    let dropping = FakeEnv { drop_writes: true, ..FakeEnv::default() };
    let r = env_call(&dropping, "env.user.write", &[("name", "FOO"), ("value", "1")], false);
    assert_eq!(code(&r), "E_PARTIAL");
    assert_eq!(*dropping.broadcasts.lock().unwrap(), 0, "nothing changed, so nobody is told");
    let denying = FakeEnv { deny_writes: true, ..FakeEnv::default() };
    assert_eq!(code(&env_call(&denying, "env.user.write", &[("name", "FOO"), ("value", "1")], false)), "E_DENIED");
}

#[test]
fn env_write_validates_names_values_and_combinations() {
    let be = FakeEnv::default();
    for bad in [
        vec![],
        vec![("name", "FOO")],
        vec![("name", "1FOO"), ("value", "x")],
        vec![("name", "FOO BAR"), ("value", "x")],
        vec![("name", "FOO"), ("value", "line\nbreak")],
        vec![("name", "FOO"), ("value", "nul\u{0}byte")],
        vec![("name", "FOO"), ("value", "x"), ("kind", "dword")],
        vec![("name", "FOO"), ("value", "x"), ("delete", "true")],
    ] {
        assert_eq!(
            explanation(&env_call(&be, "env.user.write", &bad, false)),
            "arguments do not match the schema",
            "{bad:?}"
        );
    }
    assert!(be.values.lock().unwrap().is_empty());
    assert!(envuser::valid_name("_a1") && !envuser::valid_name(&"a".repeat(129)));
}

// ---------------------------------------------------------------- screen

struct FakeScreen {
    frame: Frame,
    clipboard: Mutex<Option<Vec<u8>>>,
    grabbed: Mutex<Vec<Area>>,
    reject: Option<String>,
    clipboard_sticks: bool,
    bad_png: bool,
}

impl FakeScreen {
    fn new() -> FakeScreen {
        // 2 x 2: red, green / blue, white.
        let bgra = vec![0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0];
        FakeScreen {
            frame: Frame { width: 2, height: 2, bgra },
            clipboard: Mutex::new(None),
            grabbed: Mutex::new(Vec::new()),
            reject: None,
            clipboard_sticks: true,
            bad_png: false,
        }
    }
}

impl ScreenBackend for FakeScreen {
    fn grab(&self, area: Area) -> Result<Frame, ScreenError> {
        self.grabbed.lock().unwrap().push(area);
        match &self.reject {
            Some(why) => Err(ScreenError::Rejected(why.clone())),
            None => Ok(self.frame.clone()),
        }
    }
    fn encode_png(&self, frame: &Frame) -> Result<Vec<u8>, ScreenError> {
        let mut png = if self.bad_png { b"not a png".to_vec() } else { vec![0x89, b'P', b'N', b'G', 13, 10, 26, 10] };
        png.extend_from_slice(&(frame.width * frame.height).to_le_bytes());
        Ok(png)
    }
    fn set_clipboard_dib(&self, dib: &[u8]) -> Result<(), ScreenError> {
        if self.clipboard_sticks {
            *self.clipboard.lock().unwrap() = Some(dib.to_vec());
        }
        Ok(())
    }
    fn clipboard_has_image(&self) -> bool {
        self.clipboard.lock().unwrap().is_some()
    }
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("omnis-t401-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn screen_call(be: &FakeScreen, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(screen::handle(be, &Call { method: "screen.capture", params: &p, dry_run: dry }))
}

#[test]
fn the_dib_is_bottom_up_32_bit_and_opaque() {
    let be = FakeScreen::new();
    let dib = build_dib(&be.frame);
    assert_eq!(u32::from_le_bytes(dib[0..4].try_into().unwrap()), 40);
    assert_eq!(i32::from_le_bytes(dib[4..8].try_into().unwrap()), 2);
    assert_eq!(i32::from_le_bytes(dib[8..12].try_into().unwrap()), 2, "positive height: rows run bottom to top");
    assert_eq!(u16::from_le_bytes(dib[14..16].try_into().unwrap()), 32);
    assert_eq!(dib.len(), 40 + 16);
    // The bottom image row (blue, white) comes first, with alpha forced to 255.
    assert_eq!(&dib[40..48], &[255, 0, 0, 255, 255, 255, 255, 255]);
    assert_eq!(&dib[48..56], &[0, 0, 255, 255, 0, 255, 0, 255]);
}

#[test]
fn a_file_capture_writes_the_png_and_reads_its_size_back() {
    let dir = scratch("file");
    let dest = dir.join("shot.png");
    let be = FakeScreen::new();
    let r = screen_call(&be, &[("mode", "full"), ("target", "file"), ("dest", dest.to_str().unwrap())], false);
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(r.after["bytes"], json!(std::fs::metadata(&dest).unwrap().len()));
    assert_eq!(r.after["width"], json!(2));
    assert_eq!(r.before["output_exists"], json!(false));
    assert!(std::fs::read(&dest).unwrap().starts_with(&[0x89, b'P', b'N', b'G']));
    let again = screen_call(&be, &[("mode", "full"), ("target", "file"), ("dest", dest.to_str().unwrap())], false);
    assert_eq!(again.before["output_exists"], json!(true));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn modes_map_to_areas_and_conflicting_params_are_refused() {
    let dir = scratch("modes");
    let dest = dir.join("a.png");
    let d = dest.to_str().unwrap();
    let be = FakeScreen::new();
    screen_call(
        &be,
        &[
            ("mode", "region"),
            ("target", "file"),
            ("dest", d),
            ("x", "5"),
            ("y", "6"),
            ("width", "30"),
            ("height", "40"),
        ],
        false,
    );
    screen_call(&be, &[("mode", "window"), ("target", "file"), ("dest", d), ("window_id", "66")], false);
    screen_call(&be, &[("mode", "full"), ("target", "file"), ("dest", d)], false);
    assert_eq!(
        *be.grabbed.lock().unwrap(),
        vec![Area::Region { x: 5, y: 6, width: 30, height: 40 }, Area::Window(66), Area::Full]
    );
    let untouched = FakeScreen::new();
    for bad in [
        vec![("mode", "full"), ("target", "file")],
        vec![("mode", "full"), ("target", "clipboard"), ("dest", d)],
        vec![("mode", "full"), ("target", "file"), ("dest", d), ("window_id", "1")],
        vec![("mode", "window"), ("target", "file"), ("dest", d)],
        vec![("mode", "window"), ("target", "file"), ("dest", d), ("window_id", "1"), ("x", "0")],
        vec![
            ("mode", "region"),
            ("target", "file"),
            ("dest", d),
            ("x", "0"),
            ("y", "0"),
            ("width", "0"),
            ("height", "5"),
        ],
        vec![("mode", "region"), ("target", "file"), ("dest", d), ("x", "0"), ("y", "0"), ("width", "5")],
        vec![("mode", "screen"), ("target", "file"), ("dest", d)],
        vec![("mode", "full"), ("target", "file"), ("dest", "relative.png")],
        vec![("mode", "full"), ("target", "file"), ("dest", dir.join("a.jpg").to_str().unwrap())],
        vec![("mode", "full"), ("target", "printer")],
    ] {
        assert_eq!(explanation(&screen_call(&untouched, &bad, false)), "arguments do not match the schema", "{bad:?}");
    }
    assert!(untouched.grabbed.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_missing_folder_a_rejected_area_and_a_bad_encoder_are_reported_not_faked() {
    let dir = scratch("errors");
    let be = FakeScreen::new();
    let missing = dir.join("no-such-folder").join("a.png");
    let r = screen_call(&be, &[("mode", "full"), ("target", "file"), ("dest", missing.to_str().unwrap())], false);
    assert_eq!(code(&r), "E_UNSUPPORTED");
    assert!(explanation(&r).contains("folder"));
    assert!(be.grabbed.lock().unwrap().is_empty());

    let gone = FakeScreen { reject: Some("the window does not exist".into()), ..FakeScreen::new() };
    let r = screen_call(&gone, &[("mode", "window"), ("target", "clipboard"), ("window_id", "9")], false);
    assert_eq!(explanation(&r), "the window does not exist");

    let broken = FakeScreen { bad_png: true, ..FakeScreen::new() };
    let dest = dir.join("b.png");
    let r = screen_call(&broken, &[("mode", "full"), ("target", "file"), ("dest", dest.to_str().unwrap())], false);
    assert_eq!(code(&r), "E_UNSUPPORTED");
    assert!(!dest.exists(), "no file is written for an image that is not a PNG");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_dry_run_grabs_and_writes_nothing() {
    let dir = scratch("dry");
    let dest = dir.join("d.png");
    let be = FakeScreen::new();
    let r = screen_call(&be, &[("mode", "full"), ("target", "file"), ("dest", dest.to_str().unwrap())], true);
    assert!(r.ok && r.dry_run);
    assert!(!dest.exists());
    assert!(be.grabbed.lock().unwrap().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_clipboard_capture_puts_a_dib_on_the_clipboard_and_confirms_it() {
    let be = FakeScreen::new();
    let r = screen_call(&be, &[("mode", "full"), ("target", "clipboard")], false);
    assert!(r.ok);
    assert_eq!(r.after["clipboard_has_image"], json!(true));
    assert_eq!(be.clipboard.lock().unwrap().as_ref().unwrap().len(), 56);
    let forgetful = FakeScreen { clipboard_sticks: false, ..FakeScreen::new() };
    assert_eq!(code(&screen_call(&forgetful, &[("mode", "full"), ("target", "clipboard")], false)), "E_PARTIAL");
}

// ---------------------------------------------------------------- media

struct FakeMedia {
    sessions: Vec<Session>,
    accept: bool,
    sent: Mutex<Vec<(String, Action)>>,
    error: Option<MediaError>,
}

impl MediaBackend for FakeMedia {
    fn sessions(&self) -> Result<Vec<Session>, MediaError> {
        match &self.error {
            Some(MediaError::Unavailable(why)) => Err(MediaError::Unavailable(why.clone())),
            Some(MediaError::Failed(why)) => Err(MediaError::Failed(why.clone())),
            None => Ok(self.sessions.clone()),
        }
    }
    fn control(&self, app: &str, action: Action) -> Result<bool, MediaError> {
        self.sent.lock().unwrap().push((app.to_string(), action));
        Ok(self.accept)
    }
}

fn session(app: &str, current: bool, play: Play, title: &str) -> Session {
    Session {
        app: app.into(),
        current,
        play,
        position_seconds: Some(41.6),
        duration_seconds: Some(200.0),
        title: title.into(),
        artist: "Artist".into(),
    }
}

fn fake_media(sessions: Vec<Session>) -> FakeMedia {
    FakeMedia { sessions, accept: true, sent: Mutex::new(Vec::new()), error: None }
}

fn media_call(be: &FakeMedia, method: &'static str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(media::handle(be, &Call { method, params: &p, dry_run: dry }))
}

#[test]
fn media_state_picks_the_named_app_else_the_current_session() {
    let be = fake_media(vec![
        session("chrome.exe", false, Play::Playing, "A video"),
        session("Spotify.exe", true, Play::Paused, "A song"),
        session("AppleInc.AppleMusicWin_nzyj5cx40ttqa!App", false, Play::Paused, "An album"),
    ]);
    let current = media_call(&be, "smtc.state", &[], false);
    assert_eq!(current.after["app"], json!("Spotify.exe"));
    assert_eq!(current.after["title"], json!("A song"));
    assert_eq!(current.after["position_seconds"], json!(42));
    assert_eq!(current.after["duration_seconds"], json!(200));
    assert_eq!(current.after["state"], json!("paused"));
    let named = media_call(&be, "smtc.state", &[("app", "SPOTIFY")], false);
    assert_eq!(named.after["app"], json!("Spotify.exe"));
    let apple = media_call(&be, "smtc.state", &[("app", "applemusic")], false);
    assert_eq!(apple.after["title"], json!("An album"));
}

#[test]
fn media_pick_prefers_a_playing_session_when_nothing_is_current() {
    let sessions = vec![session("a.exe", false, Play::Paused, "x"), session("b.exe", false, Play::Playing, "y")];
    assert_eq!(pick(&sessions, None).unwrap().app, "b.exe");
    assert!(pick(&sessions, Some("zzz")).is_none());
    assert!(pick(&[], None).is_none());
}

#[test]
fn media_reports_no_session_a_changing_session_and_a_dead_service_with_reasons() {
    let none = fake_media(vec![]);
    assert!(explanation(&media_call(&none, "smtc.state", &[("app", "spotify")], false))
        .starts_with("no media session is running"));
    let changing = fake_media(vec![session("a.exe", true, Play::Other, "x")]);
    assert!(explanation(&media_call(&changing, "smtc.state", &[], false)).contains("changing or closed"));
    let dead = FakeMedia {
        error: Some(MediaError::Unavailable("the system media controls are not available".into())),
        ..fake_media(vec![])
    };
    assert_eq!(code(&media_call(&dead, "smtc.state", &[], false)), "E_UNSUPPORTED");
}

#[test]
fn media_control_sends_the_action_to_the_chosen_app_and_a_dry_run_sends_nothing() {
    let be = fake_media(vec![session("Spotify.exe", true, Play::Paused, "x")]);
    for (action, expected) in
        [("play", Action::Play), ("pause", Action::Pause), ("next", Action::Next), ("previous", Action::Previous)]
    {
        let r = media_call(&be, "smtc.control", &[("action", action)], false);
        assert!(r.ok, "{action}");
        assert_eq!(r.after, json!({"accepted": true}));
        assert_eq!(be.sent.lock().unwrap().last().unwrap(), &("Spotify.exe".to_string(), expected));
    }
    media_call(&be, "smtc.control", &[("action", "seek"), ("position_seconds", "90.5")], false);
    assert_eq!(be.sent.lock().unwrap().last().unwrap().1, Action::Seek(90.5));
    let sent = be.sent.lock().unwrap().len();
    let dry = media_call(&be, "smtc.control", &[("action", "play")], true);
    assert!(dry.ok && dry.dry_run);
    assert_eq!(be.sent.lock().unwrap().len(), sent);
}

#[test]
fn media_control_refusals_and_bad_params() {
    let refusing = FakeMedia { accept: false, ..fake_media(vec![session("a.exe", true, Play::Paused, "x")]) };
    assert_eq!(
        explanation(&media_call(&refusing, "smtc.control", &[("action", "play")], false)),
        "the app did not accept the command"
    );
    let be = fake_media(vec![session("a.exe", true, Play::Paused, "x")]);
    for bad in [
        vec![],
        vec![("action", "volume")],
        vec![("action", "seek")],
        vec![("action", "seek"), ("position_seconds", "-1")],
        vec![("action", "seek"), ("position_seconds", "100000")],
        vec![("action", "play"), ("app", "bad app!")],
        vec![("action", "play"), ("app", "")],
    ] {
        assert_eq!(
            explanation(&media_call(&be, "smtc.control", &bad, false)),
            "arguments do not match the schema",
            "{bad:?}"
        );
    }
    assert!(be.sent.lock().unwrap().is_empty());
}

#[test]
fn the_position_estimate_adds_elapsed_time_only_while_playing_and_only_when_believable() {
    let second = 10_000_000;
    assert_eq!(estimate_position(10.0, 0, 5 * second, true, 1.0), 15.0);
    assert_eq!(estimate_position(10.0, 0, 5 * second, true, 2.0), 20.0);
    assert_eq!(estimate_position(10.0, 0, 5 * second, false, 1.0), 10.0);
    assert_eq!(estimate_position(10.0, 5 * second, 0, true, 1.0), 10.0, "a timestamp from the future is ignored");
    assert_eq!(estimate_position(10.0, 0, 7 * 3600 * second, true, 1.0), 10.0, "a stale timestamp is ignored");
    assert_eq!(estimate_position(10.0, 0, 5 * second, true, 9.0), 10.0);
}

// ---------------------------------------------------------------- the whole helper

#[test]
fn the_new_methods_are_registered_and_reach_their_backends_through_the_dispatcher() {
    let t = TestHost::new();
    let search = Arc::new(FakeSearch::new(&["C:\\w\\a.txt"]));
    let extras = Extras {
        search: search.clone(),
        env_user: Arc::new(FakeEnv::default()),
        screen: Arc::new(FakeScreen::new()),
        media: Arc::new(fake_media(vec![session("Spotify.exe", true, Play::Playing, "x")])),
    };
    let dispatcher = omnis_helper_windows::build_dispatcher_with(Arc::new(t.host), extras);
    let methods = dispatcher.methods();
    let mut sorted = methods.clone();
    sorted.sort();
    assert_eq!(methods, sorted);
    for expected in ["search.query", "env.user.read", "env.user.write", "screen.capture", "smtc.state", "smtc.control"]
    {
        assert!(methods.iter().any(|m| m == expected), "{expected} is missing");
    }
    let bridge = omnis_helper_proto::Bridge::new(dispatcher);
    let reply = bridge
        .handle_line(&json!({"id": "1", "method": "search.query", "params": {"root": "C:\\w"}}).to_string())
        .unwrap();
    let value: Value = serde_json::from_str(&reply).unwrap();
    assert_eq!(value["result"]["after"]["files"], json!(["C:\\w\\a.txt"]));
    assert_eq!(search.seen.lock().unwrap().len(), 1);
}

#[test]
fn off_windows_every_new_method_says_so_instead_of_faking_a_result() {
    let extras = offline();
    let reply = |method: &'static str, pairs: &[(&str, &str)]| {
        let p = params(pairs);
        let call = Call { method, params: &p, dry_run: false };
        match method {
            "search.query" => search::handle(extras.search.as_ref(), &call),
            "env.user.read" | "env.user.write" => envuser::handle(extras.env_user.as_ref(), &call),
            "screen.capture" => screen::handle(extras.screen.as_ref(), &call),
            _ => media::handle(extras.media.as_ref(), &call),
        }
    };
    let dir = scratch("offline");
    let dest = dir.join("o.png");
    for result in [
        reply("search.query", &[("root", "C:\\w")]),
        reply("env.user.read", &[("name", "FOO")]),
        reply("env.user.write", &[("name", "FOO"), ("value", "1")]),
        reply("screen.capture", &[("mode", "full"), ("target", "file"), ("dest", dest.to_str().unwrap())]),
        reply("smtc.state", &[]),
    ] {
        assert_eq!(result.error.as_ref().map(|e| e.code), Some(ErrorCode::Unsupported));
        assert_eq!(explanation(&check(result)), omnis_helper_windows::unavailable::REASON);
    }
    let _ = std::fs::remove_dir_all(&dir);
}
