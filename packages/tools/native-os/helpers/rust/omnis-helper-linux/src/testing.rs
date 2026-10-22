//! Fakes for the unit tests of every group. Compiled into the library (not `cfg(test)`) so the
//! integration tests in `tests/` can use them too; nothing here is reachable from `main`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use omnis_helper_proto::contract::parse_tool_result;
use omnis_helper_proto::{Call, FakeRunner, MapEnv, Params, ToolResult};

use crate::host::{BatteryReading, Host, SecretError, SecretStore, SessionBus, SystemBus};

#[derive(Default)]
pub struct FakeSystemBus {
    pub backlight: Mutex<Vec<(String, u32)>>,
    pub power: Mutex<Vec<String>>,
    pub can: Mutex<HashMap<String, String>>,
    pub battery: Mutex<Option<BatteryReading>>,
    pub fail: Mutex<Option<String>>,
}

impl SystemBus for FakeSystemBus {
    fn set_backlight(&self, device: &str, value: u32) -> Result<(), String> {
        if let Some(why) = self.fail.lock().unwrap().clone() {
            return Err(why);
        }
        self.backlight.lock().unwrap().push((device.to_string(), value));
        Ok(())
    }

    fn power_can(&self, action: &str) -> Result<String, String> {
        Ok(self.can.lock().unwrap().get(action).cloned().unwrap_or_else(|| "yes".to_string()))
    }

    fn power_do(&self, action: &str) -> Result<(), String> {
        if let Some(why) = self.fail.lock().unwrap().clone() {
            return Err(why);
        }
        self.power.lock().unwrap().push(action.to_string());
        Ok(())
    }

    fn battery(&self) -> Result<Option<BatteryReading>, String> {
        if let Some(why) = self.fail.lock().unwrap().clone() {
            return Err(why);
        }
        Ok(self.battery.lock().unwrap().clone())
    }
}

#[derive(Default)]
pub struct FakeSessionBus {
    pub sent: Mutex<Vec<(String, String)>>,
    pub fail: Mutex<bool>,
}

impl SessionBus for FakeSessionBus {
    fn notify(&self, summary: &str, body: &str) -> Result<u32, String> {
        if *self.fail.lock().unwrap() {
            return Err("no notification daemon".to_string());
        }
        let mut sent = self.sent.lock().unwrap();
        sent.push((summary.to_string(), body.to_string()));
        Ok(sent.len() as u32)
    }
}

#[derive(Default)]
pub struct FakeSecrets {
    pub items: Mutex<HashMap<(String, String), Vec<u8>>>,
    pub error: Mutex<Option<String>>,
    pub locked: Mutex<bool>,
}

impl FakeSecrets {
    fn gate(&self) -> Result<(), SecretError> {
        if *self.locked.lock().unwrap() {
            return Err(SecretError::Locked);
        }
        match self.error.lock().unwrap().clone() {
            Some(why) => Err(SecretError::Unavailable(why)),
            None => Ok(()),
        }
    }
}

impl SecretStore for FakeSecrets {
    fn get(&self, service: &str, account: &str) -> Result<Option<Vec<u8>>, SecretError> {
        self.gate()?;
        Ok(self.items.lock().unwrap().get(&(service.to_string(), account.to_string())).cloned())
    }

    fn exists(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        self.gate()?;
        Ok(self.items.lock().unwrap().contains_key(&(service.to_string(), account.to_string())))
    }

    fn set(&self, service: &str, account: &str, secret: &[u8]) -> Result<(), SecretError> {
        self.gate()?;
        self.items.lock().unwrap().insert((service.to_string(), account.to_string()), secret.to_vec());
        Ok(())
    }

    fn delete(&self, service: &str, account: &str) -> Result<bool, SecretError> {
        self.gate()?;
        Ok(self.items.lock().unwrap().remove(&(service.to_string(), account.to_string())).is_some())
    }
}

/// A host wired to fakes. Keep the `Arc`s to script and inspect them.
pub struct TestHost {
    pub host: Host,
    pub runner: Arc<FakeRunner>,
    pub system: Arc<FakeSystemBus>,
    pub session: Arc<FakeSessionBus>,
    pub secrets: Arc<FakeSecrets>,
}

impl TestHost {
    pub fn new() -> Self {
        Self::with_env(MapEnv::default())
    }

    pub fn with_env(env: MapEnv) -> Self {
        let runner = Arc::new(FakeRunner::new());
        let system = Arc::new(FakeSystemBus::default());
        let session = Arc::new(FakeSessionBus::default());
        let secrets = Arc::new(FakeSecrets::default());
        let host = Host {
            env: Arc::new(env),
            runner: runner.clone(),
            system_bus: system.clone(),
            session_bus: session.clone(),
            secrets: secrets.clone(),
            proc_root: PathBuf::from("/nonexistent-proc"),
            sys_root: PathBuf::from("/nonexistent-sys"),
            settle: Duration::ZERO,
            sample: Duration::ZERO,
            wait: Duration::ZERO,
        };
        TestHost { host, runner, system, session, secrets }
    }
}

impl Default for TestHost {
    fn default() -> Self {
        Self::new()
    }
}

/// Builds a request, runs `handle`, and checks the reply against the server's contract.
pub fn call(handle: &dyn Fn(&Call) -> ToolResult, method: &str, params: &[(&str, &str)], dry_run: bool) -> ToolResult {
    let params = Params::from_pairs(params);
    let result = handle(&Call { method, params: &params, dry_run });
    assert_contract(&result);
    result
}

pub fn assert_contract(result: &ToolResult) {
    let value = result.to_value();
    assert!(parse_tool_result(Some(&value)).is_some(), "reply breaks the server contract: {value}");
}

pub fn explanation(result: &ToolResult) -> String {
    result.error.as_ref().map(|error| error.explanation.clone()).unwrap_or_default()
}

pub fn code(result: &ToolResult) -> &'static str {
    result.error.as_ref().map(|error| error.code.as_str()).unwrap_or("none")
}
