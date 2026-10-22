//! Omnis desktop host (Tauri 2): tray, global shortcuts, daemon + watchdog supervision and the IPC bridge.
//! The webview gets exactly two doors: the `ipc_call` command (allowlisted methods) and host events.
pub mod allowlist;
pub mod ipc;
pub mod permissions;
pub mod reveal;
pub mod settings;
pub mod shortcuts;
pub mod supervisor;
pub mod voice_io;
pub mod winproc;

use serde_json::Value;
use shortcuts::{Action, PttGate, Role};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use omnis_platform::IpcToken;
use std::time::Duration;
use supervisor::{BackoffPolicy, CommandSpec, Supervisor, SupervisorConfig};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_notification::NotificationExt;

pub const EVENT_CHANNEL: &str = "omnis://event";
pub const PTT_CHANNEL: &str = "omnis://ptt";
pub const COMMAND_BAR_CHANNEL: &str = "omnis://command-bar";

struct HostState {
    /// The daemon's IPC address: a socket path on Unix, a pipe name on Windows.
    address: String,
    /// Per-launch secret for `ipc.hello`. Never serialised, never returned from a command.
    token: IpcToken,
    supervisor: Arc<Supervisor>,
    data_dir: PathBuf,
}

fn failure(code: &str, message: impl Into<String>) -> ipc::IpcFailure {
    ipc::IpcFailure {
        code: code.to_string(),
        message: message.into(),
    }
}

/// Settings the first-run flow reads: granted folders, the onboarding flags and the mic explainer flag.
#[tauri::command]
fn settings_get(state: State<'_, HostState>) -> Result<settings::Settings, ipc::IpcFailure> {
    settings::Settings::load(&state.data_dir)
        .map(with_voice_defaults)
        .map_err(|e| failure("E_SETTINGS", e))
}

/// The voice defaults for this OS and this install (T-420). Not persisted.
fn with_voice_defaults(settings: settings::Settings) -> settings::Settings {
    let installed = voice_io::engine_installed(
        std::env::var("OMNIS_VOICE_HELPER").ok().as_deref(),
        std::env::var("OMNIS_SPEECH_SIDECAR").ok().as_deref(),
    );
    settings.with_voice_defaults(std::env::consts::OS, installed)
}

/// Changes only the keys `SettingsPatch` names (roots and onboarding flags); anything else is rejected.
/// New roots reach the daemon the next time the host starts it.
#[tauri::command]
fn settings_patch(
    patch: settings::SettingsPatch,
    state: State<'_, HostState>,
) -> Result<settings::Settings, ipc::IpcFailure> {
    settings::Settings::patch(&state.data_dir, &patch)
        .map(with_voice_defaults)
        .map_err(|e| failure("E_SETTINGS", e))
}

/// The three chords as the user presses them, so the UI shows what is registered, not a copy.
#[tauri::command]
fn shortcut_config() -> Value {
    serde_json::json!({
        "command_bar": shortcuts::COMMAND_BAR_CHORD,
        "push_to_talk": shortcuts::PUSH_TO_TALK_CHORD,
        "kill_switch": shortcuts::KILL_SWITCH_CHORD,
    })
}

/// Native folder picker. A click starts it; `None` means the user cancelled.
#[tauri::command]
async fn pick_folder(app: AppHandle) -> Result<Option<String>, ipc::IpcFailure> {
    use tauri_plugin_dialog::DialogExt;
    let picked =
        tauri::async_runtime::spawn_blocking(move || app.dialog().file().blocking_pick_folder())
            .await
            .map_err(|_| failure("E_DIALOG", "the folder picker did not open"))?;
    match picked {
        None => Ok(None),
        Some(path) => path
            .into_path()
            .map(|p| Some(p.display().to_string()))
            .map_err(|_| failure("E_DIALOG", "that folder cannot be used")),
    }
}

/// `OMNIS_NATIVE_HELPER`, with `OMNIS_MACOS_HELPER` kept as an alias (ADR-0010 section 5).
fn native_helper() -> Option<PathBuf> {
    ["OMNIS_NATIVE_HELPER", "OMNIS_MACOS_HELPER"]
        .iter()
        .find_map(|name| std::env::var_os(name).filter(|p| !p.is_empty()))
        .map(PathBuf::from)
}

/// Reads the four grants through the main helper. It never prompts.
#[tauri::command]
async fn permissions_status() -> Result<permissions::PermissionsStatus, ipc::IpcFailure> {
    let helper = native_helper()
        .map(PathBuf::from)
        .ok_or_else(|| {
            let e = permissions::ProbeError::HelperMissing;
            failure(e.code(), e.message())
        })?;
    let fixture = std::env::var("OMNIS_PERMISSION_FIXTURE").ok();
    tauri::async_runtime::spawn_blocking(move || {
        permissions::probe(&helper, fixture.as_deref(), Duration::from_secs(5))
    })
    .await
    .map_err(|_| failure("E_PROBE_FAILED", "the permission check did not finish"))?
    .map_err(|e| failure(e.code(), e.message()))
}

