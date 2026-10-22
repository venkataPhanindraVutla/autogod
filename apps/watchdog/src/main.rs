//! Separate process from omnisd. The hotkey and the heartbeat both call
//! `Watchdog::halt`, which reaps the tool process group and releases the lock.
use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use omnis_watchdog::{HaltReport, KillError, Watchdog, DEFAULT_HEARTBEAT_TIMEOUT, KILL_CHORD};
use std::env;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

/// The shell host forwards its own kill chord as SIGUSR1. The handler only sets a flag (async-signal-safe);
/// the loop below does the halt.
static KILL_SIGNAL: AtomicBool = AtomicBool::new(false);

extern "C" fn on_kill_signal(_: libc::c_int) {
    KILL_SIGNAL.store(true, Ordering::SeqCst);
}

struct HotkeyHook {
    _manager: GlobalHotKeyManager,
}

impl HotkeyHook {
    fn register() -> Result<Self, String> {
        let manager = GlobalHotKeyManager::new().map_err(|err| err.to_string())?;
        let hotkey = HotKey::new(
            Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT),
            Code::Period,
        );
        manager.register(hotkey).map_err(|err| err.to_string())?;
        Ok(Self { _manager: manager })
    }

    fn poll(&self) -> bool {
        while let Ok(event) = GlobalHotKeyEvent::receiver().try_recv() {
            if event.state == HotKeyState::Pressed {
                return true;
            }
        }
        false
    }
}

fn main() -> ExitCode {
    let Some(pgid_text) = optional("--pgid") else {
        usage();
        return ExitCode::from(2);
    };
    let Ok(pgid) = pgid_text.parse::<u32>() else {
        usage();
        return ExitCode::from(2);
    };
    let Some(heartbeat) = optional("--heartbeat") else {
        usage();
        return ExitCode::from(2);
    };
    let Some(lock) = optional("--lock") else {
        usage();
        return ExitCode::from(2);
    };
    let timeout = optional("--timeout-ms")
        .and_then(|value| value.parse::<u64>().ok())
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_HEARTBEAT_TIMEOUT);

    let watchdog = Watchdog {
        pgid,
        heartbeat_path: PathBuf::from(heartbeat),
        lock_path: PathBuf::from(lock),
        timeout,
    };
    let hook = match HotkeyHook::register() {
        Ok(hook) => Some(hook),
        Err(err) => {
            eprintln!("hotkey {KILL_CHORD} unavailable: {err}");
            None
        }
    };

    unsafe {
        libc::signal(
            libc::SIGUSR1,
            on_kill_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
        );
    }

    loop {
        if KILL_SIGNAL.load(Ordering::SeqCst) {
            return finish(watchdog.on_hotkey());
        }
        if hook.as_ref().is_some_and(|hook| hook.poll()) {
            return finish(watchdog.on_hotkey());
        }
        if let Some(report) = watchdog.poll_heartbeat() {
            return finish(report);
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn finish(report: HaltReport) -> ExitCode {
    eprintln!(
        "halt reason={:?} lock_released={}",
        report.reason, report.lock_released
    );
    match report.kill {
        Ok(()) | Err(KillError::AlreadyDead) if report.lock_released => ExitCode::SUCCESS,
        Err(KillError::Refused) => ExitCode::from(2),
        _ => ExitCode::from(1),
    }
}

fn usage() {
    eprintln!(
        "usage: omnis-watchdog --pgid <u32> --heartbeat <path> --lock <path> [--timeout-ms <u64>]"
    );
}

fn optional(flag: &str) -> Option<String> {
    let mut args = env::args().skip(1);
    while let Some(item) = args.next() {
        if item == flag {
            return args.next();
        }
    }
    None
}
