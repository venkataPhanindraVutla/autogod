//! Windows process control (ADR-0010 section 4), written so the logic compiles and is tested on every host.
//! The syscalls sit behind `JobSys`; the kill-switch order sits behind `HaltOps`. The real Win32 calls live
//! in `sys` and compile only on Windows (checked with `cargo check --target x86_64-pc-windows-msvc`).
//!
//! * The daemon and the voice helper each run in their own Job Object with `KILL_ON_JOB_CLOSE`, started with
//!   `CREATE_NEW_PROCESS_GROUP` and no console window. Closing the job (quit, crash of the host) kills the tree.
//! * Kill switch: `daemon.halt` over IPC (300 ms), then the watchdog's named event, then, if the daemon did
//!   not acknowledge, terminate the daemon's job.
use crate::supervisor::KillSwitchReport;
use std::io;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Process creation flags for every child the host starts on Windows.
pub const SPAWN_FLAGS: u32 = CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;

/// How long the daemon gets to acknowledge `daemon.halt` before its job is terminated.
pub const HALT_TIMEOUT: Duration = Duration::from_millis(300);

/// Job Object syscalls. Handles are plain integers so the trait is object safe and a fake can record calls.
pub trait JobSys: Send + Sync {
    fn create_job(&self) -> io::Result<usize>;
    /// Sets `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` on the job.
    fn set_kill_on_close(&self, job: usize) -> io::Result<()>;
    fn assign(&self, job: usize, pid: u32) -> io::Result<()>;
    fn terminate(&self, job: usize) -> io::Result<()>;
    /// Closes the handle. With KILL_ON_JOB_CLOSE this also kills whatever is still in the job.
    fn close(&self, job: usize);
}

/// Something that can kill a whole process tree at once (a job on Windows; nothing on Unix).
pub trait GroupKill: Send + Sync {
    fn kill(&self) -> bool;
}

/// One Job Object holding one child and everything it starts.
pub struct JobGroup {
    sys: Arc<dyn JobSys>,
    handle: usize,
    open: Mutex<bool>,
}

impl JobGroup {
    /// Creates the job, sets the kill-on-close limit, then puts `pid` in it. On any failure the job is
    /// closed and the error returned: a child that cannot be contained must not run.
    pub fn adopt(sys: Arc<dyn JobSys>, pid: u32) -> io::Result<JobGroup> {
        let handle = sys.create_job()?;
        let prepared = sys
            .set_kill_on_close(handle)
            .and_then(|_| sys.assign(handle, pid));
        if let Err(error) = prepared {
            sys.close(handle);
            return Err(error);
        }
        Ok(JobGroup {
            sys,
            handle,
            open: Mutex::new(true),
        })
    }
}

impl GroupKill for JobGroup {
    /// Terminates every process in the job. False when the job is already closed or the call failed.
    fn kill(&self) -> bool {
        let open = self.open.lock().unwrap();
        *open && self.sys.terminate(self.handle).is_ok()
    }
}

impl Drop for JobGroup {
    fn drop(&mut self) {
        let mut open = self.open.lock().unwrap();
        if *open {
            *open = false;
            self.sys.close(self.handle);
        }
    }
}

/// The three steps of the Windows kill switch.
pub trait HaltOps {
    /// Authenticated `daemon.halt` over IPC. True only when the daemon acknowledged inside `timeout`.
    fn send_halt(&self, timeout: Duration) -> bool;
    /// Sets `Local\omnis-<user>-watchdog-halt`.
    fn signal_watchdog(&self) -> bool;
    /// Terminates the daemon's job (the fallback when the daemon did not acknowledge).
    fn terminate_daemon(&self) -> bool;
}

/// The order is the contract: halt first, then the watchdog, then the job only if the halt was not acknowledged.
pub fn kill_sequence(ops: &dyn HaltOps) -> KillSwitchReport {
    let acknowledged = ops.send_halt(HALT_TIMEOUT);
    let watchdog_signalled = ops.signal_watchdog();
    let daemon_signalled = acknowledged || ops.terminate_daemon();
    KillSwitchReport {
        daemon_signalled,
        watchdog_signalled,
    }
}

/// Real Win32 implementations.
#[cfg(windows)]
pub mod sys {
    use super::JobSys;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, OpenProcess, SetEvent, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    pub struct WinJobSys;

    fn handle(job: usize) -> HANDLE {
        job as HANDLE
    }

    impl JobSys for WinJobSys {
        fn create_job(&self) -> io::Result<usize> {
            let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(job as usize)
        }

        fn set_kill_on_close(&self, job: usize) -> io::Result<()> {
            unsafe {
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle(job),
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    return Err(io::Error::last_os_error());
                }
            }
            Ok(())
        }

        fn assign(&self, job: usize, pid: u32) -> io::Result<()> {
            unsafe {
                let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if process.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let ok = AssignProcessToJobObject(handle(job), process);
                let error = io::Error::last_os_error();
                CloseHandle(process);
                if ok == 0 {
                    return Err(error);
                }
            }
            Ok(())
        }

