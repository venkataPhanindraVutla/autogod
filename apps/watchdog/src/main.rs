//! Separate process from omnisd. The hotkey and the heartbeat both call
//! `Watchdog::halt`, which reaps the tool processes and releases the lock.
use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use omnis_watchdog::{group_alive, HaltReport, KillError, Watchdog, DEFAULT_HEARTBEAT_TIMEOUT, KILL_CHORD};
use std::env;
use std::path::PathBuf;
use std::process::ExitCode;
use std::thread;
use std::time::Duration;

#[cfg(unix)]
use std::sync::atomic::{AtomicBool, Ordering};

/// The shell host forwards its own kill chord as SIGUSR1 on Unix. The handler only sets a flag
/// (async-signal-safe); the loop below does the halt.
#[cfg(unix)]
static KILL_SIGNAL: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn on_kill_signal(_: libc::c_int) {
    KILL_SIGNAL.store(true, Ordering::SeqCst);
}

/// How the shell's kill chord reaches this process, and what the loop sleeps on. On Windows it is the
/// named event `Local\omnis-<user>-watchdog-halt` (ADR-0010 section 4).
struct HaltTrigger {
    #[cfg(windows)]
    event: Option<omnis_watchdog::win::HaltEvent>,
}

impl HaltTrigger {
    #[cfg(unix)]
    fn install() -> Self {
        unsafe {
            libc::signal(
                libc::SIGUSR1,
                on_kill_signal as extern "C" fn(libc::c_int) as libc::sighandler_t,
            );
        }
        HaltTrigger {}
    }

    #[cfg(windows)]
    fn install() -> Self {
        let name = omnis_platform::watchdog_event_name();
        let event = match omnis_watchdog::win::HaltEvent::open(&name) {
            Ok(event) => Some(event),
            Err(err) => {
                eprintln!("halt event {name} unavailable: {err}");
                None
            }
        };
        HaltTrigger { event }
    }

    /// Waits one tick; true when the shell asked for a halt.
    #[cfg(unix)]
    fn tick(&self) -> bool {
        thread::sleep(Duration::from_millis(50));
        KILL_SIGNAL.swap(false, Ordering::SeqCst)
    }

    #[cfg(windows)]
    fn tick(&self) -> bool {
        match &self.event {
            Some(event) => event.wait(50),
            None => {
                thread::sleep(Duration::from_millis(50));
                false
            }
        }
    }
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
    let trigger = HaltTrigger::install();

    loop {
        // The daemon is gone: nothing left to guard. The input lock path is shared with any newer daemon,
        // so it is left alone here.
        if !group_alive(pgid) {
            eprintln!("daemon group {pgid} is gone; exiting");
            return ExitCode::SUCCESS;
        }
        if hook.as_ref().is_some_and(|hook| hook.poll()) {
            return finish(watchdog.on_hotkey());
        }
        if let Some(report) = watchdog.poll_heartbeat() {
            return finish(report);
        }
        if trigger.tick() {
            let code = finish(watchdog.on_hotkey());
            // Unix: the group kill took the daemon too, so the supervisor restarts the pair. Windows: the
            // daemon survives the halt, so keep watching it instead of exiting.
            if cfg!(windows) {
                continue;
            }
            return code;
        }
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
