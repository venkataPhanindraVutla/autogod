//! net.*, storage.*: Wi-Fi (Native Wifi API), Bluetooth and airplane mode (`Windows.Devices.Radios`),
//! removable storage (`CM_Request_Device_Eject`, Restart Manager for blockers). Live backend:
//! `sys/connectivity.rs`, Windows only.
//!
//! A Wi-Fi password arrives as a request param and goes into an in-memory temporary profile handed
//! to `WlanConnect`. It is never in argv, never echoed in a result, and no profile is stored.
//! `input.*` has no Windows backend in this helper, so it is not advertised.
//! Fixture: `OMNIS_CONNECTIVITY_FIXTURE` (a JSON file the helper reads and writes, as in Swift).

use std::path::{Path, PathBuf};

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{change, schema, Fail, Step, CALLER_UNDO, PLAN_REASON, READ_REASON};
use crate::host::{locked, Host};

pub const METHODS: &[&str] = &[
    "net.wifi.status",
    "net.wifi.scan",
    "net.wifi.set_power",
    "net.wifi.connect",
    "net.wifi.disconnect",
    "net.bluetooth.status",
    "net.bluetooth.scan",
    "net.bluetooth.set_power",
    "net.bluetooth.connect",
    "net.bluetooth.disconnect",
    "net.bluetooth.battery",
    "net.radios.read",
    "net.radios.set",
    "storage.volumes",
    "storage.blockers",
    "storage.eject",
    "storage.mount",
];

pub trait ConnBackend {
    fn wifi_status(&mut self) -> Step<Value>;
    fn wifi_scan(&mut self) -> Step<Value>;
    fn wifi_set_power(&mut self, on: bool) -> Step<()>;
    fn wifi_connect(&mut self, ssid: &str, password: &str) -> Step<()>;
    fn wifi_disconnect(&mut self) -> Step<()>;
    fn bt_status(&mut self) -> Step<Value>;
    fn bt_set_power(&mut self, on: bool) -> Step<()>;
    fn bt_connect(&mut self, address: &str, connect: bool) -> Step<()>;
    fn bt_battery(&mut self, address: &str) -> Step<Value>;
    fn radios(&mut self) -> Step<Value> {
        let wifi = self.wifi_status()?;
        let bt = self.bt_status()?;
        Ok(json!({
            "wifi": wifi.get("power").cloned().unwrap_or(json!("off")),
            "bluetooth": bt.get("power").cloned().unwrap_or(json!("off")),
        }))
    }
    fn radios_set(&mut self, wifi_on: bool, bt_on: bool) -> Step<()> {
        self.wifi_set_power(wifi_on)?;
        // The Wi-Fi half is already applied: a failure now is a partial change, never a clean failure.
        self.bt_set_power(bt_on)
            .map_err(|f| Fail::new(if f.code == ErrorCode::Denied { f.code } else { ErrorCode::Partial }, f.text))
    }
    fn volumes(&mut self) -> Step<Value>;
    fn blockers(&mut self, label: &str) -> Step<Value>;
    fn eject(&mut self, label: &str) -> Step<()>;
    fn mount(&mut self, label: &str) -> Step<()>;
}

#[derive(Default)]
pub struct Connectivity;

impl Connectivity {
    pub fn handle(&self, host: &Host, call: &Call) -> ToolResult {
        match omnis_helper_proto::fixture::path(host.env.as_ref(), "connectivity") {
            Some(path) => match FixtureConn::load(&path) {
                Err(why) => ToolResult::unsupported(call.dry_run, why),
                Ok(mut fixture) => dispatch(&mut fixture, call, &|| {}),
            },
            None => dispatch(&mut **locked(&host.conn), call, &|| host.settle()),
        }
    }
}

// ---------------------------------------------------------------- validation

pub fn is_mac(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 17 && b.iter().enumerate().all(|(i, c)| if i % 3 == 2 { *c == b':' } else { c.is_ascii_hexdigit() })
}

