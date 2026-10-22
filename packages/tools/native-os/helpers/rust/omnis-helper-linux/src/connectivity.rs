//! net.*, input.*, storage.*: Wi-Fi (`nmcli`), Bluetooth (`bluetoothctl`), radios (`rfkill`),
//! pointer and scroll settings (GNOME `gsettings`), removable storage (`lsblk`, `udisksctl`, and
//! `/proc/*/fd` for the processes that hold a volume open).
//!
//! A Wi-Fi password arrives as a request param and goes to `nmcli --ask` on stdin. It is never in
//! argv, never echoed in a result, and `nmcli`'s own error text is dropped, not forwarded.
//! Fixture: `OMNIS_CONNECTIVITY_FIXTURE` (a JSON file the helper reads and writes, as in Swift).

use std::path::{Path, PathBuf};
use std::time::Duration;

use omnis_helper_proto::{Call, CommandError, CommandOutput, CommandSpec, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{change, schema, Fail, Step, CALLER_UNDO, PLAN_REASON, READ_REASON};
use crate::host::Host;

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
    "input.read",
    "input.write",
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
    fn input_read(&mut self) -> Step<Value>;
    fn input_write(&mut self, changes: &[(String, String)]) -> Step<()>;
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
            None => dispatch(&mut LiveConn { host }, call, &|| host.settle()),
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

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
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
        "input.read" => read_result(dry, be.input_read()),
        "input.write" => input_write(be, call, settle),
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

fn input_write<B: ConnBackend + ?Sized>(be: &mut B, call: &Call, settle: &dyn Fn()) -> ToolResult {
    let dry = call.dry_run;
    let mut changes: Vec<(String, String)> = Vec::new();
    for key in call.params.keys() {
        let Some(text) = call.params.str(key) else { return schema(dry) };
        let number = text.parse::<f64>().ok().filter(|n| n.is_finite());
        match key.as_str() {
            "scroll" if text == "natural" || text == "standard" => {}
            "pointer_acceleration" | "tracking_speed" if number.is_some_and(|n| (0.0..=3.0).contains(&n)) => {}
            "double_click_threshold_ms" if number.is_some_and(|n| (100.0..=2000.0).contains(&n)) => {}
            "key_repeat" | "initial_key_repeat" if number.is_some_and(|n| (1.0..=120.0).contains(&n)) => {
                return ToolResult::unsupported(dry, "key repeat is not adjustable through GNOME settings from here");
            }
            "keyboard_backlight" => {
                return ToolResult::unsupported(dry, "keyboard backlight is not scriptable on this system")
            }
            _ => return schema(dry),
        }
        changes.push((key.clone(), text.to_string()));
    }
    if changes.is_empty() {
        return schema(dry);
    }
    let plan = |state: &Value| {
        let mut next = state.clone();
        for (key, text) in &changes {
            let value = if key == "scroll" {
                json!(text)
            } else if key == "pointer_acceleration" || key == "tracking_speed" {
                json!(round2(text.parse::<f64>().unwrap_or(0.0)))
            } else {
                json!(text.parse::<f64>().unwrap_or(0.0).round() as i64)
            };
            next = set_field(&next, key, value);
        }
        next
    };
    change(
        be,
        dry,
        &|b| b.input_read(),
        &plan,
        &|b| b.input_write(&changes),
        settle,
        &|_, after| {
            changes.iter().all(|(key, text)| {
                if key == "scroll" {
                    after[key.as_str()] == json!(text)
                } else {
                    let want = text.parse::<f64>().unwrap_or(f64::NAN);
                    after[key.as_str()].as_f64().is_some_and(|got| {
                        (got - want).abs() <= 0.02 + if key == "double_click_threshold_ms" { 0.5 } else { 0.0 }
                    })
                }
            })
        },
        CALLER_UNDO,
    )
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

    fn input_read(&mut self) -> Step<Value> {
        let input = self.section("input");
        let supported = input["backlight_supported"].as_bool() == Some(true);
        Ok(json!({
            "scroll": input["scroll"].as_str().unwrap_or("natural"),
            "pointer_acceleration": input.get("pointer_acceleration").cloned().unwrap_or(json!(1.0)),
            "tracking_speed": input.get("tracking_speed").cloned().unwrap_or(json!(1.0)),
            "double_click_threshold_ms": input.get("double_click_threshold_ms").cloned().unwrap_or(json!(500)),
            "backlight_supported": supported,
            "keyboard_backlight": if supported { input.get("keyboard_backlight").cloned().unwrap_or(json!(0)) } else { Value::Null },
        }))
    }

    fn input_write(&mut self, changes: &[(String, String)]) -> Step<()> {
        let mut input = self.section("input");
        for (key, text) in changes {
            let value = if key == "scroll" {
                json!(text)
            } else if key == "pointer_acceleration" || key == "tracking_speed" {
                json!(round2(text.parse::<f64>().unwrap_or(0.0)))
            } else {
                json!(text.parse::<f64>().unwrap_or(0.0).round() as i64)
            };
            input = set_field(&input, key, value);
        }
        self.store("input", input)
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

// ---------------------------------------------------------------- live

pub struct LiveConn<'a> {
    host: &'a Host,
}

/// `a:b\:c:d` -> ["a", "b:c", "d"] (nmcli `-t` escapes `:` and `\` with a backslash).
pub fn split_terse(line: &str) -> Vec<String> {
    let mut fields = vec![String::new()];
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                if let Some(next) = chars.next() {
                    fields.last_mut().unwrap().push(next);
                }
            }
            ':' => fields.push(String::new()),
            other => fields.last_mut().unwrap().push(other),
        }
    }
    fields
}