/// Opens one fixed System Settings pane. The name must be one of the four permissions; nothing else is opened.
#[tauri::command]
fn open_privacy_pane(name: String, app: AppHandle) -> Result<(), ipc::IpcFailure> {
    use tauri_plugin_opener::OpenerExt;
    let url = permissions::privacy_url(&name)
        .ok_or_else(|| failure("E_INVALID_COMMAND", "unknown permission"))?;
    // The panes are macOS deep links. Elsewhere the permission is "not needed on this system".
    if !cfg!(target_os = "macos") {
        return Err(failure(
            "E_UNSUPPORTED",
            "this system has no privacy pane for that permission",
        ));
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|_| failure("E_OPEN", "System Settings did not open"))
}

#[tauri::command]
async fn ipc_call(
    method: String,
    params: Option<Value>,
    state: State<'_, HostState>,
) -> Result<Value, ipc::IpcFailure> {
    ipc::call(
        &state.address,
        &state.token,
        &method,
        params.unwrap_or(Value::Null),
    )
    .await
}

/// The only door from the webview to the voice helper: validated appendix A commands, nothing else.
/// Replies and events come back on the `voice-io` event.
#[tauri::command]
fn voice_io_send(
    cmd: Value,
    helper: State<'_, Arc<voice_io::VoiceHelper>>,
) -> Result<(), ipc::IpcFailure> {
    helper.send(&cmd).map_err(|error| ipc::IpcFailure {
        code: error.code().to_string(),
        message: error.message(),
    })
}

/// Shows an export file in the file manager (Finder, Explorer, or the Linux default). Only a file the daemon wrote under `<data dir>/exports` is accepted.
#[tauri::command]
fn reveal_export(
    path: String,
    root: State<'_, reveal::ExportsRoot>,
) -> Result<(), ipc::IpcFailure> {
    reveal::reveal(&root.0, &path).map_err(|message| ipc::IpcFailure {
        code: "E_UNSUPPORTED".to_string(),
        message: message.to_string(),
    })
}

fn repo_root() -> PathBuf {
    std::env::var_os("OMNIS_REPO_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
}

fn daemon_spec(
    settings: &settings::Settings,
    data_dir: &Path,
    address: &str,
    token: &IpcToken,
) -> CommandSpec {
    let root = repo_root();
    CommandSpec {
        program: std::env::var_os("OMNIS_NODE")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("node")),
        args: [
            "--disable-warning=ExperimentalWarning",
            "--experimental-transform-types",
            "--import",
            "./config/ts-register.mjs",
            "packages/harness/src/daemon/main.ts",
        ]
        .map(String::from)
        .to_vec(),
        cwd: Some(root),
        env: settings.daemon_env(data_dir, address, token),
    }
}

fn watchdog_program() -> PathBuf {
    if let Some(path) = std::env::var_os("OMNIS_WATCHDOG_BIN") {
        return PathBuf::from(path);
    }
    let sibling = std::env::current_exe()
        .ok()
        .and_then(|exe| {
            exe.parent()
                .map(|dir| dir.join(omnis_platform::executable_name("omnis-watchdog")))
        });
    match sibling {
        Some(path) if path.exists() => path,
        _ => PathBuf::from(omnis_platform::executable_name("omnis-watchdog")),
    }
}

fn toggle_command_bar(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit(COMMAND_BAR_CHANNEL, ());
        }
    }
}

fn apply(app: &AppHandle, action: Action, gate: &Mutex<PttGate>) {
    match action {
        Action::ToggleCommandBar => toggle_command_bar(app),
        Action::PushToTalk(phase) => {
            if let Some(phase) = gate.lock().unwrap().filter(phase) {
                let _ = app.emit(PTT_CHANNEL, shortcuts::ptt_event_payload(phase));
            }
        }
        Action::KillSwitch => {
            let _ = app.state::<HostState>().supervisor.kill_switch();
        }
    }
}

fn register_shortcuts(app: &AppHandle) -> Result<(), String> {
    let chords = [
        (shortcuts::COMMAND_BAR_CHORD, Role::CommandBar),
        (shortcuts::PUSH_TO_TALK_CHORD, Role::PushToTalk),
        (shortcuts::KILL_SWITCH_CHORD, Role::KillSwitch),
    ];
    for (chord, _) in chords {
        let shortcut = Shortcut::from_str(chord).map_err(|e| e.to_string())?;
        // A chord taken by another app must not stop the host: the watchdog keeps its own kill hook.
        if let Err(error) = app.global_shortcut().register(shortcut) {
            eprintln!("omnis-shell: could not register {chord}: {error}");
        }
    }
    Ok(())
}

