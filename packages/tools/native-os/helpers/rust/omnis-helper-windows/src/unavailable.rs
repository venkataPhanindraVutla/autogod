//! Backends for a host that is not Windows. The binary still builds and serves fixtures there (the
//! binary tests rely on that); every live read answers `E_UNSUPPORTED` with one clear reason.

use serde_json::Value;

use crate::apps::{AppRec, AppsBackend, WinChange, WinRec};
use crate::audio::{AppStream, AudioBackend, Device};
use crate::common::{Fail, Step};
use crate::connectivity::ConnBackend;
use crate::display::{DisplayBackend, Geometry, ModeInfo, Night};
use crate::host::{
    BatteryReading, Hive, Listener, MemoryReading, PowerApi, PrivacyApi, ProcRow, ProcessApi, Scheme, SecretError,
    SecretStore, TerminateError,
};
use crate::utilities::{Clip, UtilBackend};

pub const REASON: &str = "this helper reaches the system through Windows APIs and is not running on Windows";

fn fail<T>() -> Step<T> {
    Err(Fail::unsupported(REASON))
}

pub struct Unavailable;

impl AudioBackend for Unavailable {
    fn read_output(&mut self) -> Option<(i64, bool)> {
        None
    }
    fn write_output(&mut self, _volume: i64, _muted: bool) -> bool {
        false
    }
    fn inputs(&mut self) -> Vec<Device> {
        Vec::new()
    }
    fn outputs(&mut self) -> Vec<Device> {
        Vec::new()
    }
    fn default_id(&mut self, _role: &str) -> Option<String> {
        None
    }
    fn set_route(&mut self, _role: &str, _id: &str) -> Step<()> {
        fail()
    }
    fn read_gain(&mut self, _device: Option<&str>) -> Option<(i64, String)> {
        None
    }
    fn write_gain(&mut self, _device: &str, _gain: i64) -> bool {
        false
    }
    fn apps(&mut self) -> Result<Vec<AppStream>, String> {
        Err(REASON.to_string())
    }
    fn set_app_volume(&mut self, _id: &str, _volume: i64) -> bool {
        false
    }
}

impl DisplayBackend for Unavailable {
    fn read_brightness(&mut self, _target: &str, _id: Option<&str>) -> Step<i64> {
        fail()
    }
    fn write_brightness(&mut self, _target: &str, _id: Option<&str>, _percent: i64) -> Step<i64> {
        fail()
    }
    fn read_night(&mut self) -> Step<Night> {
        fail()
    }
    fn write_night(&mut self, _plan: &Night) -> Step<Night> {
        fail()
    }
    fn read_mode(&mut self, _target: &str, _id: Option<&str>) -> Step<ModeInfo> {
        fail()
    }
    fn write_mode(&mut self, _target: &str, _id: Option<&str>, _geometry: &Geometry) -> Step<ModeInfo> {
        fail()
    }
}

impl ConnBackend for Unavailable {
    fn wifi_status(&mut self) -> Step<Value> {
        fail()
    }
    fn wifi_scan(&mut self) -> Step<Value> {
        fail()
    }
    fn wifi_set_power(&mut self, _on: bool) -> Step<()> {
        fail()
    }
    fn wifi_connect(&mut self, _ssid: &str, _password: &str) -> Step<()> {
        fail()
    }
    fn wifi_disconnect(&mut self) -> Step<()> {
        fail()
    }
    fn bt_status(&mut self) -> Step<Value> {
        fail()
    }
    fn bt_set_power(&mut self, _on: bool) -> Step<()> {
        fail()
    }
    fn bt_connect(&mut self, _address: &str, _connect: bool) -> Step<()> {
        fail()
    }
    fn bt_battery(&mut self, _address: &str) -> Step<Value> {
        fail()
    }
    fn volumes(&mut self) -> Step<Value> {
        fail()
    }
    fn blockers(&mut self, _label: &str) -> Step<Value> {
        fail()
    }
    fn eject(&mut self, _label: &str) -> Step<()> {
        fail()
    }
    fn mount(&mut self, _label: &str) -> Step<()> {
        fail()
    }
}

