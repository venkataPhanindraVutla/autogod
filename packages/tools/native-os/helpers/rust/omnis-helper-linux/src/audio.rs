//! audio.*: output volume and mute, devices and route, input gain, per-app volume.
//! Backends: `wpctl` (PipeWire) when it answers, else `pactl` (PulseAudio or pipewire-pulse).
//! Per-app volume uses `pactl` sink-inputs on both. Fixture: `OMNIS_AUDIO_FIXTURE`.

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, FixtureCache, PLAN_REASON, READ_REASON};
use crate::host::Host;

pub const METHODS: &[&str] = &[
    "audio.read_output",
    "audio.write_output",
    "audio.list_devices",
    "audio.set_route",
    "audio.read_input_gain",
    "audio.write_input_gain",
    "audio.apps.list",
    "audio.apps.set_volume",
];

#[derive(Clone, Debug, PartialEq)]
pub struct Device {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AppStream {
    pub id: String,
    pub name: String,
    pub pid: Option<i64>,
    pub volume: i64,
    pub muted: bool,
}

pub trait AudioBackend {
    fn read_output(&mut self) -> Option<(i64, bool)>;
    fn write_output(&mut self, volume: i64, muted: bool) -> bool;
    fn inputs(&mut self) -> Vec<Device>;
    fn outputs(&mut self) -> Vec<Device>;
    fn default_id(&mut self, role: &str) -> Option<String>;
    fn set_route(&mut self, role: &str, id: &str) -> bool;
    fn read_gain(&mut self, device: Option<&str>) -> Option<(i64, String)>;
    fn write_gain(&mut self, device: &str, gain: i64) -> bool;
    /// `Err` carries the reason per-app volume is not available.
    fn apps(&mut self) -> Result<Vec<AppStream>, String>;
    fn set_app_volume(&mut self, id: &str, volume: i64) -> bool;
}

#[derive(Default)]
pub struct Audio {
    cache: FixtureCache<FixtureAudio>,
}

impl Audio {
    pub fn handle(&self, host: &Host, call: &Call) -> ToolResult {
        match self.cache.open(host, "audio", FixtureAudio::parse) {
            Err(why) => ToolResult::unsupported(call.dry_run, why),
            Ok(Some(mut state)) => run(&mut *state, call, &|| {}),
            Ok(None) => match live(host) {
                Err(why) => ToolResult::unsupported(call.dry_run, why),
                Ok(mut backend) => run(backend.as_mut(), call, &|| host.settle()),
            },
        }
    }
}

fn live(host: &Host) -> Result<Box<dyn AudioBackend + '_>, String> {
    if host.available("wpctl", &["status"]) {
        return Ok(Box::new(Wpctl { host, pactl: Pactl { host } }));
    }
    if host.available("pactl", &["info"]) {
        return Ok(Box::new(Pactl { host }));
    }
    Err("no audio server (PipeWire or PulseAudio) is reachable".to_string())
}

fn level(call: &Call, key: &str) -> Option<i64> {
    let raw = call.params.0.get(key)?;
    let text = match raw {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.to_string(),
        _ => return None,
    };
    if text.is_empty() || text.len() > 3 {
        return None;
    }
    text.parse::<i64>().ok().filter(|n| (0..=100).contains(n))
}

fn output_json(volume: i64, muted: bool) -> Value {
    json!({"volume": volume, "muted": muted})
}

fn gain_json(gain: i64, device: &str) -> Value {
    json!({"gain": gain, "device_id": device})
}

fn devices_json(list: &[Device]) -> Value {
    Value::Array(list.iter().map(|d| json!({"id": d.id, "name": d.name})).collect())
}

fn route_json(be: &mut dyn AudioBackend, override_role: Option<(&str, &str)>) -> Value {
    let mut input = be.default_id("input");
    let mut output = be.default_id("output");
    match override_role {
        Some(("input", id)) => input = Some(id.to_string()),
        Some(("output", id)) => output = Some(id.to_string()),
        _ => {}
    }
    json!({
        "inputs": devices_json(&be.inputs()),
        "outputs": devices_json(&be.outputs()),
        "input_id": input,
        "output_id": output,
    })
}

fn no_device(dry: bool) -> ToolResult {
    ToolResult::unsupported(dry, "there is no default audio device")
}

fn app_json(app: &AppStream) -> Value {
    json!({"id": app.id, "name": app.name, "pid": app.pid, "volume": app.volume, "muted": app.muted})
}

