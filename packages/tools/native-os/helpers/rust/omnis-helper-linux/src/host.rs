//! Everything the Linux groups reach outside the process through: the environment, the CLI tools,
//! the two D-Bus buses, the Secret Service and the `/proc` and `/sys` trees. Tests replace each.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use omnis_helper_proto::{
    CommandError, CommandOutput, CommandRunner, CommandSpec, Environment, ProcessEnv, SystemRunner,
};

#[derive(Clone, Debug, PartialEq)]
pub struct BatteryReading {
    pub percent: f64,
    /// UPower `State`: 1 charging, 2 discharging, 3 empty, 4 fully charged, 5 pending charge, 6 pending discharge.
    pub state: u32,
    pub on_battery: bool,
    pub seconds_to_empty: i64,
    pub seconds_to_full: i64,
    /// UPower `Capacity` (full charge as a percent of design), when it reports one.
    pub capacity_percent: Option<f64>,
}

/// logind and UPower on the system bus.
pub trait SystemBus: Send + Sync {
    /// logind `Session.SetBrightness("backlight", device, value)`: works for an unprivileged session.
    fn set_backlight(&self, device: &str, value: u32) -> Result<(), String>;
    /// logind `CanSuspend|CanHibernate|CanPowerOff|CanReboot`: `yes`, `no`, `challenge` or `na`.
    fn power_can(&self, action: &str) -> Result<String, String>;
    /// logind `Suspend|Hibernate|PowerOff|Reboot(interactive = false)`.
    fn power_do(&self, action: &str) -> Result<(), String>;
    /// `None` when UPower reports no battery.
    fn battery(&self) -> Result<Option<BatteryReading>, String>;
}

/// `org.freedesktop.Notifications` on the session bus.
pub trait SessionBus: Send + Sync {
    fn notify(&self, summary: &str, body: &str) -> Result<u32, String>;
}

#[derive(Debug, PartialEq)]
pub enum SecretError {
    /// No Secret Service on the bus, or no default collection.
    Unavailable(String),
    /// The keyring is locked and could not be unlocked without a prompt.
    Locked,
    Failed(String),
}

/// A Secret Service item is addressed by the `service` and `account` attributes.
pub trait SecretStore: Send + Sync {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError>;
    fn exists(&self, service: &str, account: &str) -> Result<bool, SecretError>;
    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), SecretError>;
    /// `true` when an item was removed.
    fn delete(&self, service: &str, account: &str) -> Result<bool, SecretError>;
}

pub struct Host {
    pub env: Arc<dyn Environment>,
    pub runner: Arc<dyn CommandRunner>,
    pub system_bus: Arc<dyn SystemBus>,
    pub session_bus: Arc<dyn SessionBus>,
    pub secrets: Arc<dyn SecretStore>,
    pub proc_root: PathBuf,
    pub sys_root: PathBuf,
    /// How long a mutation waits before it reads the state back (the audio server and
    /// NetworkManager apply asynchronously). Tests use zero.
    pub settle: Duration,
    /// Window for CPU and disk rate sampling.
    pub sample: Duration,
    /// How long to wait for a launched, signalled or killed process to reach its new state.
    pub wait: Duration,
}

impl Host {
    pub fn system() -> Host {
        let env: Arc<dyn Environment> = Arc::new(ProcessEnv);
        let runner: Arc<dyn CommandRunner> = Arc::new(SystemRunner::new(env.as_ref()));
        Host {
            env,
            runner,
            system_bus: Arc::new(crate::dbus::ZbusSystem),
            session_bus: Arc::new(crate::dbus::ZbusSession),
            secrets: Arc::new(crate::dbus::SecretServiceStore),
            proc_root: PathBuf::from("/proc"),
            sys_root: PathBuf::from("/sys"),
            settle: Duration::from_millis(150),
            sample: Duration::from_millis(250),
            wait: Duration::from_secs(5),
        }
    }

    pub fn run(&self, program: &str, args: &[&str]) -> Result<CommandOutput, CommandError> {
        self.runner.run(&CommandSpec::new(program, args))
    }

    /// Runs and returns stdout only when the command exited 0.
    pub fn stdout(&self, program: &str, args: &[&str]) -> Option<String> {
        match self.run(program, args) {
            Ok(out) if out.success() => Some(out.stdout),
            _ => None,
        }
    }

    pub fn available(&self, program: &str, probe_args: &[&str]) -> bool {
        matches!(self.run(program, probe_args), Ok(out) if out.success())
    }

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

    pub fn is_wayland(&self) -> bool {
        self.var("XDG_SESSION_TYPE").is_some_and(|kind| kind.eq_ignore_ascii_case("wayland"))
            || (self.var("WAYLAND_DISPLAY").is_some() && self.var("DISPLAY").is_none())
    }

    pub fn has_display(&self) -> bool {
        self.var("DISPLAY").is_some() || self.var("WAYLAND_DISPLAY").is_some()
    }

    pub fn is_gnome(&self) -> bool {
        self.var("XDG_CURRENT_DESKTOP").is_some_and(|desktop| desktop.to_ascii_uppercase().contains("GNOME"))
    }

    pub fn uid(&self) -> u32 {
        nix::unistd::getuid().as_raw()
    }
}