pub fn security_of(text: &str) -> &'static str {
    let t = text.to_ascii_uppercase();
    if t.is_empty() || t == "--" {
        "open"
    } else if t.contains("WPA3") || t.contains("SAE") {
        "wpa3"
    } else if t.contains("WPA2") || t.contains("RSN") {
        "wpa2"
    } else if t.contains("WPA") {
        "wpa"
    } else if t.contains("WEP") {
        "wep"
    } else {
        "unknown"
    }
}

pub fn prefix_to_mask(prefix: u32) -> Option<String> {
    if prefix > 32 {
        return None;
    }
    let mask: u32 = if prefix == 0 { 0 } else { u32::MAX << (32 - prefix) };
    Some(format!("{}.{}.{}.{}", mask >> 24, (mask >> 16) & 255, (mask >> 8) & 255, mask & 255))
}

fn plain_ssid(text: &str) -> Option<String> {
    (!text.is_empty() && text.len() <= 32 && !text.chars().any(char::is_control)).then(|| text.to_string())
}

fn command_fail(error: CommandError, tool: &str) -> Fail {
    match error {
        CommandError::NotFound => Fail::unsupported(format!("{tool} is not installed")),
        CommandError::Timeout => Fail::new(ErrorCode::Timeout, "the deadline elapsed before the change was confirmed"),
        CommandError::Io(_) => Fail::unsupported(format!("{tool} could not be run")),
    }
}