/// One path component of safe characters (the TypeScript `parseVolume` rule).
pub fn is_label(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() || chars.len() > 64 || !chars[0].is_ascii_alphanumeric() {
        return false;
    }
    if !chars.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-')) {
        return false;
    }
    if matches!(chars.last(), Some(' ' | '.')) {
        return false;
    }
    !text.contains("..")
}

fn set_field(state: &Value, key: &str, value: Value) -> Value {
    let mut map = state.as_object().cloned().unwrap_or_default();
    map.insert(key.to_string(), value);
    Value::Object(map)
}

fn clear_wifi_link(state: &Value) -> Value {
    let mut next = state.clone();
    for key in ["ssid", "ip", "gateway", "subnet"] {
        next = set_field(&next, key, Value::Null);
    }
    next
}

fn list<'a>(state: &'a Value, key: &str) -> &'a [Value] {
    state.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn power_text(on: bool) -> &'static str {
    if on {
        "on"
    } else {
        "off"
    }
}

fn read_result(dry: bool, step: Step<Value>) -> ToolResult {
    match step {
        Ok(after) => ToolResult::ok(dry, Value::Null, after, READ_REASON),
        Err(fail) => fail.into_result(dry),
    }
}

// ---------------------------------------------------------------- dispatch

pub fn dispatch<B: ConnBackend + ?Sized>(be: &mut B, call: &Call, settle: &dyn Fn()) -> ToolResult {
    let dry = call.dry_run;
    let p = call.params;
    let go =
        |be: &mut B,
         read: &dyn Fn(&mut B) -> Step<Value>,
         plan: &dyn Fn(&Value) -> Value,
         apply: &dyn Fn(&mut B) -> Step<()>,
         check: &dyn Fn(&Value, &Value) -> bool| change(be, dry, read, plan, apply, settle, check, CALLER_UNDO);
    match call.method {
        "net.wifi.status" => read_result(dry, be.wifi_status()),
        "net.wifi.scan" => read_result(dry, be.wifi_scan()),
        "net.wifi.set_power" => {
            let Some(on) = p.bool("enabled") else { return schema(dry) };
            go(
                be,
                &|b| b.wifi_status(),
                &|s| set_field(s, "power", json!(power_text(on))),
                &|b| b.wifi_set_power(on),
                &|_, after| after["power"] == json!(power_text(on)),
            )
        }
        "net.wifi.connect" => {
            let (Some(ssid), Some(password)) = (p.str("ssid"), p.str("password")) else { return schema(dry) };
            if ssid.is_empty() || ssid.len() > 32 || password.is_empty() {
                return schema(dry);
            }
            go(
                be,
                &|b| b.wifi_status(),
                &|s| set_field(s, "ssid", json!(ssid)),
                &|b| b.wifi_connect(ssid, password),
                &|_, after| after["ssid"] == json!(ssid),
            )
        }
        "net.wifi.disconnect" => {
            go(be, &|b| b.wifi_status(), &clear_wifi_link, &|b| b.wifi_disconnect(), &|_, after| {
                after["ssid"].is_null()
            })
        }
        "net.bluetooth.status" | "net.bluetooth.scan" => read_result(dry, be.bt_status()),
        "net.bluetooth.set_power" => {
            let Some(on) = p.bool("enabled") else { return schema(dry) };
            go(
                be,
                &|b| b.bt_status(),
                &|s| set_field(s, "power", json!(power_text(on))),
                &|b| b.bt_set_power(on),
                &|_, after| after["power"] == json!(power_text(on)),
            )
        }
        "net.bluetooth.connect" | "net.bluetooth.disconnect" => {
            let Some(address) = p.str("address").filter(|a| is_mac(a)) else { return schema(dry) };
            let connect = call.method == "net.bluetooth.connect";
            go(
                be,
                &|b| b.bt_status(),
                &|s| plan_device(s, address, connect),
                &|b| b.bt_connect(address, connect),
                &|_, after| {
                    list(after, "devices").iter().any(|d| {
                        d["address"].as_str().is_some_and(|a| a.eq_ignore_ascii_case(address))
                            && d["connected"] == json!(connect)
                    })
                },
            )
        }
        "net.bluetooth.battery" => {
            let Some(address) = p.str("address").filter(|a| is_mac(a)) else { return schema(dry) };
            read_result(dry, be.bt_battery(address))
        }
        "net.radios.read" => read_result(dry, be.radios()),
        "net.radios.set" => {
            let (Some(wifi), Some(bluetooth)) = (
                p.str("wifi").filter(|v| *v == "on" || *v == "off"),
                p.str("bluetooth").filter(|v| *v == "on" || *v == "off"),
            ) else {
                return schema(dry);
            };
            go(
                be,
                &|b| b.radios(),
                &|s| set_field(&set_field(s, "wifi", json!(wifi)), "bluetooth", json!(bluetooth)),
                &|b| b.radios_set(wifi == "on", bluetooth == "on"),
                &|_, after| after["wifi"] == json!(wifi) && after["bluetooth"] == json!(bluetooth),
            )
        }
        "storage.volumes" => read_result(dry, be.volumes()),
        "storage.blockers" => {
            let Some(label) = p.str("label").filter(|l| is_label(l)) else { return schema(dry) };
            read_result(dry, be.blockers(label))
        }
        "storage.eject" | "storage.mount" => {
            let Some(label) = p.str("label").filter(|l| is_label(l)) else { return schema(dry) };
            volume_write(be, label, call.method == "storage.mount", dry, settle)
        }
        _ => ToolResult::unsupported(dry, "the helper does not implement that method"),
    }
}