pub fn run(be: &mut dyn AudioBackend, call: &Call, settle: &dyn Fn()) -> ToolResult {
    let dry = call.dry_run;
    match call.method {
        "audio.read_output" => match be.read_output() {
            None => no_device(dry),
            Some((v, m)) => ToolResult::ok(dry, output_json(v, m), output_json(v, m), "an output read changes nothing"),
        },
        "audio.write_output" => {
            let (Some(want), Some(muted)) = (level(call, "volume"), call.params.bool("muted")) else {
                return schema(dry);
            };
            let Some((bv, bm)) = be.read_output() else { return no_device(dry) };
            let before = output_json(bv, bm);
            if dry {
                return ToolResult::ok(true, before, output_json(want, muted), PLAN_REASON);
            }
            if !be.write_output(want, muted) {
                return ToolResult::unsupported(false, "the output device does not accept that change")
                    .with_before(before);
            }
            settle();
            let Some((av, am)) = be.read_output() else { return no_device(dry) };
            if (av, am) != (want, muted) {
                return ToolResult::fail(false, ErrorCode::Partial, "the output did not reach the requested state")
                    .with_before(before)
                    .with_after(output_json(av, am));
            }
            ToolResult::ok(false, before, output_json(av, am), "the previous output state is in before")
        }
        "audio.list_devices" => {
            let route = route_json(be, None);
            ToolResult::ok(dry, route.clone(), route, "a device list changes nothing")
        }
        "audio.set_route" => {
            let (Some(role), Some(device)) = (call.params.str("role"), call.params.str("device_id")) else {
                return schema(dry);
            };
            if role != "input" && role != "output" {
                return schema(dry);
            }
            let list = if role == "input" { be.inputs() } else { be.outputs() };
            if !list.iter().any(|d| d.id == device) {
                return ToolResult::unsupported(dry, "that audio device is not connected")
                    .with_before(route_json(be, None));
            }
            let before = route_json(be, None);
            if dry {
                return ToolResult::ok(true, before, route_json(be, Some((role, device))), PLAN_REASON);
            }
            if !be.set_route(role, device) {
                return ToolResult::denied(false, "the device switch was refused").with_before(before);
            }
            settle();
            let after = route_json(be, None);
            let active = if role == "input" { &after["input_id"] } else { &after["output_id"] };
            if active.as_str() != Some(device) {
                return ToolResult::fail(false, ErrorCode::Partial, "the default device did not change")
                    .with_before(before)
                    .with_after(after);
            }
            ToolResult::ok(false, before, after, "the previous route is in before")
        }
        "audio.read_input_gain" => match be.read_gain(None) {
            None => ToolResult::unsupported(dry, "no input device exposes gain"),
            Some((gain, device)) => {
                ToolResult::ok(dry, gain_json(gain, &device), gain_json(gain, &device), "a gain read changes nothing")
            }
        },
        "audio.write_input_gain" => {
            let Some(want) = level(call, "gain") else { return schema(dry) };
            let device = call.params.str("device_id");
            if let Some(device) = device {
                if !be.inputs().iter().any(|d| d.id == device) {
                    return ToolResult::unsupported(dry, "that audio device is not connected");
                }
            }
            let Some((bg, bd)) = be.read_gain(device) else {
                return ToolResult::unsupported(dry, "no input device exposes gain");
            };
            let before = gain_json(bg, &bd);
            if dry {
                return ToolResult::ok(true, before, gain_json(want, &bd), PLAN_REASON);
            }
            if !be.write_gain(&bd, want) {
                return ToolResult::unsupported(false, "the input device does not accept that gain")
                    .with_before(before);
            }
            settle();
            let Some((ag, ad)) = be.read_gain(Some(&bd)) else {
                return ToolResult::fail(false, ErrorCode::Partial, "the gain could not be read back")
                    .with_before(before);
            };
            if ag != want {
                return ToolResult::fail(false, ErrorCode::Partial, "the gain did not reach the requested level")
                    .with_before(before)
                    .with_after(gain_json(ag, &ad));
            }
            ToolResult::ok(false, before, gain_json(ag, &ad), "the previous gain is in before")
        }
        "audio.apps.list" => match be.apps() {
            Err(why) => ToolResult::unsupported(dry, why),
            Ok(apps) => {
                let after = json!({"apps": apps.iter().map(app_json).collect::<Vec<_>>()});
                ToolResult::ok(dry, after.clone(), after, READ_REASON)
            }
        },
        "audio.apps.set_volume" => {
            let Some(want) = level(call, "volume") else { return schema(dry) };
            let id = call.params.str("id");
            let name = call.params.str("app");
            if id.is_none() == name.is_none() {
                return schema(dry);
            }
            let apps = match be.apps() {
                Ok(apps) => apps,
                Err(why) => return ToolResult::unsupported(dry, why),
            };
            let matches: Vec<&AppStream> = apps
                .iter()
                .filter(|a| id.is_some_and(|id| a.id == id) || name.is_some_and(|n| a.name.eq_ignore_ascii_case(n)))
                .collect();
            if matches.is_empty() {
                return ToolResult::unsupported(dry, "that application is not playing audio");
            }
            let before = Value::Array(matches.iter().map(|a| app_json(a)).collect());
            let planned: Vec<Value> =
                matches.iter().map(|a| app_json(&AppStream { volume: want, ..(*a).clone() })).collect();
            if dry {
                return ToolResult::ok(true, before, Value::Array(planned), PLAN_REASON);
            }
            let ids: Vec<String> = matches.iter().map(|a| a.id.clone()).collect();
            let mut failed = false;
            for stream in &ids {
                failed |= !be.set_app_volume(stream, want);
            }
            if failed {
                return ToolResult::fail(false, ErrorCode::Partial, "an application stream refused the volume change")
                    .with_before(before);
            }
            settle();
            let after_apps = match be.apps() {
                Ok(apps) => apps,
                Err(why) => return ToolResult::unsupported(false, why).with_before(before),
            };
            let after: Vec<&AppStream> = after_apps.iter().filter(|a| ids.contains(&a.id)).collect();
            if after.len() != ids.len() || after.iter().any(|a| a.volume != want) {
                return ToolResult::fail(
                    false,
                    ErrorCode::Partial,
                    "the application volume did not reach the requested level",
                )
                .with_before(before)
                .with_after(Value::Array(after.iter().map(|a| app_json(a)).collect()));
            }
            ToolResult::ok(
                false,
                before,
                Value::Array(after.iter().map(|a| app_json(a)).collect()),
                "the previous volume is in before",
            )
        }
        _ => ToolResult::unsupported(dry, "the helper does not implement that method"),
    }
}