impl LiveConn<'_> {
    fn nm(&self, args: &[&str]) -> Step<CommandOutput> {
        self.host.run("nmcli", args).map_err(|e| command_fail(e, "NetworkManager (nmcli)"))
    }

    fn nm_ok(&self, args: &[&str]) -> Step<String> {
        let out = self.nm(args)?;
        if out.success() {
            Ok(out.stdout)
        } else {
            Err(Fail::unsupported("NetworkManager is not running or refused the request"))
        }
    }

    fn wifi_on(&self) -> Step<bool> {
        Ok(self.nm_ok(&["radio", "wifi"])?.trim() == "enabled")
    }

    fn wifi_iface(&self) -> Step<String> {
        let text = self.nm_ok(&["-t", "-f", "DEVICE,TYPE", "device"])?;
        text.lines()
            .map(split_terse)
            .find(|f| f.get(1).is_some_and(|t| t == "wifi"))
            .map(|f| f[0].clone())
            .filter(|name| crate::common::token(name, 32))
            .ok_or_else(|| Fail::unsupported("this machine has no Wi-Fi adapter"))
    }

    fn bluetoothctl(&self, args: &[&str], timeout: Duration) -> Step<CommandOutput> {
        self.host
            .runner
            .run(&CommandSpec::new("bluetoothctl", args).with_timeout(timeout))
            .map_err(|e| command_fail(e, "bluetoothctl"))
    }

    fn bt_devices(&self) -> Step<Vec<(String, String)>> {
        let mut out = self.bluetoothctl(&["devices", "Paired"], Duration::from_secs(10))?;
        if !out.success() {
            out = self.bluetoothctl(&["paired-devices"], Duration::from_secs(10))?;
        }
        if !out.success() {
            return Err(Fail::unsupported("Bluetooth devices could not be read"));
        }
        Ok(out
            .stdout
            .lines()
            .filter_map(|line| {
                let rest = line.strip_prefix("Device ")?;
                let (address, name) = rest.split_once(' ').unwrap_or((rest, ""));
                is_mac(address).then(|| (address.to_string(), name.trim().to_string()))
            })
            .collect())
    }

    fn bt_info(&self, address: &str) -> (bool, Option<i64>) {
        let Ok(out) = self.bluetoothctl(&["info", address], Duration::from_secs(10)) else { return (false, None) };
        let connected = out.stdout.lines().any(|l| l.trim() == "Connected: yes");
        let battery = out.stdout.lines().find_map(|l| {
            let rest = l.trim().strip_prefix("Battery Percentage:")?;
            let open = rest.find('(')?;
            rest[open + 1..].trim_end_matches(')').trim().parse::<i64>().ok()
        });
        (connected, battery)
    }

    fn rfkill_state(&self) -> Option<(Option<bool>, Option<bool>)> {
        let text = self.host.stdout("rfkill", &["-J"])?;
        let value: Value = serde_json::from_str(&text).ok()?;
        let devices: Vec<&Value> = value.as_object()?.values().filter_map(Value::as_array).flatten().collect();
        let state = |kind: &str| {
            let of: Vec<&&Value> = devices.iter().filter(|d| d["type"] == json!(kind)).collect();
            if of.is_empty() {
                return None;
            }
            Some(of.iter().all(|d| d["soft"] == json!("unblocked") && d["hard"] == json!("unblocked")))
        };
        Some((state("wlan"), state("bluetooth")))
    }

    fn gset(&self, schema: &str, key: &str, value: &str) -> bool {
        self.host.stdout("gsettings", &["set", schema, key, value]).is_some()
    }

    fn gget(&self, schema: &str, key: &str) -> Option<String> {
        self.host.stdout("gsettings", &["get", schema, key]).map(|t| t.trim().to_string())
    }

    fn lsblk(&self) -> Step<Vec<Disk>> {
        let out = self
            .host
            .run("lsblk", &["-J", "-p", "-o", "NAME,LABEL,MOUNTPOINT,RM,HOTPLUG,TYPE"])
            .map_err(|e| command_fail(e, "lsblk"))?;
        if !out.success() {
            return Err(Fail::unsupported("volumes could not be listed"));
        }
        let value: Value =
            serde_json::from_str(&out.stdout).map_err(|_| Fail::unsupported("volumes could not be listed"))?;
        let mut disks = Vec::new();
        collect_disks(
            value.get("blockdevices").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]),
            false,
            &mut disks,
        );
        Ok(disks)
    }

    fn disk(&self, label: &str) -> Step<Disk> {
        self.lsblk()?.into_iter().find(|d| d.label == label).ok_or_else(|| Fail::unsupported("no such volume"))
    }
}

pub struct Disk {
    pub device: String,
    pub label: String,
    pub mountpoint: Option<String>,
}

fn truthy(value: &Value) -> bool {
    value == &json!(true) || value == &json!("1") || value == &json!(1)
}

fn collect_disks(nodes: &[Value], removable_parent: bool, out: &mut Vec<Disk>) {
    for node in nodes {
        let removable = removable_parent || truthy(&node["rm"]) || truthy(&node["hotplug"]);
        if removable {
            if let (Some(device), Some(label)) = (node["name"].as_str(), node["label"].as_str()) {
                if is_label(label) && node["type"].as_str().is_some_and(|t| t == "part" || t == "disk") {
                    out.push(Disk {
                        device: device.to_string(),
                        label: label.to_string(),
                        mountpoint: node["mountpoint"].as_str().map(str::to_string),
                    });
                }
            }
        }
        collect_disks(node["children"].as_array().map(Vec::as_slice).unwrap_or(&[]), removable, out);
    }
}

/// Processes whose cwd or open files are under `mountpoint`.
pub fn holders(proc_root: &Path, mountpoint: &str, skip_pid: u32) -> Vec<(u32, String)> {
    let base = Path::new(mountpoint);
    let mut found: Vec<(u32, String)> = Vec::new();
    let Ok(entries) = std::fs::read_dir(proc_root) else { return found };
    for entry in entries.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|n| n.parse::<u32>().ok()) else { continue };
        if pid == skip_pid {
            continue;
        }
        let dir = entry.path();
        let mut targets: Vec<PathBuf> = std::fs::read_link(dir.join("cwd")).into_iter().collect();
        if let Ok(fds) = std::fs::read_dir(dir.join("fd")) {
            targets.extend(fds.flatten().filter_map(|fd| std::fs::read_link(fd.path()).ok()));
        }
        if targets.iter().any(|t| t.starts_with(base)) {
            let name = std::fs::read_to_string(dir.join("comm"))
                .map(|n| n.trim().to_string())
                .unwrap_or_else(|_| "unknown".into());
            found.push((pid, name));
        }
    }
    found.sort();
    found
}

