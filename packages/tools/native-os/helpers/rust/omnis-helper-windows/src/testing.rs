//! Fakes for the unit tests of every group. Compiled into the library (not `cfg(test)`) so the
//! integration tests in `tests/` can use them too; nothing here is reachable from `main`.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use omnis_helper_proto::contract::parse_tool_result;
use omnis_helper_proto::{Call, MapEnv, Params, ToolResult};

use crate::host::{
    BatteryReading, Hive, Host, Listener, MemoryReading, PowerApi, PrivacyApi, ProcRow, ProcessApi, Scheme,
    SecretError, SecretStore, TerminateError,
};
use crate::openurl::FakeUrls;
use crate::registry::FakeRegistry;
use crate::unavailable::Unavailable;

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

#[derive(Default)]
pub struct FakePrivacy {
    values: Mutex<HashMap<(bool, String), String>>,
}

impl FakePrivacy {
    pub fn set(&self, hive: Hive, capability: &str, value: &str) {
        self.values.lock().unwrap().insert((hive == Hive::LocalMachine, capability.to_string()), value.to_string());
    }
}

impl PrivacyApi for FakePrivacy {
    fn consent(&self, hive: Hive, capability: &str) -> Option<String> {
        self.values.lock().unwrap().get(&(hive == Hive::LocalMachine, capability.to_string())).cloned()
    }
}

/// A scripted process table. `terminate` removes the process and its record; `stubborn` pids survive.
#[derive(Default)]
pub struct FakeProcs {
    pub rows: Mutex<Vec<ProcRow>>,
    pub listeners: Mutex<Vec<Listener>>,
    pub terminated: Mutex<Vec<u32>>,
    pub stubborn: Mutex<Vec<u32>>,
    pub denied: Mutex<Vec<u32>>,
    pub me: Mutex<u32>,
}

impl FakeProcs {
    pub fn add(&self, pid: u32, ppid: u32, name: &str, owned: bool) {
        self.rows.lock().unwrap().push(ProcRow {
            pid,
            ppid,
            name: name.to_string(),
            owned,
            path: format!("C:\\Windows\\{name}"),
            ..ProcRow::default()
        });
    }
}

impl ProcessApi for FakeProcs {
    fn list(&self) -> Result<Vec<ProcRow>, String> {
        Ok(self.rows.lock().unwrap().clone())
    }

    fn listeners(&self) -> Result<Vec<Listener>, String> {
        Ok(self.listeners.lock().unwrap().clone())
    }

    fn terminate(&self, pid: u32) -> Result<(), TerminateError> {
        if self.denied.lock().unwrap().contains(&pid) {
            return Err(TerminateError::Denied);
        }
        let mut rows = self.rows.lock().unwrap();
        if !rows.iter().any(|p| p.pid == pid) {
            return Err(TerminateError::Gone);
        }
        self.terminated.lock().unwrap().push(pid);
        if !self.stubborn.lock().unwrap().contains(&pid) {
            rows.retain(|p| p.pid != pid);
        }
        Ok(())
    }

    fn alive(&self, pid: u32) -> bool {
        self.rows.lock().unwrap().iter().any(|p| p.pid == pid)
    }

    fn self_pid(&self) -> u32 {
        *self.me.lock().unwrap()
    }
}

/// A scripted power API. Counter reads pop from the front and the last value repeats.
#[derive(Default)]
pub struct FakePower {
    pub battery: Mutex<Option<BatteryReading>>,
    pub scheme: Mutex<Option<Scheme>>,
    pub scheme_error: Mutex<bool>,
    pub refuse_scheme: Mutex<bool>,
    pub sticky_scheme: Mutex<bool>,
    pub cannot: Mutex<Vec<String>>,
    pub calls: Mutex<Vec<String>>,
    pub fail: Mutex<Option<String>>,
    pub cpu: Mutex<VecDeque<Vec<(u64, u64)>>>,
    pub disk: Mutex<VecDeque<(u64, u64)>>,
    pub memory: Mutex<Option<MemoryReading>>,
}