// ---------------------------------------------------------------- fixture

pub struct FixtureAudio {
    volume: i64,
    muted: bool,
    gain: i64,
    inputs: Vec<Device>,
    outputs: Vec<Device>,
    input_id: Option<String>,
    output_id: Option<String>,
    apps: Vec<AppStream>,
}

fn fixture_devices(value: Option<&Value>) -> Vec<Device> {
    value
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some(Device {
                        id: row.get("id")?.as_str()?.to_string(),
                        name: row.get("name")?.as_str()?.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

impl FixtureAudio {
    fn parse(value: &Value) -> Option<FixtureAudio> {
        value.as_object()?;
        Some(FixtureAudio {
            volume: value.get("volume").and_then(Value::as_i64).unwrap_or(0),
            muted: value.get("muted").and_then(Value::as_bool).unwrap_or(false),
            gain: value.get("input_gain").and_then(Value::as_i64).unwrap_or(0),
            inputs: fixture_devices(value.get("inputs")),
            outputs: fixture_devices(value.get("outputs")),
            input_id: value.get("input_id").and_then(Value::as_str).map(str::to_string),
            output_id: value.get("output_id").and_then(Value::as_str).map(str::to_string),
            apps: value
                .get("apps")
                .and_then(Value::as_array)
                .map(|rows| {
                    rows.iter()
                        .filter_map(|row| {
                            Some(AppStream {
                                id: row.get("id")?.as_str()?.to_string(),
                                name: row.get("name")?.as_str()?.to_string(),
                                pid: row.get("pid").and_then(Value::as_i64),
                                volume: row.get("volume").and_then(Value::as_i64).unwrap_or(100),
                                muted: row.get("muted").and_then(Value::as_bool).unwrap_or(false),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })
    }
}

impl AudioBackend for FixtureAudio {
    fn read_output(&mut self) -> Option<(i64, bool)> {
        self.output_id.as_ref().map(|_| (self.volume, self.muted))
    }

    fn write_output(&mut self, volume: i64, muted: bool) -> bool {
        self.volume = volume;
        self.muted = muted;
        true
    }

    fn inputs(&mut self) -> Vec<Device> {
        self.inputs.clone()
    }

    fn outputs(&mut self) -> Vec<Device> {
        self.outputs.clone()
    }

    fn default_id(&mut self, role: &str) -> Option<String> {
        if role == "input" {
            self.input_id.clone()
        } else {
            self.output_id.clone()
        }
    }

    fn set_route(&mut self, role: &str, id: &str) -> bool {
        if role == "input" {
            self.input_id = Some(id.to_string());
        } else {
            self.output_id = Some(id.to_string());
        }
        true
    }

    fn read_gain(&mut self, device: Option<&str>) -> Option<(i64, String)> {
        let id = device.map(str::to_string).or_else(|| self.input_id.clone())?;
        Some((self.gain, id))
    }

    fn write_gain(&mut self, _device: &str, gain: i64) -> bool {
        self.gain = gain;
        true
    }

    fn apps(&mut self) -> Result<Vec<AppStream>, String> {
        Ok(self.apps.clone())
    }

    fn set_app_volume(&mut self, id: &str, volume: i64) -> bool {
        match self.apps.iter_mut().find(|a| a.id == id) {
            Some(app) => {
                app.volume = volume;
                true
            }
            None => false,
        }
    }
}

// ---------------------------------------------------------------- pactl

pub struct Pactl<'a> {
    host: &'a Host,
}

/// The first `NN%` of a `Volume:` line, capped at 100 (the contract has no over-amplification).
pub fn parse_percent(text: &str) -> Option<i64> {
    let line = text.lines().find(|l| l.trim_start().starts_with("Volume:"))?;
    let end = line.find('%')?;
    let digits: String =
        line[..end].chars().rev().take_while(char::is_ascii_digit).collect::<Vec<_>>().into_iter().rev().collect();
    digits.parse::<i64>().ok().map(|n| n.min(100))
}

pub fn parse_mute(text: &str) -> Option<bool> {
    let line = text.lines().find(|l| l.trim_start().starts_with("Mute:"))?;
    match line.split(':').nth(1)?.trim() {
        "yes" => Some(true),
        "no" => Some(false),
        _ => None,
    }
}

pub struct Block {
    pub id: String,
    pub lines: Vec<String>,
}

impl Block {
    pub fn field(&self, prefix: &str) -> Option<&str> {
        self.lines.iter().find_map(|line| line.strip_prefix(prefix)).map(str::trim)
    }

    /// `key = "value"` property lines.
    pub fn property(&self, key: &str) -> Option<String> {
        self.lines.iter().find_map(|line| {
            let rest = line.strip_prefix(key)?.trim_start().strip_prefix('=')?.trim();
            Some(rest.trim_matches('"').to_string())
        })
    }
}

/// Splits `pactl list <kind>` output into blocks that start at `<header>N`.
pub fn blocks(text: &str, header: &str) -> Vec<Block> {
    let mut out: Vec<Block> = Vec::new();
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(header) {
            out.push(Block { id: rest.trim().to_string(), lines: Vec::new() });
        } else if let Some(block) = out.last_mut() {
            block.lines.push(line.trim().to_string());
        }
    }
    out
}

/// The route contract allows `[A-Za-z0-9._-]{1,128}` for ids and plain names.
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn plain_name(name: &str) -> String {
    let cleaned: String = name.chars().filter(|c| !c.is_control()).take(256).collect();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

impl Pactl<'_> {
    fn out(&self, args: &[&str]) -> Option<String> {
        self.host.stdout("pactl", args)
    }

    fn ok(&self, args: &[&str]) -> bool {
        self.out(args).is_some()
    }

    fn devices(&self, kind: &str, header: &str, skip_monitors: bool) -> Vec<Device> {
        let Some(text) = self.out(&["list", kind]) else { return Vec::new() };
        blocks(&text, header)
            .into_iter()
            .filter_map(|block| {
                let id = block.field("Name:")?.to_string();
                if !valid_id(&id) || (skip_monitors && id.ends_with(".monitor")) {
                    return None;
                }
                let name = plain_name(block.field("Description:").unwrap_or(&id));
                Some(Device { id, name })
            })
            .collect()
    }
}

impl AudioBackend for Pactl<'_> {
    fn read_output(&mut self) -> Option<(i64, bool)> {
        let volume = parse_percent(&self.out(&["get-sink-volume", "@DEFAULT_SINK@"])?)?;
        let muted = parse_mute(&self.out(&["get-sink-mute", "@DEFAULT_SINK@"])?)?;
        Some((volume, muted))
    }

    fn write_output(&mut self, volume: i64, muted: bool) -> bool {
        self.ok(&["set-sink-volume", "@DEFAULT_SINK@", &format!("{volume}%")])
            && self.ok(&["set-sink-mute", "@DEFAULT_SINK@", if muted { "1" } else { "0" }])
    }

    fn inputs(&mut self) -> Vec<Device> {
        self.devices("sources", "Source #", true)
    }

    fn outputs(&mut self) -> Vec<Device> {
        self.devices("sinks", "Sink #", false)
    }

    fn default_id(&mut self, role: &str) -> Option<String> {
        let command = if role == "input" { "get-default-source" } else { "get-default-sink" };
        let id = self.out(&[command])?.trim().to_string();
        (valid_id(&id) && !(role == "input" && id.ends_with(".monitor"))).then_some(id)
    }

    fn set_route(&mut self, role: &str, id: &str) -> bool {
        self.ok(&[if role == "input" { "set-default-source" } else { "set-default-sink" }, id])
    }

    fn read_gain(&mut self, device: Option<&str>) -> Option<(i64, String)> {
        let id = match device {
            Some(id) => id.to_string(),
            None => self.default_id("input")?,
        };
        if !valid_id(&id) {
            return None;
        }
        let gain = parse_percent(&self.out(&["get-source-volume", &id])?)?;
        Some((gain, id))
    }

    fn write_gain(&mut self, device: &str, gain: i64) -> bool {
        valid_id(device) && self.ok(&["set-source-volume", device, &format!("{gain}%")])
    }

    fn apps(&mut self) -> Result<Vec<AppStream>, String> {
        let text = self
            .out(&["list", "sink-inputs"])
            .ok_or_else(|| "pactl is not available for per-application volume".to_string())?;
        Ok(blocks(&text, "Sink Input #")
            .into_iter()
            .filter_map(|block| {
                let volume = parse_percent(&block.lines.join("\n"))?;
                let muted = parse_mute(&block.lines.join("\n")).unwrap_or(false);
                let name = block
                    .property("application.name")
                    .or_else(|| block.property("media.name"))
                    .unwrap_or_else(|| "unknown".to_string());
                let pid = block.property("application.process.id").and_then(|p| p.parse().ok());
                Some(AppStream { id: block.id.clone(), name: plain_name(&name), pid, volume, muted })
            })
            .collect())
    }

    fn set_app_volume(&mut self, id: &str, volume: i64) -> bool {
        id.chars().all(|c| c.is_ascii_digit()) && self.ok(&["set-sink-input-volume", id, &format!("{volume}%")])
    }
}

// ---------------------------------------------------------------- wpctl

pub struct Wpctl<'a> {
    host: &'a Host,
    pactl: Pactl<'a>,
}

#[derive(Default, Debug, PartialEq)]
pub struct WpctlStatus {
    pub sinks: Vec<Device>,
    pub sources: Vec<Device>,
    pub default_sink: Option<String>,
    pub default_source: Option<String>,
}

/// Reads the Audio section of `wpctl status`: ` │  *   47. Built-in Analog Stereo   [vol: 0.40]`.
pub fn parse_wpctl_status(text: &str) -> WpctlStatus {
    let mut status = WpctlStatus::default();
    let mut in_audio = false;
    let mut section = "";
    for line in text.lines() {
        let flat = line.trim_start_matches([' ', '│', '├', '└', '─']);
        if flat.is_empty() {
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('│') {
            in_audio = flat.trim() == "Audio";
            section = "";
            continue;
        }
        if !in_audio {
            continue;
        }
        let header = flat.trim();
        if header.ends_with(':') {
            section = match header {
                "Sinks:" => "sinks",
                "Sources:" => "sources",
                _ => "",
            };
            continue;
        }
        if section.is_empty() {
            continue;
        }
        let (is_default, rest) = match flat.strip_prefix('*') {
            Some(rest) => (true, rest.trim_start()),
            None => (false, flat),
        };
        let Some((number, tail)) = rest.split_once('.') else { continue };
        if number.is_empty() || !number.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let name = plain_name(tail.split('[').next().unwrap_or(tail).trim());
        let device = Device { id: number.to_string(), name };
        let (list, default) = if section == "sinks" {
            (&mut status.sinks, &mut status.default_sink)
        } else {
            (&mut status.sources, &mut status.default_source)
        };
        if is_default {
            *default = Some(device.id.clone());
        }
        list.push(device);
    }
    status
}

/// `Volume: 0.40` or `Volume: 0.40 [MUTED]`.
pub fn parse_wpctl_volume(text: &str) -> Option<(i64, bool)> {
    let rest = text.trim().strip_prefix("Volume:")?.trim();
    let number: f64 = rest.split_whitespace().next()?.parse().ok()?;
    Some((((number * 100.0).round() as i64).clamp(0, 100), rest.contains("[MUTED]")))
}

impl Wpctl<'_> {
    fn status(&self) -> WpctlStatus {
        self.host.stdout("wpctl", &["status"]).map(|t| parse_wpctl_status(&t)).unwrap_or_default()
    }

    fn volume(&self, target: &str) -> Option<(i64, bool)> {
        parse_wpctl_volume(&self.host.stdout("wpctl", &["get-volume", target])?)
    }

    fn ok(&self, args: &[&str]) -> bool {
        self.host.stdout("wpctl", args).is_some()
    }
}

impl AudioBackend for Wpctl<'_> {
    fn read_output(&mut self) -> Option<(i64, bool)> {
        self.volume("@DEFAULT_AUDIO_SINK@")
    }

    fn write_output(&mut self, volume: i64, muted: bool) -> bool {
        self.ok(&["set-volume", "@DEFAULT_AUDIO_SINK@", &format!("{:.2}", volume as f64 / 100.0)])
            && self.ok(&["set-mute", "@DEFAULT_AUDIO_SINK@", if muted { "1" } else { "0" }])
    }

    fn inputs(&mut self) -> Vec<Device> {
        self.status().sources
    }

    fn outputs(&mut self) -> Vec<Device> {
        self.status().sinks
    }

    fn default_id(&mut self, role: &str) -> Option<String> {
        let status = self.status();
        if role == "input" {
            status.default_source
        } else {
            status.default_sink
        }
    }

    fn set_route(&mut self, _role: &str, id: &str) -> bool {
        id.chars().all(|c| c.is_ascii_digit()) && self.ok(&["set-default", id])
    }

    fn read_gain(&mut self, device: Option<&str>) -> Option<(i64, String)> {
        let id = match device {
            Some(id) => id.to_string(),
            None => self.status().default_source?,
        };
        if !id.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        Some((self.volume(&id)?.0, id))
    }

    fn write_gain(&mut self, device: &str, gain: i64) -> bool {
        device.chars().all(|c| c.is_ascii_digit())
            && self.ok(&["set-volume", device, &format!("{:.2}", gain as f64 / 100.0)])
    }

    fn apps(&mut self) -> Result<Vec<AppStream>, String> {
        self.pactl.apps()
    }

    fn set_app_volume(&mut self, id: &str, volume: i64) -> bool {
        self.pactl.set_app_volume(id, volume)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};
    use omnis_helper_proto::CommandOutput;

    fn run_live(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
        let audio = Audio::default();
        call(&|c: &Call| audio.handle(&t.host, c), method, params, dry)
    }

    const SINKS: &str = "Sink #1\n\tState: RUNNING\n\tName: alsa_output.pci-0000_00_1f.3.analog-stereo\n\tDescription: Built-in Audio Analog Stereo\n\nSink #2\n\tName: null_sink\n\tDescription: Null Output\n";
    const SOURCES: &str = "Source #1\n\tName: alsa_output.x.monitor\n\tDescription: Monitor of x\n\nSource #2\n\tName: mic_one\n\tDescription: Mic One\n\nSource #3\n\tName: mic_two\n\tDescription: Mic Two\n";

    fn pactl_host() -> TestHost {
        let t = TestHost::new();
        // wpctl is unscripted, so it is "not installed" and pactl is chosen.
        t.runner.on_ok("pactl info", "Server Name: pulse");
        t
    }

    #[test]
    fn parses_volume_mute_and_blocks() {
        assert_eq!(
            parse_percent("Volume: front-left: 26214 /  40% / -23.94 dB,   front-right: 26214 /  40% / -23.94 dB"),
            Some(40)
        );
        assert_eq!(parse_percent("Volume: front-left: 98304 / 150% / 10 dB"), Some(100));
        assert_eq!(parse_mute("Mute: yes"), Some(true));
        assert_eq!(parse_mute("Mute: no"), Some(false));
        assert_eq!(parse_mute("Mute: maybe"), None);
        let sinks = blocks(SINKS, "Sink #");
        assert_eq!(sinks.len(), 2);
        assert_eq!(sinks[0].field("Description:"), Some("Built-in Audio Analog Stereo"));
    }

    #[test]
    fn wpctl_status_and_volume_parse() {
        let text = "PipeWire 'pipewire-0'\n └─ Clients:\n        33. WirePlumber                         [1.0.5]\n\nAudio\n ├─ Devices:\n │      46. Built-in Audio                      [alsa]\n │\n ├─ Sinks:\n │  *   47. Built-in Audio Analog Stereo        [vol: 0.40]\n │      52. HDMI                                [vol: 1.00]\n │\n ├─ Sources:\n │  *   48. Built-in Mic                        [vol: 1.00]\n │\n └─ Streams:\n\nVideo\n ├─ Sinks:\n │      99. Not Audio                           [vol: 1.00]\n";
        let status = parse_wpctl_status(text);
        assert_eq!(status.sinks.iter().map(|d| d.id.as_str()).collect::<Vec<_>>(), ["47", "52"]);
        assert_eq!(status.default_sink.as_deref(), Some("47"));
        assert_eq!(status.sources[0].name, "Built-in Mic");
        assert_eq!(status.default_source.as_deref(), Some("48"));
        assert_eq!(parse_wpctl_volume("Volume: 0.40"), Some((40, false)));
        assert_eq!(parse_wpctl_volume("Volume: 0.40 [MUTED]"), Some((40, true)));
    }

    #[test]
    fn pactl_output_write_reads_back_and_reports_before_and_after() {
        let t = pactl_host();
        t.runner.on_ok("pactl get-sink-volume @DEFAULT_SINK@", "Volume: front-left: 1 / 30% / x");
        t.runner.on_ok("pactl get-sink-volume @DEFAULT_SINK@", "Volume: front-left: 1 / 55% / x");
        t.runner.on_ok("pactl get-sink-mute @DEFAULT_SINK@", "Mute: no");
        t.runner.on_ok("pactl get-sink-mute @DEFAULT_SINK@", "Mute: yes");
        t.runner.on_prefix("pactl set-sink-", Ok(CommandOutput::ok("")));
        let r = run_live(&t, "audio.write_output", &[("volume", "55"), ("muted", "true")], false);
        assert!(r.ok, "{r:?}");
        assert_eq!(r.before, json!({"volume": 30, "muted": false}));
        assert_eq!(r.after, json!({"volume": 55, "muted": true}));
        let calls = t.runner.argv_calls();
        assert!(calls.contains(&"pactl set-sink-volume @DEFAULT_SINK@ 55%".to_string()));
        assert!(calls.contains(&"pactl set-sink-mute @DEFAULT_SINK@ 1".to_string()));
    }

    #[test]
    fn a_write_that_does_not_stick_is_partial_and_a_dry_run_writes_nothing() {
        let t = pactl_host();
        t.runner.on_ok("pactl get-sink-volume @DEFAULT_SINK@", "Volume: front-left: 1 / 30% / x");
        t.runner.on_ok("pactl get-sink-mute @DEFAULT_SINK@", "Mute: no");
        t.runner.on_prefix("pactl set-sink-", Ok(CommandOutput::ok("")));
        let r = run_live(&t, "audio.write_output", &[("volume", "55"), ("muted", "false")], false);
        assert_eq!(code(&r), "E_PARTIAL");
        assert_eq!(r.after, json!({"volume": 30, "muted": false}));
        let t = pactl_host();
        t.runner.on_ok("pactl get-sink-volume @DEFAULT_SINK@", "Volume: front-left: 1 / 30% / x");
        t.runner.on_ok("pactl get-sink-mute @DEFAULT_SINK@", "Mute: no");
        let r = run_live(&t, "audio.write_output", &[("volume", "55"), ("muted", "false")], true);
        assert!(r.ok && r.dry_run);
        assert_eq!(r.after, json!({"volume": 55, "muted": false}));
        assert!(!t.runner.argv_calls().iter().any(|c| c.contains("set-sink")));
    }

    #[test]
    fn bad_arguments_and_a_missing_audio_server_are_unsupported() {
        let t = pactl_host();
        assert_eq!(
            explanation(&run_live(&t, "audio.write_output", &[("volume", "101"), ("muted", "false")], false)),
            "arguments do not match the schema"
        );
        assert_eq!(code(&run_live(&t, "audio.write_output", &[("volume", "5")], false)), "E_UNSUPPORTED");
        let bare = TestHost::new();
        let r = run_live(&bare, "audio.read_output", &[], false);
        assert_eq!(explanation(&r), "no audio server (PipeWire or PulseAudio) is reachable");
    }

    #[test]
    fn devices_skip_monitors_and_route_switch_reads_back() {
        let t = pactl_host();
        t.runner.on_ok("pactl list sinks", SINKS);
        t.runner.on_ok("pactl list sources", SOURCES);
        t.runner.on_ok("pactl get-default-sink", "null_sink\n");
        t.runner.on_ok("pactl get-default-source", "mic_one\n");
        t.runner.on_ok("pactl get-default-source", "mic_one\n");
        t.runner.on_ok("pactl get-default-source", "mic_two\n");
        t.runner.on_ok("pactl set-default-source mic_two", "");
        let list = run_live(&t, "audio.list_devices", &[], false);
        assert_eq!(list.after["inputs"].as_array().unwrap().len(), 2);
        assert_eq!(list.after["output_id"], json!("null_sink"));
        let r = run_live(&t, "audio.set_route", &[("role", "input"), ("device_id", "mic_two")], false);
        assert!(r.ok, "{r:?}");
        assert_eq!(r.after["input_id"], json!("mic_two"));
        let gone = run_live(&t, "audio.set_route", &[("role", "input"), ("device_id", "usb_gone")], false);
        assert_eq!(explanation(&gone), "that audio device is not connected");
    }

    #[test]
    fn input_gain_reads_and_writes_through_the_default_source() {
        let t = pactl_host();
        t.runner.on_ok("pactl get-default-source", "mic_one\n");
        t.runner.on_ok("pactl get-source-volume mic_one", "Volume: front-left: 1 / 80% / x");
        t.runner.on_ok("pactl get-source-volume mic_one", "Volume: front-left: 1 / 35% / x");
        t.runner.on_ok("pactl set-source-volume mic_one 35%", "");
        let r = run_live(&t, "audio.write_input_gain", &[("gain", "35")], false);
        assert!(r.ok, "{r:?}");
        assert_eq!(r.before, json!({"gain": 80, "device_id": "mic_one"}));
        assert_eq!(r.after, json!({"gain": 35, "device_id": "mic_one"}));
    }

    #[test]
    fn per_app_volume_lists_sink_inputs_and_sets_one() {
        let t = pactl_host();
        let listing = |vol: u32| {
            format!("Sink Input #12\n\tDriver: protocol-native.c\n\tMute: no\n\tVolume: front-left: 65536 / {vol}% / 0.00 dB\n\tProperties:\n\t\tapplication.name = \"Firefox\"\n\t\tapplication.process.id = \"4242\"\n\nSink Input #15\n\tMute: yes\n\tVolume: front-left: 1 / 20% / x\n\tProperties:\n\t\tapplication.name = \"mpv\"\n")
        };
        t.runner.on_ok("pactl list sink-inputs", &listing(100));
        t.runner.on_ok("pactl list sink-inputs", &listing(100));
        t.runner.on_ok("pactl list sink-inputs", &listing(45));
        t.runner.on_ok("pactl set-sink-input-volume 12 45%", "");
        let list = run_live(&t, "audio.apps.list", &[], false);
        assert_eq!(list.after["apps"][0], json!({"id":"12","name":"Firefox","pid":4242,"volume":100,"muted":false}));
        assert_eq!(list.after["apps"][1]["muted"], json!(true));
        let r = run_live(&t, "audio.apps.set_volume", &[("app", "firefox"), ("volume", "45")], false);
        assert!(r.ok, "{r:?}");
        assert_eq!(r.after[0]["volume"], json!(45));
        let none = run_live(&t, "audio.apps.set_volume", &[("app", "ghost"), ("volume", "45")], false);
        assert_eq!(explanation(&none), "that application is not playing audio");
        let both = run_live(&t, "audio.apps.set_volume", &[("app", "mpv"), ("id", "15"), ("volume", "4")], false);
        assert_eq!(explanation(&both), "arguments do not match the schema");
    }

    #[test]
    fn wpctl_is_preferred_when_it_answers() {
        let t = TestHost::new();
        t.runner.on_ok("wpctl status", "Audio\n ├─ Sinks:\n │  *   47. Speakers   [vol: 0.40]\n");
        t.runner.on_ok("wpctl get-volume @DEFAULT_AUDIO_SINK@", "Volume: 0.40");
        t.runner.on_ok("wpctl get-volume @DEFAULT_AUDIO_SINK@", "Volume: 0.70 [MUTED]");
        t.runner.on_prefix("wpctl set-", Ok(CommandOutput::ok("")));
        let r = run_live(&t, "audio.write_output", &[("volume", "70"), ("muted", "true")], false);
        assert!(r.ok, "{r:?}");
        assert!(t.runner.argv_calls().contains(&"wpctl set-volume @DEFAULT_AUDIO_SINK@ 0.70".to_string()));
        assert!(!t.runner.argv_calls().iter().any(|c| c.starts_with("pactl")));
    }

    #[test]
    fn fixture_state_is_in_memory_and_serves_every_method() {
        use omnis_helper_proto::MapEnv;
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("audio.json");
        std::fs::write(
            &file,
            r#"{"volume":40,"muted":false,"input_gain":55,"inputs":[{"id":"mic","name":"Mic"}],"outputs":[{"id":"spk","name":"Speakers"},{"id":"hp","name":"Headphones"}],"input_id":"mic","output_id":"spk","apps":[{"id":"1","name":"Player","volume":90}]}"#,
        )
        .unwrap();
        let t = TestHost::with_env(MapEnv::default().with("OMNIS_AUDIO_FIXTURE", file.to_str().unwrap()));
        let audio = Audio::default();
        let go = |m: &str, p: &[(&str, &str)]| call(&|c: &Call| audio.handle(&t.host, c), m, p, false);
        let r = go("audio.write_output", &[("volume", "10"), ("muted", "true")]);
        assert_eq!(r.after, json!({"volume": 10, "muted": true}));
        let r = go("audio.read_output", &[]);
        assert_eq!(r.after, json!({"volume": 10, "muted": true}));
        assert!(go("audio.set_route", &[("role", "output"), ("device_id", "hp")]).ok);
        assert_eq!(go("audio.write_input_gain", &[("gain", "5")]).after, json!({"gain": 5, "device_id": "mic"}));
        assert_eq!(go("audio.apps.set_volume", &[("id", "1"), ("volume", "3")]).after[0]["volume"], json!(3));
        assert!(t.runner.calls().is_empty(), "a fixture never runs a command");
        std::fs::write(&file, "nope").unwrap();
        let t2 = TestHost::with_env(MapEnv::default().with("OMNIS_AUDIO_FIXTURE", file.to_str().unwrap()));
        assert_eq!(explanation(&run_live(&t2, "audio.read_output", &[], false)), "audio fixture is not valid JSON");
    }
}
