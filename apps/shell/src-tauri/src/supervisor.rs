//! Starts and keeps `omnisd` and the watchdog. The daemon is a process-group leader (the launcher refuses
//! otherwise, and the watchdog SIGKILLs that group); the watchdog gets the daemon's pgid and the same
//! heartbeat and lock paths the daemon and tools use (T-017). Either one dying tears the pair down and
//! restarts both with backoff: a daemon without its watchdog has no kill switch.
//!
//! Windows (ADR-0010 section 4): no process groups. Each child runs in its own Job Object with
//! KILL_ON_JOB_CLOSE (`winproc`), the watchdog gets the daemon's pid and terminates its descendants, and the
//! kill switch is `daemon.halt` over IPC plus the watchdog's named event.
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::ops::{Deref, DerefMut};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::voice_io::VoiceHelper;
use crate::winproc::GroupKill;
use omnis_platform::IpcToken;

#[derive(Debug, Clone)]
pub struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Clone, Copy)]
pub struct BackoffPolicy {
    pub base: Duration,
    pub max: Duration,
    /// A run at least this long counts as healthy and resets the delay.
    pub stable_after: Duration,
}

impl Default for BackoffPolicy {
    fn default() -> Self {
        Self {
            base: Duration::from_secs(1),
            max: Duration::from_secs(30),
            stable_after: Duration::from_secs(30),
        }
    }
}

impl BackoffPolicy {
    /// Delay before restart number `failures` (1-based): base, 2x, 4x ... capped at max.
    pub fn delay(&self, failures: u32) -> Duration {
        let shift = failures.saturating_sub(1).min(16);
        self.base.saturating_mul(1u32 << shift).min(self.max)
    }
}

pub fn watchdog_args(
    pgid: u32,
    heartbeat: &std::path::Path,
    lock: &std::path::Path,
) -> Vec<String> {
    vec![
        "--pgid".into(),
        pgid.to_string(),
        "--heartbeat".into(),
        heartbeat.display().to_string(),
        "--lock".into(),
        lock.display().to_string(),
    ]
}

/// A child that leads its own group: a process group on Unix, a Job Object on Windows (`job`). It derefs to
/// the `Child`, so callers use `id()`, `try_wait()` and the pipes as before.
pub struct Leader {
    child: Child,
    /// Windows only. Dropping it closes the job, which kills whatever is left in it.
    job: Option<Arc<dyn GroupKill>>,
}

impl Leader {
    /// The handle the kill switch uses from another thread.
    pub fn group_kill(&self) -> Option<Arc<dyn GroupKill>> {
        self.job.clone()
    }
}

impl Deref for Leader {
    type Target = Child;
    fn deref(&self) -> &Child {
        &self.child
    }
}

impl DerefMut for Leader {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.child
    }
}

/// Spawns as the leader of a new process group (`setpgid(0, 0)` in the child), so `kill(-pid, ..)` reaches
/// the daemon and everything it starts. stdin is closed; output goes to the host's stderr.
/// On Windows: `CREATE_NEW_PROCESS_GROUP`, no console window, and a Job Object with KILL_ON_JOB_CLOSE.
pub fn spawn_group_leader(spec: &CommandSpec) -> std::io::Result<Leader> {
    spawn_group_leader_with(spec, false)
}

/// Same, with stdin and stdout piped so the host can talk JSON lines to the child (the voice helper).
pub fn spawn_group_leader_piped(spec: &CommandSpec) -> std::io::Result<Leader> {
    spawn_group_leader_with(spec, true)
}