fn plan_device(state: &Value, address: &str, connected: bool) -> Value {
    let devices: Vec<Value> = list(state, "devices")
        .iter()
        .map(|d| {
            if d["address"].as_str().is_some_and(|a| a.eq_ignore_ascii_case(address)) {
                set_field(d, "connected", json!(connected))
            } else {
                d.clone()
            }
        })
        .collect();
    set_field(state, "devices", Value::Array(devices))
}

fn has_label(state: &Value, label: &str) -> bool {
    list(state, "volumes").iter().any(|row| row["label"].as_str() == Some(label))
}

fn volume_write<B: ConnBackend + ?Sized>(
    be: &mut B,
    label: &str,
    mounted: bool,
    dry: bool,
    settle: &dyn Fn(),
) -> ToolResult {
    let before = match be.volumes() {
        Ok(state) => state,
        Err(fail) => return fail.into_result(dry),
    };
    let planned = if mounted {
        if has_label(&before, label) {
            before.clone()
        } else {
            let mut rows = list(&before, "volumes").to_vec();
            rows.push(json!({"label": label}));
            set_field(&before, "volumes", Value::Array(rows))
        }
    } else {
        let rows: Vec<Value> =
            list(&before, "volumes").iter().filter(|r| r["label"].as_str() != Some(label)).cloned().collect();
        set_field(&before, "volumes", Value::Array(rows))
    };
    if dry {
        return ToolResult::ok(true, before, planned, PLAN_REASON);
    }
    if mounted == has_label(&before, label) {
        return ToolResult::ok(false, before.clone(), before, "the volume is already in that state");
    }
    if !mounted {
        // Never eject under a process that still holds a file open, even if the caller skipped the check.
        if let Ok(held) = be.blockers(label) {
            if !list(&held, "blockers").is_empty() {
                return ToolResult::denied(false, "the volume has open files").with_before(before);
            }
        }
    }
    let applied = if mounted { be.mount(label) } else { be.eject(label) };
    if let Err(fail) = applied {
        return fail.into_result_before(false, before);
    }
    settle();
    match be.volumes() {
        Err(fail) => fail.into_result_before(false, before),
        Ok(after) if has_label(&after, label) != mounted => {
            ToolResult::fail(false, ErrorCode::Partial, "the volume did not reach the requested state")
                .with_before(before)
                .with_after(after)
        }
        Ok(after) => ToolResult::ok(false, before, after, CALLER_UNDO),
    }
}

