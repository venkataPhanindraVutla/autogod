//! Kill switch that does not live inside the harness. A hung Node process
//! cannot be trusted to release the input lock or reap the tool process group,
//! so both happen here (ARCHITECTURE §6).
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Ctrl+Opt+Shift+. — ARCHITECTURE §6. Ctrl+Shift+Esc collides with Windows
/// Task Manager, and Cmd+Opt+Esc with macOS Force Quit.
pub const KILL_CHORD: &str = "ctrl+alt+shift+period";

/// Long enough to ride out a garbage-collection pause, short enough that a
/// wedged harness does not keep the input lock.
pub const DEFAULT_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, PartialEq, Eq)]
pub enum KillError {
    /// pgid 0 or 1 is never a tool group. Refusing here is the whole check.
    Refused,
    AlreadyDead,
    Io(String),
}

#[derive(Debug, PartialEq, Eq)]
pub enum HaltReason {
    Hotkey,
    Hang,
}

#[derive(Debug)]
pub struct HaltReport {
    pub reason: HaltReason,
    pub kill: Result<(), KillError>,
    pub lock_released: bool,
}

pub struct Watchdog {
    pub pgid: u32,
    pub heartbeat_path: PathBuf,
    pub lock_path: PathBuf,
    pub timeout: Duration,
}

impl Watchdog {
    /// The OS hook calls this. Tests call it directly so they do not register
    /// a global hotkey (that needs Accessibility and would steal the chord).
    pub fn on_hotkey(&self) -> HaltReport {
        self.halt(HaltReason::Hotkey)
    }

    pub fn poll_heartbeat(&self) -> Option<HaltReport> {
        if heartbeat_is_stale(&self.heartbeat_path, self.timeout) {
            Some(self.halt(HaltReason::Hang))
        } else {
            None
        }
    }

    fn halt(&self, reason: HaltReason) -> HaltReport {
        let kill = kill_process_group(self.pgid);
        let lock_released = release_input_lock(&self.lock_path);
        HaltReport {
            reason,
            kill,
            lock_released,
        }
    }
}

pub fn kill_process_group(pgid: u32) -> Result<(), KillError> {
    if pgid <= 1 {
        return Err(KillError::Refused);
    }
    // Negative pgid is kill(2)'s process-group form. SIGKILL so a wedged
    // tool cannot catch the signal and keep the mouse.
    let rc = unsafe { libc::kill(-(pgid as i32), libc::SIGKILL) };
    if rc == 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    if err.raw_os_error() == Some(libc::ESRCH) {
        return Err(KillError::AlreadyDead);
    }
    Err(KillError::Io(err.to_string()))
}

pub fn hold_input_lock(path: &Path) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, b"held\n")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

pub fn release_input_lock(path: &Path) -> bool {
    if path.exists() {
        if fs::remove_file(path).is_err() {
            return !path.exists();
        }
    }
    !path.exists()
}

/// Missing file means the harness has not started, so we do not halt.
/// A file we cannot parse means we cannot prove the harness is alive.
fn heartbeat_is_stale(path: &Path, timeout: Duration) -> bool {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    let millis: u128 = match text.trim().parse() {
        Ok(value) => value,
        Err(_) => return true,
    };
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    now.saturating_sub(millis) > timeout.as_millis()
}