fn spawn_group_leader_with(spec: &CommandSpec, piped: bool) -> std::io::Result<Leader> {
    let mut command = Command::new(&spec.program);
    command
        .args(&spec.args)
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .stdin(if piped { Stdio::piped() } else { Stdio::null() })
        .stdout(if piped { Stdio::piped() } else { Stdio::null() })
        .stderr(Stdio::inherit());
    if let Some(cwd) = &spec.cwd {
        command.current_dir(cwd);
    }
    #[cfg(unix)]
    {
        command.process_group(0);
        command.spawn().map(|child| Leader { child, job: None })
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        command.creation_flags(crate::winproc::SPAWN_FLAGS);
        let mut child = command.spawn()?;
        match crate::winproc::JobGroup::adopt(Arc::new(crate::winproc::sys::WinJobSys), child.id()) {
            Ok(job) => Ok(Leader {
                child,
                job: Some(Arc::new(job)),
            }),
            Err(error) => {
                // A child that cannot be contained must not keep running.
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        }
    }
}

pub struct SupervisorConfig {
    pub daemon: CommandSpec,
    pub watchdog_program: PathBuf,
    pub heartbeat: PathBuf,
    pub lock: PathBuf,
    pub backoff: BackoffPolicy,
    pub poll: Duration,
    /// The daemon's IPC address and the per-launch token. Used by the Windows kill switch (`daemon.halt`).
    pub ipc_address: String,
    pub ipc_token: IpcToken,
}

struct Shared {
    stop: AtomicBool,
    daemon_pid: AtomicI32,
    watchdog_pid: AtomicI32,
    /// Windows: the daemon's job, so the kill switch can terminate it from another thread.
    daemon_job: Mutex<Option<Arc<dyn GroupKill>>>,
}

pub struct Supervisor {
    shared: Arc<Shared>,
    handle: Mutex<Option<JoinHandle<()>>>,
    /// The voice helper (ADR-0009). The kill switch and quit stop it together with the daemon.
    voice: Mutex<Option<Arc<VoiceHelper>>>,
    #[cfg_attr(unix, allow(dead_code))]
    ipc_address: String,
    #[cfg_attr(unix, allow(dead_code))]
    ipc_token: IpcToken,
    /// Windows: held for the host's whole life so a `SetEvent` is not lost before the watchdog opens it.
    #[cfg(windows)]
    halt_event: Option<crate::winproc::sys::HaltEvent>,
}

#[cfg(unix)]
pub(crate) fn signal(pid: i32, sig: libc::c_int) -> bool {
    pid > 1 && unsafe { libc::kill(pid, sig) } == 0
}

#[cfg(unix)]
pub(crate) fn signal_group(pgid: i32, sig: libc::c_int) -> bool {
    pgid > 1 && unsafe { libc::kill(-pgid, sig) } == 0
}

#[cfg(all(test, unix))]
pub(crate) fn alive(pid: i32) -> bool {
    pid > 1 && unsafe { libc::kill(pid, 0) } == 0
}

/// Unix: SIGTERM, wait, then SIGKILL the group. Always reaps the leader so no zombie keeps the pgid alive.
/// Windows: there is no SIGTERM for a windowless process, so the job is terminated at once.
pub(crate) fn terminate_group(child: &mut Leader, grace: Duration) {
    #[cfg(unix)]
    {
        let pgid = child.id() as i32;
        signal_group(pgid, libc::SIGTERM);
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                // The leader is gone; sweep stragglers that ignored SIGTERM.
                signal_group(pgid, libc::SIGKILL);
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
        signal_group(pgid, libc::SIGKILL);
        let _ = child.wait();
    }
    #[cfg(windows)]
    {
        let _ = grace;
        if let Some(job) = &child.job {
            job.kill();
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

#[cfg(windows)]
struct LiveHaltOps<'a> {
    supervisor: &'a Supervisor,
}

#[cfg(windows)]
impl crate::winproc::HaltOps for LiveHaltOps<'_> {
    fn send_halt(&self, timeout: Duration) -> bool {
        // A thread of its own: the caller may already be inside an async runtime.
        let address = self.supervisor.ipc_address.clone();
        let token = self.supervisor.ipc_token.clone();
        thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map(|rt| rt.block_on(crate::ipc::halt(&address, &token, timeout)))
                .unwrap_or(false)
        })
        .join()
        .unwrap_or(false)
    }

    fn signal_watchdog(&self) -> bool {
        self.supervisor
            .halt_event
            .as_ref()
            .is_some_and(|event| event.set())
    }

    fn terminate_daemon(&self) -> bool {
        self.supervisor
            .shared
            .daemon_job
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|job| job.kill())
    }
}