fn next<T: Clone>(queue: &Mutex<VecDeque<T>>) -> Option<T> {
    let mut queue = queue.lock().unwrap();
    if queue.len() > 1 {
        queue.pop_front()
    } else {
        queue.front().cloned()
    }
}

impl PowerApi for FakePower {
    fn battery(&self) -> Result<Option<BatteryReading>, String> {
        if let Some(why) = self.fail.lock().unwrap().clone() {
            return Err(why);
        }
        Ok(self.battery.lock().unwrap().clone())
    }

    fn scheme(&self) -> Result<Option<Scheme>, String> {
        if *self.scheme_error.lock().unwrap() {
            return Err("no power API".to_string());
        }
        Ok(*self.scheme.lock().unwrap())
    }

    fn set_scheme(&self, scheme: Scheme) -> Result<(), String> {
        if *self.refuse_scheme.lock().unwrap() {
            return Err("refused".to_string());
        }
        self.calls.lock().unwrap().push(format!("scheme:{scheme:?}"));
        if !*self.sticky_scheme.lock().unwrap() {
            *self.scheme.lock().unwrap() = Some(scheme);
        }
        Ok(())
    }

    fn can_suspend(&self, hibernate: bool) -> bool {
        !self.cannot.lock().unwrap().contains(&(if hibernate { "hibernate" } else { "sleep" }).to_string())
    }

    fn suspend(&self, hibernate: bool) -> Result<(), String> {
        if let Some(why) = self.fail.lock().unwrap().clone() {
            return Err(why);
        }
        self.calls.lock().unwrap().push(format!("suspend:{hibernate}"));
        Ok(())
    }

    fn shutdown(&self, restart: bool, force: bool) -> Result<(), String> {
        if let Some(why) = self.fail.lock().unwrap().clone() {
            return Err(why);
        }
        self.calls.lock().unwrap().push(format!("shutdown:restart={restart},force={force}"));
        Ok(())
    }

    fn cpu_counters(&self) -> Option<Vec<(u64, u64)>> {
        next(&self.cpu)
    }

    fn memory(&self) -> Option<MemoryReading> {
        self.memory.lock().unwrap().clone()
    }

    fn disk_counters(&self) -> Option<(u64, u64)> {
        next(&self.disk)
    }
}

/// A host wired to fakes. Keep the `Arc`s to script and inspect them; swap a group's backend with
/// `*locked(&t.host.audio) = Box::new(..)`.
pub struct TestHost {
    pub host: Host,
    pub secrets: Arc<FakeSecrets>,
    pub privacy: Arc<FakePrivacy>,
    pub procs: Arc<FakeProcs>,
    pub power: Arc<FakePower>,
    pub registry: Arc<FakeRegistry>,
    pub urls: Arc<FakeUrls>,
}

impl TestHost {
    pub fn new() -> Self {
        Self::with_env(MapEnv::default())
    }

    pub fn with_env(env: MapEnv) -> Self {
        let secrets = Arc::new(FakeSecrets::default());
        let privacy = Arc::new(FakePrivacy::default());
        let procs = Arc::new(FakeProcs::default());
        *procs.me.lock().unwrap() = 4242;
        let power = Arc::new(FakePower::default());
        let registry = Arc::new(FakeRegistry::default());
        let urls = Arc::new(FakeUrls::default());
        let host = Host {
            env: Arc::new(env),
            audio: Mutex::new(Box::new(Unavailable)),
            display: Mutex::new(Box::new(Unavailable)),
            conn: Mutex::new(Box::new(Unavailable)),
            apps: Mutex::new(Box::new(Unavailable)),
            util: Mutex::new(Box::new(Unavailable)),
            secrets: secrets.clone(),
            privacy: privacy.clone(),
            procs: procs.clone(),
            power: power.clone(),
            registry: registry.clone(),
            urls: urls.clone(),
            settle: Duration::ZERO,
            sample: Duration::ZERO,
            wait: Duration::ZERO,
        };
        TestHost { host, secrets, privacy, procs, power, registry, urls }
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