impl ConnBackend for LiveConn<'_> {
    fn wifi_status(&mut self) -> Step<Value> {
        if !self.wifi_on()? {
            return Ok(json!({"power": "off", "ssid": null, "ip": null, "gateway": null, "subnet": null}));
        }
        let iface = self.wifi_iface()?;
        let ssid = self
            .nm_ok(&["-t", "-f", "ACTIVE,SSID", "device", "wifi", "list", "ifname", &iface, "--rescan", "no"])
            .ok()
            .and_then(|text| {
                text.lines()
                    .map(split_terse)
                    .find(|f| f.first().is_some_and(|a| a == "yes"))
                    .and_then(|f| plain_ssid(f.get(1)?))
            });
        let (mut ip, mut gateway, mut subnet) = (None, None, None);
        if ssid.is_some() {
            if let Ok(text) = self.nm_ok(&["-t", "-f", "IP4.ADDRESS,IP4.GATEWAY", "device", "show", &iface]) {
                for line in text.lines() {
                    let fields = split_terse(line);
                    let (Some(key), Some(value)) = (fields.first(), fields.get(1)) else { continue };
                    if key.starts_with("IP4.ADDRESS") && ip.is_none() {
                        if let Some((addr, prefix)) = value.split_once('/') {
                            ip = Some(addr.to_string());
                            subnet = prefix.parse().ok().and_then(prefix_to_mask);
                        }
                    } else if key == "IP4.GATEWAY" && !value.is_empty() && value != "--" {
                        gateway = Some(value.clone());
                    }
                }
            }
        }
        Ok(json!({"power": "on", "ssid": ssid, "ip": ip, "gateway": gateway, "subnet": subnet}))
    }

    fn wifi_scan(&mut self) -> Step<Value> {
        if !self.wifi_on()? {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        let text = self.nm_ok(&["-t", "-f", "SSID,SIGNAL,SECURITY", "device", "wifi", "list"])?;
        let mut best: Vec<(String, i64, &'static str)> = Vec::new();
        for line in text.lines() {
            let fields = split_terse(line);
            let (Some(ssid), Some(signal)) =
                (fields.first().and_then(|s| plain_ssid(s)), fields.get(1).and_then(|s| s.parse::<i64>().ok()))
            else {
                continue;
            };
            let rssi = (signal / 2 - 100).clamp(-120, 0);
            let security = security_of(fields.get(2).map(String::as_str).unwrap_or(""));
            match best.iter_mut().find(|(s, _, _)| *s == ssid) {
                Some(existing) if existing.1 >= rssi => {}
                Some(existing) => *existing = (ssid, rssi, security),
                None => best.push((ssid, rssi, security)),
            }
        }
        best.sort_by_key(|network| std::cmp::Reverse(network.1));
        Ok(
            json!({"networks": best.iter().map(|(s, r, sec)| json!({"ssid": s, "rssi": r, "security": sec})).collect::<Vec<_>>()}),
        )
    }

    fn wifi_set_power(&mut self, on: bool) -> Step<()> {
        self.nm_ok(&["radio", "wifi", power_text(on)]).map(|_| ())
    }

    fn wifi_connect(&mut self, ssid: &str, password: &str) -> Step<()> {
        if !self.wifi_on()? {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        if ssid.starts_with('-') {
            return Err(Fail::unsupported("that network name cannot be passed to NetworkManager safely"));
        }
        // `--ask` makes nmcli read the secret from stdin; argv carries the SSID only.
        let spec = CommandSpec::new("nmcli", &["--ask", "device", "wifi", "connect", ssid])
            .with_stdin(format!("{password}\n").into_bytes())
            .with_timeout(Duration::from_secs(45));
        let out = self.host.runner.run(&spec).map_err(|e| command_fail(e, "NetworkManager (nmcli)"))?;
        if out.success() {
            return Ok(());
        }
        // nmcli's text can quote the SSID or a secret prompt; only a fixed phrase goes back.
        let text = out.stderr.to_ascii_lowercase();
        if text.contains("no network with ssid") {
            Err(Fail::unsupported("the network was not found"))
        } else if text.contains("secrets were required")
            || text.contains("password")
            || text.contains("activation failed")
            || text.contains("not authorized")
        {
            Err(Fail::denied("the network refused the credential"))
        } else {
            Err(Fail::unsupported("the network could not be joined"))
        }
    }

    fn wifi_disconnect(&mut self) -> Step<()> {
        let iface = self.wifi_iface()?;
        self.nm_ok(&["device", "disconnect", &iface]).map(|_| ())
    }

    fn bt_status(&mut self) -> Step<Value> {
        let show = self.bluetoothctl(&["show"], Duration::from_secs(10))?;
        let powered = show.stdout.lines().find_map(|l| l.trim().strip_prefix("Powered:").map(|v| v.trim() == "yes"));
        let Some(powered) = powered.filter(|_| show.success()) else {
            return Err(Fail::unsupported("this machine has no Bluetooth adapter"));
        };
        let mut devices = Vec::new();
        if powered {
            for (address, name) in self.bt_devices()? {
                let (connected, battery) = self.bt_info(&address);
                let name =
                    if name.is_empty() || name.chars().any(char::is_control) { "unknown".to_string() } else { name };
                devices.push(json!({"name": name, "address": address, "paired": true, "connected": connected, "battery_percent": battery}));
            }
        }
        Ok(json!({"power": power_text(powered), "devices": devices}))
    }

    fn bt_set_power(&mut self, on: bool) -> Step<()> {
        let out = self.bluetoothctl(&["power", power_text(on)], Duration::from_secs(10))?;
        if out.success() {
            Ok(())
        } else {
            Err(Fail::denied("Bluetooth power change was refused"))
        }
    }

    fn bt_connect(&mut self, address: &str, connect: bool) -> Step<()> {
        let status = self.bt_status()?;
        if status["power"] != json!("on") {
            return Err(Fail::denied("Bluetooth radio is off"));
        }
        if !list(&status, "devices")
            .iter()
            .any(|d| d["address"].as_str().is_some_and(|a| a.eq_ignore_ascii_case(address)))
        {
            return Err(Fail::unsupported("no paired device matches"));
        }
        let out =
            self.bluetoothctl(&[if connect { "connect" } else { "disconnect" }, address], Duration::from_secs(25))?;
        if out.success() {
            Ok(())
        } else {
            Err(Fail::denied("the device refused the request"))
        }
    }

    fn bt_battery(&mut self, address: &str) -> Step<Value> {
        let devices = self.bt_devices()?;
        if !devices.iter().any(|(a, _)| a.eq_ignore_ascii_case(address)) {
            return Err(Fail::unsupported("no paired device matches"));
        }
        Ok(json!({"battery_percent": self.bt_info(address).1}))
    }

    fn radios(&mut self) -> Step<Value> {
        if let Some((wlan, bluetooth)) = self.rfkill_state() {
            if let (Some(wifi), Some(bt)) = (wlan, bluetooth) {
                return Ok(json!({"wifi": power_text(wifi), "bluetooth": power_text(bt)}));
            }
        }
        let wifi = self.wifi_status()?;
        let bt = self.bt_status()?;
        Ok(json!({"wifi": wifi["power"], "bluetooth": bt["power"]}))
    }

    fn radios_set(&mut self, wifi_on: bool, bt_on: bool) -> Step<()> {
        let flip = |this: &Self, kind: &str, on: bool| {
            this.host.stdout("rfkill", &[if on { "unblock" } else { "block" }, kind]).is_some()
        };
        if self.rfkill_state().is_some_and(|(w, b)| w.is_some() && b.is_some()) {
            if !flip(self, "wlan", wifi_on) {
                return Err(Fail::denied("the Wi-Fi radio switch was refused"));
            }
            if !flip(self, "bluetooth", bt_on) {
                // The Wi-Fi half was applied. Say so instead of hiding a partial change.
                return Err(Fail::new(ErrorCode::Partial, "the Bluetooth radio switch was refused"));
            }
            return Ok(());
        }
        self.wifi_set_power(wifi_on)?;
        self.bt_set_power(bt_on)
            .map_err(|f| Fail::new(if f.code == ErrorCode::Denied { f.code } else { ErrorCode::Partial }, f.text))
    }

    fn input_read(&mut self) -> Step<Value> {
        const MOUSE: &str = "org.gnome.desktop.peripherals.mouse";
        const PAD: &str = "org.gnome.desktop.peripherals.touchpad";
        let unavailable = || {
            Fail::unsupported("pointer settings need GNOME settings (gsettings) and are not available on this desktop")
        };
        let scroll = self.gget(PAD, "natural-scroll").ok_or_else(unavailable)?;
        let speed = |text: Option<String>| {
            text.and_then(|t| t.parse::<f64>().ok()).map(|v| round2(((v + 1.0) * 1.5).clamp(0.0, 3.0)))
        };
        let pointer = speed(self.gget(MOUSE, "speed")).ok_or_else(unavailable)?;
        let tracking = speed(self.gget(PAD, "speed")).ok_or_else(unavailable)?;
        let click = self
            .gget(MOUSE, "double-click")
            .and_then(|t| t.split_whitespace().last().and_then(|n| n.parse::<i64>().ok()))
            .map(|n| n.clamp(100, 2000))
            .ok_or_else(unavailable)?;
        Ok(json!({
            "scroll": if scroll == "true" { "natural" } else { "standard" },
            "pointer_acceleration": pointer,
            "tracking_speed": tracking,
            "double_click_threshold_ms": click,
            "backlight_supported": false,
            "keyboard_backlight": null,
        }))
    }

    fn input_write(&mut self, changes: &[(String, String)]) -> Step<()> {
        const MOUSE: &str = "org.gnome.desktop.peripherals.mouse";
        const PAD: &str = "org.gnome.desktop.peripherals.touchpad";
        let mut ok = true;
        for (key, text) in changes {
            let number = text.parse::<f64>().unwrap_or(0.0);
            let gnome_speed = format!("{:.3}", number / 1.5 - 1.0);
            match key.as_str() {
                "scroll" => {
                    let value = if text == "natural" { "true" } else { "false" };
                    ok &= self.gset(PAD, "natural-scroll", value);
                    ok &= self.gset(MOUSE, "natural-scroll", value);
                }
                "pointer_acceleration" => ok &= self.gset(MOUSE, "speed", &gnome_speed),
                "tracking_speed" => ok &= self.gset(PAD, "speed", &gnome_speed),
                "double_click_threshold_ms" => {
                    ok &= self.gset(MOUSE, "double-click", &(number.round() as i64).to_string())
                }
                _ => return Err(Fail::unsupported("that input setting is not available on this system")),
            }
        }
        if ok {
            Ok(())
        } else {
            Err(Fail::denied("the input settings change was refused"))
        }
    }

    fn volumes(&mut self) -> Step<Value> {
        let rows: Vec<Value> =
            self.lsblk()?.into_iter().filter(|d| d.mountpoint.is_some()).map(|d| json!({"label": d.label})).collect();
        Ok(json!({"volumes": rows}))
    }

    fn blockers(&mut self, label: &str) -> Step<Value> {
        let disk = self.disk(label)?;
        let Some(mountpoint) = disk.mountpoint else { return Ok(json!({"blockers": []})) };
        let held = holders(&self.host.proc_root, &mountpoint, std::process::id());
        Ok(json!({"blockers": held.iter().map(|(pid, name)| json!({"pid": pid, "name": name})).collect::<Vec<_>>()}))
    }

    fn eject(&mut self, label: &str) -> Step<()> {
        // Unmount only: powering the drive off would remove the device node and make the undo (mount) impossible.
        let disk = self.disk(label)?;
        self.udisks("unmount", &disk.device)
    }

    fn mount(&mut self, label: &str) -> Step<()> {
        let disk = self.disk(label)?;
        self.udisks("mount", &disk.device)
    }
}

#[cfg(test)]
#[path = "connectivity_tests.rs"]
mod tests;

impl LiveConn<'_> {
    fn udisks(&self, verb: &str, device: &str) -> Step<()> {
        if !device.starts_with("/dev/") {
            return Err(Fail::unsupported("no such volume"));
        }
        let out = self
            .host
            .run("udisksctl", &[verb, "-b", device, "--no-user-interaction"])
            .map_err(|e| command_fail(e, "udisksctl"))?;
        if out.success() {
            return Ok(());
        }
        let text = out.stderr.to_ascii_lowercase();
        if text.contains("not authorized") || text.contains("permission") {
            Err(Fail::denied("the volume change was refused"))
        } else if text.contains("busy") {
            Err(Fail::denied("the volume has open files"))
        } else {
            Err(Fail::unsupported("the volume could not be changed"))
        }
    }
}