        fn terminate(&self, job: usize) -> io::Result<()> {
            if unsafe { TerminateJobObject(handle(job), 1) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        fn close(&self, job: usize) {
            unsafe {
                CloseHandle(handle(job));
            }
        }
    }

    /// The watchdog's halt event. The shell creates it at start and keeps the handle for its whole life,
    /// so a `SetEvent` before the watchdog opens it is not lost with the name.
    pub struct HaltEvent(HANDLE);

    unsafe impl Send for HaltEvent {}
    unsafe impl Sync for HaltEvent {}

    impl HaltEvent {
        pub fn open(name: &str) -> io::Result<HaltEvent> {
            let wide: Vec<u16> = std::ffi::OsStr::new(name)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let event = unsafe { CreateEventW(std::ptr::null(), 0, 0, wide.as_ptr()) };
            if event.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(HaltEvent(event))
        }

        pub fn set(&self) -> bool {
            unsafe { SetEvent(self.0) != 0 }
        }
    }

    impl Drop for HaltEvent {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Records every call so the tests can assert order.
    #[derive(Default)]
    struct FakeSys {
        calls: Mutex<Vec<String>>,
        fail_assign: bool,
    }

    impl JobSys for FakeSys {
        fn create_job(&self) -> io::Result<usize> {
            self.calls.lock().unwrap().push("create".into());
            Ok(7)
        }
        fn set_kill_on_close(&self, job: usize) -> io::Result<()> {
            self.calls.lock().unwrap().push(format!("limit {job}"));
            Ok(())
        }
        fn assign(&self, job: usize, pid: u32) -> io::Result<()> {
            self.calls.lock().unwrap().push(format!("assign {job} {pid}"));
            if self.fail_assign {
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "no"))
            } else {
                Ok(())
            }
        }
        fn terminate(&self, job: usize) -> io::Result<()> {
            self.calls.lock().unwrap().push(format!("terminate {job}"));
            Ok(())
        }
        fn close(&self, job: usize) {
            self.calls.lock().unwrap().push(format!("close {job}"));
        }
    }

    fn calls(sys: &FakeSys) -> Vec<String> {
        sys.calls.lock().unwrap().clone()
    }

    #[test]
    fn children_start_in_a_new_process_group_without_a_console_window() {
        assert_eq!(CREATE_NEW_PROCESS_GROUP, 0x200);
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
        assert_eq!(SPAWN_FLAGS, 0x0800_0200);
    }

    #[test]
    fn a_job_is_limited_to_kill_on_close_before_the_child_joins_it() {
        let sys = Arc::new(FakeSys::default());
        let job = JobGroup::adopt(sys.clone(), 4242).unwrap();
        assert_eq!(calls(&sys), ["create", "limit 7", "assign 7 4242"]);
        drop(job);
        // Closing the handle is what kills the tree, so quit only has to drop the group.
        assert_eq!(calls(&sys).last().unwrap(), "close 7");
    }

    #[test]
    fn a_child_that_cannot_be_contained_is_an_error_and_leaks_no_handle() {
        let sys = Arc::new(FakeSys {
            fail_assign: true,
            ..Default::default()
        });
        assert!(JobGroup::adopt(sys.clone(), 1).is_err());
        assert_eq!(calls(&sys).last().unwrap(), "close 7");
    }

    #[test]
    fn terminate_kills_the_job_once_and_not_after_close() {
        let sys = Arc::new(FakeSys::default());
        let job = JobGroup::adopt(sys.clone(), 9).unwrap();
        assert!(job.kill());
        assert!(calls(&sys).contains(&"terminate 7".to_string()));
        drop(job);
        let closes = calls(&sys).iter().filter(|c| c.starts_with("close")).count();
        assert_eq!(closes, 1, "the handle is closed exactly once");
    }

    struct FakeOps {
        log: RefCell<Vec<&'static str>>,
        acknowledged: bool,
        watchdog_ok: bool,
        terminate_ok: bool,
        timeout: RefCell<Option<Duration>>,
    }

    impl FakeOps {
        fn new(acknowledged: bool) -> Self {
            Self {
                log: RefCell::new(Vec::new()),
                acknowledged,
                watchdog_ok: true,
                terminate_ok: true,
                timeout: RefCell::new(None),
            }
        }
    }

    impl HaltOps for FakeOps {
        fn send_halt(&self, timeout: Duration) -> bool {
            self.log.borrow_mut().push("halt");
            *self.timeout.borrow_mut() = Some(timeout);
            self.acknowledged
        }
        fn signal_watchdog(&self) -> bool {
            self.log.borrow_mut().push("event");
            self.watchdog_ok
        }
        fn terminate_daemon(&self) -> bool {
            self.log.borrow_mut().push("job");
            self.terminate_ok
        }
    }

    #[test]
    fn kill_switch_halts_then_signals_the_watchdog_and_leaves_the_job_alone_when_acknowledged() {
        let ops = FakeOps::new(true);
        let report = kill_sequence(&ops);
        assert_eq!(ops.log.borrow().as_slice(), ["halt", "event"]);
        assert_eq!(*ops.timeout.borrow(), Some(Duration::from_millis(300)));
        assert_eq!(
            report,
            KillSwitchReport {
                daemon_signalled: true,
                watchdog_signalled: true
            }
        );
    }

    #[test]
    fn kill_switch_terminates_the_daemon_job_when_the_halt_is_not_acknowledged() {
        let ops = FakeOps::new(false);
        let report = kill_sequence(&ops);
        assert_eq!(ops.log.borrow().as_slice(), ["halt", "event", "job"]);
        assert!(report.daemon_signalled && report.watchdog_signalled);
    }

    #[test]
    fn the_report_says_so_when_nothing_could_be_stopped() {
        let mut ops = FakeOps::new(false);
        ops.watchdog_ok = false;
        ops.terminate_ok = false;
        assert_eq!(
            kill_sequence(&ops),
            KillSwitchReport {
                daemon_signalled: false,
                watchdog_signalled: false
            }
        );
    }
}
