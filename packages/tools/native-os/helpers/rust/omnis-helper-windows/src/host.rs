//! Everything the Windows groups reach outside the process through. Each group has one trait; the
//! live implementations live in `sys/` and are compiled on Windows only, the fakes in `testing.rs`
//! serve every other host, so the logic above these traits is unit-tested on macOS and Linux.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use omnis_helper_proto::Environment;

use crate::apps::AppsBackend;
use crate::audio::AudioBackend;
use crate::connectivity::ConnBackend;
use crate::display::DisplayBackend;
use crate::openurl::UrlOpener;
use crate::registry::RegistryApi;
use crate::utilities::UtilBackend;

// ---------------------------------------------------------------- credentials

#[derive(Debug, PartialEq)]
pub enum SecretError {
    /// The credential store could not be reached.
    Unavailable(String),
    /// Kept for parity with the Linux helper; Credential Manager is never locked.
    Locked,
    Failed(String),
}

/// A credential is addressed by `service` and `account`; Windows stores it under the target name
/// `<service>:<account>` with the account as the user name.
pub trait SecretStore: Send + Sync {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError>;
    fn exists(&self, service: &str, account: &str) -> Result<bool, SecretError>;
    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), SecretError>;
    /// `true` when an item was removed.
    fn delete(&self, service: &str, account: &str) -> Result<bool, SecretError>;
}

// ---------------------------------------------------------------- permissions

/// Which hive a `CapabilityAccessManager` consent value is read from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hive {
    CurrentUser,
    LocalMachine,
}

pub trait PrivacyApi: Send + Sync {
    /// The `Value` string ("Allow", "Deny", ...) of
    /// `Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\<capability>`.
    fn consent(&self, hive: Hive, capability: &str) -> Option<String>;
}

// ---------------------------------------------------------------- processes

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ProcRow {
    pub pid: u32,
    pub ppid: u32,
    /// Image file name, e.g. `notepad.exe`.
    pub name: String,
    pub rss_bytes: u64,
    /// Kernel plus user time in 100 ns units.
    pub cpu_100ns: u64,
    /// Full image path when the process could be opened.
    pub path: String,
    /// The process runs under this user's account.
    pub owned: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Listener {
    pub address: String,
    pub port: u16,
    pub pid: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub enum TerminateError {
    Denied,
    Gone,
    Failed,
}

pub trait ProcessApi: Send + Sync {
    fn list(&self) -> Result<Vec<ProcRow>, String>;
    fn listeners(&self) -> Result<Vec<Listener>, String>;
    /// `TerminateProcess` on one process.
    fn terminate(&self, pid: u32) -> Result<(), TerminateError>;
    fn alive(&self, pid: u32) -> bool;
    fn self_pid(&self) -> u32;
}

// ---------------------------------------------------------------- power

#[derive(Clone, Debug, PartialEq)]
pub struct BatteryReading {
    pub percent: f64,
    pub on_ac: bool,
    pub charging: bool,
    /// `None` when Windows reports the time as unknown.
    pub seconds_remaining: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scheme {
    PowerSaver,
    Balanced,
    HighPerformance,
}

#[derive(Clone, Debug, PartialEq)]
pub struct MemoryReading {
    pub used: u64,
    pub cached: u64,
    pub free: u64,
}

pub trait PowerApi: Send + Sync {
    /// `Ok(None)`: no battery.
    fn battery(&self) -> Result<Option<BatteryReading>, String>;
    /// `Ok(None)`: the active scheme is none of the three built-ins.
    fn scheme(&self) -> Result<Option<Scheme>, String>;
    fn set_scheme(&self, scheme: Scheme) -> Result<(), String>;
    /// Whether the machine can sleep or hibernate right now (`IsPwrSuspendAllowed`, `IsPwrHibernateAllowed`).
    fn can_suspend(&self, hibernate: bool) -> bool;
    fn suspend(&self, hibernate: bool) -> Result<(), String>;
    fn shutdown(&self, restart: bool, force: bool) -> Result<(), String>;
    /// Cumulative (busy, total) 100 ns counters per logical processor.
    fn cpu_counters(&self) -> Option<Vec<(u64, u64)>>;
    fn memory(&self) -> Option<MemoryReading>;
    /// Cumulative bytes (read, written) across fixed volumes.
    fn disk_counters(&self) -> Option<(u64, u64)>;
}

pub struct Host {
    pub env: Arc<dyn Environment>,
    pub audio: Mutex<Box<dyn AudioBackend + Send>>,
    pub display: Mutex<Box<dyn DisplayBackend + Send>>,
    pub conn: Mutex<Box<dyn ConnBackend + Send>>,
    pub apps: Mutex<Box<dyn AppsBackend + Send>>,
    pub util: Mutex<Box<dyn UtilBackend + Send>>,
    pub secrets: Arc<dyn SecretStore>,
    pub privacy: Arc<dyn PrivacyApi>,
    pub procs: Arc<dyn ProcessApi>,
    pub power: Arc<dyn PowerApi>,
    pub registry: Arc<dyn RegistryApi>,
    pub urls: Arc<dyn UrlOpener>,
    /// How long a mutation waits before it reads the state back (audio and radios apply asynchronously).
    pub settle: Duration,
    /// Window for CPU, disk and per-process rate sampling.
    pub sample: Duration,
    /// How long to wait for a launched or terminated process to reach its new state.
    pub wait: Duration,
}

pub fn locked<T: ?Sized>(slot: &Mutex<Box<T>>) -> MutexGuard<'_, Box<T>> {
    slot.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Host {
    pub fn settle(&self) {
        if !self.settle.is_zero() {
            std::thread::sleep(self.settle);
        }
    }

    /// True as soon as `condition` holds, checking at least once and then until `wait` has elapsed.
    pub fn wait_until(&self, condition: &mut dyn FnMut() -> bool) -> bool {
        let deadline = std::time::Instant::now() + self.wait;
        loop {
            if condition() {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    pub fn var(&self, name: &str) -> Option<String> {
        self.env.var(name)
    }
}