impl Supervisor {
    pub fn start(config: SupervisorConfig) -> Self {
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            daemon_pid: AtomicI32::new(0),
            watchdog_pid: AtomicI32::new(0),
            daemon_job: Mutex::new(None),
        });
        #[cfg(windows)]
        let halt_event = match crate::winproc::sys::HaltEvent::open(&omnis_platform::watchdog_event_name()) {
            Ok(event) => Some(event),
            Err(error) => {
                eprintln!("omnis-shell: the watchdog halt event could not be created: {error}");
                None
            }
        };
        let ipc_address = config.ipc_address.clone();
        let ipc_token = config.ipc_token.clone();
        let worker = shared.clone();
        let handle = thread::spawn(move || run(config, worker));
        Self {
            shared,
            handle: Mutex::new(Some(handle)),
            voice: Mutex::new(None),
            ipc_address,
            ipc_token,
            #[cfg(windows)]
            halt_event,
        }
    }

    pub fn attach_voice(&self, helper: Arc<VoiceHelper>) {
        *self.voice.lock().unwrap() = Some(helper);
    }

    /// Safety path, no delay on Unix: SIGUSR1 to the watchdog (kills the group, releases the lock) and SIGUSR2 to
    /// `omnisd` (aborts every running node) go out back to back, watchdog first. Task bookkeeping may
    /// finish afterwards or not at all; the kill must not wait for it. The watchdog's own hotkey stays independent.
    ///
    /// Windows: `winproc::kill_sequence` (`daemon.halt` with a 300 ms timeout, the watchdog's event, then the
    /// daemon's job if the halt was not acknowledged).
    pub fn kill_switch(&self) -> KillSwitchReport {
        #[cfg(unix)]
        let report = {
            let daemon = self.shared.daemon_pid.load(Ordering::SeqCst);
            let watchdog = self.shared.watchdog_pid.load(Ordering::SeqCst);
            let watchdog_signalled = signal(watchdog, libc::SIGUSR1);
            let daemon_signalled = signal(daemon, libc::SIGUSR2);
            KillSwitchReport {
                daemon_signalled,
                watchdog_signalled,
            }
        };
        #[cfg(windows)]
        let report = crate::winproc::kill_sequence(&LiveHaltOps { supervisor: self });
        // Audio stops at once; the helper comes back under its own backoff like the daemon does.
        if let Some(voice) = self.voice.lock().unwrap().as_ref() {
            voice.kill();
        }
        report
    }

    pub fn pids(&self) -> (i32, i32) {
        (
            self.shared.daemon_pid.load(Ordering::SeqCst),
            self.shared.watchdog_pid.load(Ordering::SeqCst),
        )
    }

    /// Stops the loop, then the watchdog first (a clean daemon exit removes the heartbeat; the watchdog must
    /// not read that as a hang), then the daemon group.
    pub fn stop(&self) {
        if let Some(voice) = self.voice.lock().unwrap().as_ref() {
            voice.stop();
        }
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.lock().unwrap().take() {
            let _ = handle.join();
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct KillSwitchReport {
    pub daemon_signalled: bool,
    pub watchdog_signalled: bool,
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.stop();
    }
}

pub(crate) fn sleep_unless(stop: &AtomicBool, total: Duration) {
    let deadline = Instant::now() + total;
    while Instant::now() < deadline && !stop.load(Ordering::SeqCst) {
        thread::sleep(Duration::from_millis(20).min(total));
    }
}

/// The daemon follows the shell out: it polls this pid and shuts down gracefully when it is gone, so a shell
/// that dies without stopping its supervisor (Ctrl+C on `tauri dev`) leaves no orphaned daemon.
pub(crate) fn daemon_spec(base: &CommandSpec, parent_pid: u32) -> CommandSpec {
    let mut spec = base.clone();
    spec.env.retain(|(key, _)| key != "OMNIS_PARENT_PID");
    spec.env
        .push(("OMNIS_PARENT_PID".into(), parent_pid.to_string()));
    spec
}

fn run(config: SupervisorConfig, shared: Arc<Shared>) {
    let mut failures: u32 = 0;
    while !shared.stop.load(Ordering::SeqCst) {
        let started = Instant::now();
        match spawn_group_leader(&daemon_spec(&config.daemon, std::process::id())) {
            Ok(mut daemon) => {
                shared
                    .daemon_pid
                    .store(daemon.id() as i32, Ordering::SeqCst);
                *shared.daemon_job.lock().unwrap() = daemon.group_kill();
                let watchdog_spec = CommandSpec {
                    program: config.watchdog_program.clone(),
                    args: watchdog_args(daemon.id(), &config.heartbeat, &config.lock),
                    cwd: None,
                    env: Vec::new(),
                };
                match spawn_group_leader(&watchdog_spec) {
                    Ok(mut watchdog) => {
                        shared
                            .watchdog_pid
                            .store(watchdog.id() as i32, Ordering::SeqCst);
                        loop {
                            if shared.stop.load(Ordering::SeqCst) {
                                terminate_group(&mut watchdog, Duration::from_secs(1));
                                shared.watchdog_pid.store(0, Ordering::SeqCst);
                                terminate_group(&mut daemon, Duration::from_secs(5));
                                shared.daemon_pid.store(0, Ordering::SeqCst);
                                *shared.daemon_job.lock().unwrap() = None;
                                return;
                            }
                            let daemon_exited = !matches!(daemon.try_wait(), Ok(None));
                            let watchdog_exited = !matches!(watchdog.try_wait(), Ok(None));
                            if daemon_exited || watchdog_exited {
                                terminate_group(&mut watchdog, Duration::from_millis(500));
                                terminate_group(&mut daemon, Duration::from_millis(500));
                                break;
                            }
                            thread::sleep(config.poll);
                        }
                    }
                    Err(error) => {
                        eprintln!("omnis-shell: watchdog could not start: {error}");
                        terminate_group(&mut daemon, Duration::from_millis(500));
                    }
                }
            }
            Err(error) => eprintln!("omnis-shell: daemon could not start: {error}"),
        }
        shared.daemon_pid.store(0, Ordering::SeqCst);
        shared.watchdog_pid.store(0, Ordering::SeqCst);
        *shared.daemon_job.lock().unwrap() = None;
        failures = if started.elapsed() >= config.backoff.stable_after {
            1
        } else {
            failures + 1
        };
        sleep_unless(&shared.stop, config.backoff.delay(failures));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::fs;

    #[cfg(unix)]
    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("omnis-sup-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn script(dir: &std::path::Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        fs::write(&path, format!("#!/bin/sh\nD=$(dirname \"$0\")\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if ok() {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        panic!("timed out waiting for {what}");
    }

    #[cfg(unix)]
    fn config(dir: &std::path::Path, daemon: PathBuf, watchdog: PathBuf) -> SupervisorConfig {
        SupervisorConfig {
            daemon: CommandSpec {
                program: daemon,
                args: vec![],
                cwd: None,
                env: vec![],
            },
            watchdog_program: watchdog,
            heartbeat: dir.join("heartbeat"),
            lock: dir.join("input.lock"),
            backoff: BackoffPolicy {
                base: Duration::from_millis(50),
                max: Duration::from_millis(200),
                stable_after: Duration::from_secs(60),
            },
            poll: Duration::from_millis(25),
            ipc_address: dir.join("omnisd.sock").display().to_string(),
            ipc_token: IpcToken::from_string("t".repeat(64)),
        }
    }

    #[test]
    fn the_daemon_is_told_the_shell_pid() {
        let base = CommandSpec {
            program: PathBuf::from("omnisd"),
            args: vec![],
            cwd: None,
            env: vec![
                ("OMNIS_PARENT_PID".into(), "stale".into()),
                ("OMNIS_SOCKET".into(), "/s".into()),
            ],
        };
        let spec = daemon_spec(&base, 4242);
        let pids: Vec<_> = spec
            .env
            .iter()
            .filter(|(k, _)| k == "OMNIS_PARENT_PID")
            .collect();
        assert_eq!(pids.len(), 1);
        assert_eq!(pids[0].1, "4242");
        assert!(spec.env.iter().any(|(k, _)| k == "OMNIS_SOCKET"));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        let policy = BackoffPolicy {
            base: Duration::from_secs(1),
            max: Duration::from_secs(8),
            stable_after: Duration::from_secs(30),
        };
        let delays: Vec<u64> = (1..=6).map(|n| policy.delay(n).as_secs()).collect();
        assert_eq!(delays, vec![1, 2, 4, 8, 8, 8]);
    }

    #[test]
    fn watchdog_gets_the_daemon_pgid_and_shared_paths() {
        let args = watchdog_args(
            4242,
            std::path::Path::new("/r/heartbeat"),
            std::path::Path::new("/r/input.lock"),
        );
        assert_eq!(
            args,
            [
                "--pgid",
                "4242",
                "--heartbeat",
                "/r/heartbeat",
                "--lock",
                "/r/input.lock"
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn starts_the_daemon_as_a_process_group_leader() {
        let dir = temp("leader");
        let daemon = script(&dir, "fake-omnisd", "exec sleep 30");
        let spec = CommandSpec {
            program: daemon,
            args: vec![],
            cwd: None,
            env: vec![],
        };
        let mut child = spawn_group_leader(&spec).unwrap();
        let pid = child.id() as i32;
        assert_eq!(
            unsafe { libc::getpgid(pid) },
            pid,
            "child must lead its own group"
        );
        assert_ne!(unsafe { libc::getpgid(pid) }, unsafe { libc::getpgid(0) });
        terminate_group(&mut child, Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn kill_switch_signals_both_at_once_and_quit_stops_both() {
        let dir = temp("kill");
        let daemon = script(&dir, "fake-omnisd", "trap 'echo usr2 >> \"$D/daemon.log\"' USR2\necho $$ > \"$D/daemon.pid\"\nwhile :; do sleep 0.05; done");
        let watchdog = script(&dir, "fake-watchdog", "trap 'echo \"usr1 $*\" >> \"$D/watchdog.log\"' USR1\necho ready > \"$D/watchdog.ready\"\nwhile :; do sleep 0.05; done");
        let supervisor = Supervisor::start(config(&dir, daemon, watchdog));
        wait_for("both processes", || {
            let (d, w) = supervisor.pids();
            d > 1 && w > 1
        });
        // Let the shell install its traps before signalling.
        wait_for("daemon pid file", || dir.join("daemon.pid").exists());
        wait_for("watchdog trap", || dir.join("watchdog.ready").exists());
        thread::sleep(Duration::from_millis(200));
        let (daemon_pid, watchdog_pid) = supervisor.pids();
        assert_eq!(unsafe { libc::getpgid(daemon_pid) }, daemon_pid);

        let sent_at = Instant::now();
        let report = supervisor.kill_switch();
        assert!(
            sent_at.elapsed() < Duration::from_millis(50),
            "no grace delay on the kill path"
        );
        assert_eq!(
            report,
            KillSwitchReport {
                daemon_signalled: true,
                watchdog_signalled: true
            }
        );
        wait_for("daemon SIGUSR2", || {
            fs::read_to_string(dir.join("daemon.log"))
                .map(|t| t.contains("usr2"))
                .unwrap_or(false)
        });
        wait_for("watchdog SIGUSR1", || {
            fs::read_to_string(dir.join("watchdog.log"))
                .map(|t| t.contains(&format!("usr1 --pgid {daemon_pid} --heartbeat")))
                .unwrap_or(false)
        });

        supervisor.stop();
        assert!(
            !alive(daemon_pid) && !alive(watchdog_pid),
            "quit must stop both"
        );
        assert_eq!(supervisor.pids(), (0, 0));
    }

    #[cfg(unix)]
    #[test]
    fn restarts_a_dying_daemon_with_backoff() {
        let dir = temp("restart");
        let daemon = script(
            &dir,
            "fake-omnisd",
            "echo start >> \"$D/starts.log\"\nexit 1",
        );
        let watchdog = script(&dir, "fake-watchdog", "while :; do sleep 0.05; done");
        let started = Instant::now();
        let supervisor = Supervisor::start(config(&dir, daemon, watchdog));
        wait_for("three starts", || {
            fs::read_to_string(dir.join("starts.log"))
                .map(|t| t.lines().count() >= 3)
                .unwrap_or(false)
        });
        // 50ms then 100ms between the first three starts: backoff, not a hot loop.
        assert!(started.elapsed() >= Duration::from_millis(150));
        supervisor.stop();
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_daemon_binary_keeps_retrying_instead_of_panicking() {
        let dir = temp("missing");
        let watchdog = script(&dir, "fake-watchdog", "while :; do sleep 0.05; done");
        let supervisor = Supervisor::start(config(&dir, dir.join("does-not-exist"), watchdog));
        thread::sleep(Duration::from_millis(300));
        assert_eq!(supervisor.pids(), (0, 0));
        supervisor.stop();
    }
}