pub fn write_heartbeat(path: &Path, at: SystemTime) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let millis = at.duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    fs::write(path, millis.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::CommandExt;
    use std::process::{Child, Command};
    use std::thread;
    use std::time::Instant;

    struct Reap(Vec<Child>);

    impl Drop for Reap {
        fn drop(&mut self) {
            for child in &mut self.0 {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    fn temp_paths(name: &str) -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("omnis-watchdog-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        (dir.join("heartbeat"), dir.join("input.lock"))
    }

    fn spawn_group() -> (Child, Child, u32) {
        let leader = Command::new("sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let pgid = leader.id();
        let member = Command::new("sleep")
            .arg("30")
            .process_group(pgid as i32)
            .spawn()
            .unwrap();
        (leader, member, pgid)
    }

    fn await_dead(children: &mut [&mut Child]) {
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            let done = children.iter_mut().all(|child| child.try_wait().unwrap().is_some());
            if done {
                return;
            }
            if Instant::now() > deadline {
                panic!("process group still alive after 1s");
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn hotkey_kills_a_child_process_group_within_1s() {
        let (heartbeat, lock) = temp_paths("hotkey");
        hold_input_lock(&lock).unwrap();
        let (mut leader, mut member, pgid) = spawn_group();
        let mut reap = Reap(vec![]);
        let watchdog = Watchdog {
            pgid,
            heartbeat_path: heartbeat,
            lock_path: lock.clone(),
            timeout: Duration::from_millis(200),
        };
        let started = Instant::now();
        let report = watchdog.on_hotkey();
        await_dead(&mut [&mut leader, &mut member]);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(report.kill.is_ok());
        assert!(report.lock_released);
        assert!(!lock.exists());
        assert_eq!(report.reason, HaltReason::Hotkey);
        reap.0.push(leader);
        reap.0.push(member);
    }

    #[test]
    fn harness_hang_triggers_halt() {
        let (heartbeat, lock) = temp_paths("hang");
        hold_input_lock(&lock).unwrap();
        write_heartbeat(&heartbeat, SystemTime::now() - Duration::from_secs(30)).unwrap();
        let (mut leader, mut member, pgid) = spawn_group();
        let watchdog = Watchdog {
            pgid,
            heartbeat_path: heartbeat,
            lock_path: lock.clone(),
            timeout: Duration::from_millis(200),
        };
        let report = watchdog.poll_heartbeat().expect("stale heartbeat halts");
        await_dead(&mut [&mut leader, &mut member]);
        assert_eq!(report.reason, HaltReason::Hang);
        assert!(report.lock_released);
        assert!(!lock.exists());
        let mut reap = Reap(vec![leader, member]);
        reap.0.clear();
    }

    #[test]
    fn input_lock_released_after_kill() {
        let (heartbeat, lock) = temp_paths("lock");
        hold_input_lock(&lock).unwrap();
        let (mut leader, mut member, pgid) = spawn_group();
        let watchdog = Watchdog {
            pgid,
            heartbeat_path: heartbeat,
            lock_path: lock.clone(),
            timeout: DEFAULT_HEARTBEAT_TIMEOUT,
        };
        let report = watchdog.on_hotkey();
        await_dead(&mut [&mut leader, &mut member]);
        assert!(report.lock_released);
        assert!(!lock.exists());
        let mut reap = Reap(vec![leader, member]);
        reap.0.clear();
    }

    #[test]
    fn lock_releases_when_the_kill_is_refused() {
        let (heartbeat, lock) = temp_paths("refused");
        hold_input_lock(&lock).unwrap();
        let watchdog = Watchdog {
            pgid: 1,
            heartbeat_path: heartbeat,
            lock_path: lock.clone(),
            timeout: DEFAULT_HEARTBEAT_TIMEOUT,
        };
        let report = watchdog.on_hotkey();
        assert_eq!(report.kill, Err(KillError::Refused));
        assert!(report.lock_released);
        assert!(!lock.exists());
    }

    #[test]
    fn a_fresh_heartbeat_does_not_halt() {
        let (heartbeat, lock) = temp_paths("fresh");
        write_heartbeat(&heartbeat, SystemTime::now()).unwrap();
        let mut child = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        let watchdog = Watchdog {
            pgid: child.id(),
            heartbeat_path: heartbeat,
            lock_path: lock,
            timeout: Duration::from_secs(3),
        };
        assert!(watchdog.poll_heartbeat().is_none());
        assert!(child.try_wait().unwrap().is_none());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_missing_heartbeat_does_not_halt() {
        let (heartbeat, lock) = temp_paths("missing");
        let watchdog = Watchdog {
            pgid: 1,
            heartbeat_path: heartbeat,
            lock_path: lock,
            timeout: Duration::from_millis(1),
        };
        assert!(watchdog.poll_heartbeat().is_none());
    }

    #[test]
    fn refuses_to_signal_init_or_every_process() {
        assert_eq!(kill_process_group(0), Err(KillError::Refused));
        assert_eq!(kill_process_group(1), Err(KillError::Refused));
        assert_eq!(KILL_CHORD, "ctrl+alt+shift+period");
    }
}