// ---------------------------------------------------------------- fixture

/// The Swift fixture: `{"wifi":{power,ssid,ip,gateway,subnet,networks:[{ssid,rssi,security,psk}]},
/// "bluetooth":{power,devices:[..]},"input":{..},"volumes":[{label,mounted,blockers:[{pid,name}]}]}`.
/// Writes go back to the file.
pub struct FixtureConn {
    path: PathBuf,
    state: Value,
}

impl FixtureConn {
    pub fn load(path: &Path) -> Result<FixtureConn, String> {
        let state = omnis_helper_proto::fixture::read_file(path).map_err(|why| format!("connectivity {why}"))?;
        if !state.is_object() {
            return Err("connectivity fixture could not be read".to_string());
        }
        Ok(FixtureConn { path: path.to_path_buf(), state })
    }

    fn section(&self, name: &str) -> Value {
        self.state.get(name).cloned().unwrap_or_else(|| json!({}))
    }

    fn store(&mut self, name: &str, value: Value) -> Step<()> {
        self.state = set_field(&self.state, name, value);
        let temp = self.path.with_extension("tmp");
        std::fs::write(&temp, self.state.to_string())
            .and_then(|_| std::fs::rename(&temp, &self.path))
            .map_err(|_| Fail::unsupported("connectivity fixture could not be written"))
    }

    fn volume_rows(&self) -> Vec<Value> {
        list(&self.state, "volumes").to_vec()
    }
}

impl ConnBackend for FixtureConn {
    fn wifi_status(&mut self) -> Step<Value> {
        let wifi = self.section("wifi");
        let power = wifi["power"].as_str().unwrap_or("off").to_string();
        let on = power == "on";
        let field = |key: &str| if on { wifi.get(key).cloned().unwrap_or(Value::Null) } else { Value::Null };
        Ok(
            json!({"power": power, "ssid": field("ssid"), "ip": field("ip"), "gateway": field("gateway"), "subnet": field("subnet")}),
        )
    }