impl AppsBackend for Unavailable {
    fn window_gate(&mut self) -> Option<Fail> {
        Some(Fail::unsupported(REASON))
    }
    fn find_app(&mut self, name: &str, bundle_id: Option<&str>) -> AppRec {
        AppRec { name: name.to_string(), bundle_id: bundle_id.unwrap_or("").to_string(), ..AppRec::default() }
    }
    fn launch(&mut self, _app: &AppRec) -> Result<bool, Fail> {
        Err(Fail::unsupported(REASON))
    }
    fn quit(&mut self, _app: &AppRec) -> Result<bool, Fail> {
        Err(Fail::unsupported(REASON))
    }
    fn kill(&mut self, _app: &AppRec) -> Result<bool, Fail> {
        Err(Fail::unsupported(REASON))
    }
    fn windows(&mut self) -> Vec<WinRec> {
        Vec::new()
    }
    fn focused_window_id(&mut self) -> Option<String> {
        None
    }
    fn apply(&mut self, _id: &str, _change: &WinChange) -> bool {
        false
    }
}

impl UtilBackend for Unavailable {
    fn read_clip(&mut self) -> Step<Clip> {
        fail()
    }
    fn write_clip(&mut self, _text: &str) -> Step<()> {
        fail()
    }
    fn notify(&mut self, _title: &str, _body: &str) -> Step<()> {
        fail()
    }
    fn focus_installed(&mut self) -> bool {
        false
    }
    fn focus_write(&mut self, _enabled: bool) -> Step<()> {
        fail()
    }
    fn focus_read(&mut self) -> Option<bool> {
        None
    }
}

impl SecretStore for Unavailable {
    fn get(&self, _service: &str, _account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        Err(SecretError::Unavailable(REASON.to_string()))
    }
    fn exists(&self, _service: &str, _account: &str) -> Result<bool, SecretError> {
        Err(SecretError::Unavailable(REASON.to_string()))
    }
    fn set(&self, _service: &str, _account: &str, _secret: &[u8]) -> Result<(), SecretError> {
        Err(SecretError::Unavailable(REASON.to_string()))
    }
    fn delete(&self, _service: &str, _account: &str) -> Result<bool, SecretError> {
        Err(SecretError::Unavailable(REASON.to_string()))
    }
}

impl PrivacyApi for Unavailable {
    fn consent(&self, _hive: Hive, _capability: &str) -> Option<String> {
        None
    }
}

impl ProcessApi for Unavailable {
    fn list(&self) -> Result<Vec<ProcRow>, String> {
        Err(REASON.to_string())
    }
    fn listeners(&self) -> Result<Vec<Listener>, String> {
        Err(REASON.to_string())
    }
    fn terminate(&self, _pid: u32) -> Result<(), TerminateError> {
        Err(TerminateError::Failed)
    }
    fn alive(&self, _pid: u32) -> bool {
        false
    }
    fn self_pid(&self) -> u32 {
        std::process::id()
    }
}

impl PowerApi for Unavailable {
    fn battery(&self) -> Result<Option<BatteryReading>, String> {
        Err(REASON.to_string())
    }
    fn scheme(&self) -> Result<Option<Scheme>, String> {
        Err(REASON.to_string())
    }
    fn set_scheme(&self, _scheme: Scheme) -> Result<(), String> {
        Err(REASON.to_string())
    }
    fn can_suspend(&self, _hibernate: bool) -> bool {
        false
    }
    fn suspend(&self, _hibernate: bool) -> Result<(), String> {
        Err(REASON.to_string())
    }
    fn shutdown(&self, _restart: bool, _force: bool) -> Result<(), String> {
        Err(REASON.to_string())
    }
    fn cpu_counters(&self) -> Option<Vec<(u64, u64)>> {
        None
    }
    fn memory(&self) -> Option<MemoryReading> {
        None
    }
    fn disk_counters(&self) -> Option<(u64, u64)> {
        None
    }
}