pub fn run() {
    let data_dir = omnis_platform::data_dir();
    let loaded = settings::Settings::load(&data_dir).unwrap_or_else(|error| {
        eprintln!("omnis-shell: {error}; using defaults");
        settings::Settings::default()
    });
    let runtime =
        omnis_platform::runtime_dir().expect("the per-user runtime directory must be creatable");
    let address = omnis_platform::ipc_address("omnisd");
    #[cfg(unix)]
    let _ = std::fs::remove_file(&address);
    // One secret per launch: the daemon reads it from its environment, the host sends it as `ipc.hello`.
    let token = IpcToken::generate().expect("the OS random source must work");
    let supervisor = Arc::new(Supervisor::start(SupervisorConfig {
        daemon: daemon_spec(&loaded, &data_dir, &address, &token),
        watchdog_program: watchdog_program(),
        heartbeat: runtime.join("heartbeat"),
        lock: runtime.join("input.lock"),
        backoff: BackoffPolicy::default(),
        poll: Duration::from_millis(250),
        ipc_address: address.clone(),
        ipc_token: token.clone(),
    }));

    let handler_roles: Vec<(Shortcut, Role)> = [
        (shortcuts::COMMAND_BAR_CHORD, Role::CommandBar),
        (shortcuts::PUSH_TO_TALK_CHORD, Role::PushToTalk),
        (shortcuts::KILL_SWITCH_CHORD, Role::KillSwitch),
    ]
    .iter()
    .map(|(chord, role)| {
        (
            Shortcut::from_str(chord).expect("chord constants parse"),
            *role,
        )
    })
    .collect();
    let gate = Arc::new(Mutex::new(PttGate::default()));

    let stream_address = address.clone();
    let stream_token = token.clone();
    let quit_supervisor = supervisor.clone();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    let Some((_, role)) = handler_roles.iter().find(|(s, _)| s == shortcut) else {
                        return;
                    };
                    let phase = match event.state() {
                        ShortcutState::Pressed => shortcuts::Phase::Pressed,
                        ShortcutState::Released => shortcuts::Phase::Released,
                    };
                    if let Some(action) = shortcuts::route(*role, phase) {
                        apply(app, action, &gate);
                    }
                })
                .build(),
        )
        .manage(reveal::ExportsRoot(data_dir.join("exports")))
        .manage(HostState {
            address,
            token,
            supervisor,
            data_dir,
        })
        .invoke_handler(tauri::generate_handler![
            ipc_call,
            voice_io_send,
            settings_get,
            settings_patch,
            shortcut_config,
            pick_folder,
            permissions_status,
            open_privacy_pane,
            reveal_export
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            register_shortcuts(&handle)?;

            // ADR-0009: no OMNIS_VOICE_HELPER means no voice engine; the text bar keeps working.
            let voice_events = handle.clone();
            let helper = Arc::new(voice_io::VoiceHelper::start(
                voice_io::voice_spec(
                    std::env::var("OMNIS_VOICE_HELPER").ok().as_deref(),
                    std::env::var("OMNIS_SPEECH_SIDECAR").ok().as_deref(),
                ),
                BackoffPolicy::default(),
                Duration::from_millis(250),
                Arc::new(move |event: Value| {
                    let _ = voice_events.emit(voice_io::VOICE_IO_EVENT, event);
                }),
            ));
            app.state::<HostState>()
                .supervisor
                .attach_voice(helper.clone());
            app.manage(helper);

            let show = MenuItem::with_id(app, "show", "Show Omnis", true, None::<&str>)?;
            let kill = MenuItem::with_id(app, "kill", "Kill switch", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &kill, &quit])?;
            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Omnis")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show" => toggle_command_bar(app),
                    "kill" => {
                        let supervisor = app.state::<HostState>().supervisor.clone();
                        std::thread::spawn(move || {
                            let _ = supervisor.kill_switch();
                        });
                    }
                    "quit" => {
                        quit_supervisor.stop();
                        app.exit(0);
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;

            // Launching opens the window (the tray icon can sit behind the notch); closing it keeps Omnis in the tray.
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }

            // Daemon events go to the webview; the ones that need the user also notify while the window is hidden.
            let events_handle = handle.clone();
            tauri::async_runtime::spawn(ipc::stream_events(stream_address, stream_token, move |event: Value| {
                if let Some((title, body)) = ipc::notification_for(&event) {
                    let hidden = events_handle
                        .get_webview_window("main")
                        .map(|w| !w.is_visible().unwrap_or(false))
                        .unwrap_or(true);
                    if hidden {
                        let _ = events_handle
                            .notification()
                            .builder()
                            .title(title)
                            .body(body)
                            .show();
                    }
                }
                let _ = events_handle.emit(EVENT_CHANNEL, event);
            }));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Omnis shell");

    app.run(|app, event| match event {
        // Closing the window hides it; the app lives in the tray until Quit.
        tauri::RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { api, .. },
            label,
            ..
        } => {
            api.prevent_close();
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.hide();
            }
        }
        tauri::RunEvent::Exit => app.state::<HostState>().supervisor.stop(),
        _ => {}
    });
}