    fn wifi_scan(&mut self) -> Step<Value> {
        let wifi = self.section("wifi");
        if wifi["power"].as_str() != Some("on") {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        // The fixture's own `psk` field must not leave the helper.
        let networks: Vec<Value> = list(&wifi, "networks")
            .iter()
            .filter_map(|row| {
                Some(json!({"ssid": row["ssid"].as_str()?, "rssi": row.get("rssi").cloned().unwrap_or(json!(-70)), "security": row.get("security").cloned().unwrap_or(json!("unknown"))}))
            })
            .collect();
        Ok(json!({"networks": networks}))
    }

    fn wifi_set_power(&mut self, on: bool) -> Step<()> {
        let mut wifi = set_field(&self.section("wifi"), "power", json!(power_text(on)));
        if !on {
            wifi = clear_wifi_link(&wifi);
        }
        self.store("wifi", wifi)
    }

    fn wifi_connect(&mut self, ssid: &str, password: &str) -> Step<()> {
        let wifi = self.section("wifi");
        if wifi["power"].as_str() != Some("on") {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        let Some(net) = list(&wifi, "networks").iter().find(|n| n["ssid"].as_str() == Some(ssid)).cloned() else {
            return Err(Fail::unsupported("the network was not found"));
        };
        if net["psk"].as_str().is_some_and(|psk| psk != password) {
            return Err(Fail::denied("the network refused the credential"));
        }
        let mut next = set_field(&wifi, "ssid", json!(ssid));
        next = set_field(&next, "ip", net.get("ip").cloned().unwrap_or(json!("192.168.1.20")));
        next = set_field(&next, "gateway", net.get("gateway").cloned().unwrap_or(json!("192.168.1.1")));
        next = set_field(&next, "subnet", net.get("subnet").cloned().unwrap_or(json!("255.255.255.0")));
        self.store("wifi", next)
    }

    fn wifi_disconnect(&mut self) -> Step<()> {
        let wifi = clear_wifi_link(&self.section("wifi"));
        self.store("wifi", wifi)
    }

    fn bt_status(&mut self) -> Step<Value> {
        let bt = self.section("bluetooth");
        Ok(
            json!({"power": bt["power"].as_str().unwrap_or("off"), "devices": bt.get("devices").cloned().unwrap_or(json!([]))}),
        )
    }

    fn bt_set_power(&mut self, on: bool) -> Step<()> {
        let mut bt = set_field(&self.section("bluetooth"), "power", json!(power_text(on)));
        if !on {
            let devices: Vec<Value> =
                list(&bt, "devices").iter().map(|d| set_field(d, "connected", json!(false))).collect();
            bt = set_field(&bt, "devices", Value::Array(devices));
        }
        self.store("bluetooth", bt)
    }

    fn bt_connect(&mut self, address: &str, connect: bool) -> Step<()> {
        let bt = self.section("bluetooth");
        if bt["power"].as_str() != Some("on") {
            return Err(Fail::denied("Bluetooth radio is off"));
        }
        if !list(&bt, "devices").iter().any(|d| d["address"].as_str().is_some_and(|a| a.eq_ignore_ascii_case(address)))
        {
            return Err(Fail::unsupported("no paired device matches"));
        }
        let next = plan_device(&bt, address, connect);
        self.store("bluetooth", next)
    }

    fn bt_battery(&mut self, address: &str) -> Step<Value> {
        let bt = self.section("bluetooth");
        match list(&bt, "devices")
            .iter()
            .find(|d| d["address"].as_str().is_some_and(|a| a.eq_ignore_ascii_case(address)))
        {
            Some(d) => Ok(json!({"battery_percent": d.get("battery_percent").cloned().unwrap_or(Value::Null)})),
            None => Err(Fail::unsupported("no paired device matches")),
        }
    }

    fn volumes(&mut self) -> Step<Value> {
        let rows: Vec<Value> = self
            .volume_rows()
            .iter()
            .filter(|row| row["mounted"] != json!(false))
            .filter_map(|row| row["label"].as_str().filter(|l| is_label(l)).map(|l| json!({"label": l})))
            .collect();
        Ok(json!({"volumes": rows}))
    }

    fn blockers(&mut self, label: &str) -> Step<Value> {
        let rows = self.volume_rows();
        let Some(row) = rows.iter().find(|r| r["label"].as_str() == Some(label)) else {
            return Err(Fail::unsupported("no such volume"));
        };
        let held: Vec<Value> = list(row, "blockers")
            .iter()
            .filter_map(|b| Some(json!({"pid": b["pid"].as_i64()?, "name": b["name"].as_str().unwrap_or("unknown")})))
            .collect();
        Ok(json!({"blockers": held}))
    }

    fn eject(&mut self, label: &str) -> Step<()> {
        self.set_mounted(label, false)
    }

    fn mount(&mut self, label: &str) -> Step<()> {
        self.set_mounted(label, true)
    }
}

impl FixtureConn {
    fn set_mounted(&mut self, label: &str, mounted: bool) -> Step<()> {
        let rows = self.volume_rows();
        if !rows.iter().any(|r| r["label"].as_str() == Some(label)) {
            return Err(Fail::unsupported("no such volume"));
        }
        let next: Vec<Value> =
            rows.iter()
                .map(|r| {
                    if r["label"].as_str() == Some(label) {
                        set_field(r, "mounted", json!(mounted))
                    } else {
                        r.clone()
                    }
                })
                .collect();
        self.store("volumes", Value::Array(next))
    }
}
