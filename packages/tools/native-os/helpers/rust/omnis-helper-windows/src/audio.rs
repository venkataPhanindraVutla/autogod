//! audio.*: output volume and mute, devices and route, input gain, per-app volume.
//! Live backend (`sys/audio.rs`, Windows only): Core Audio, `IAudioEndpointVolume` for volume, mute
//! and gain, `IMMDeviceEnumerator` for devices, `IPolicyConfig` (undocumented) for the default route,
//! WASAPI sessions for per-app volume. The logic here (clamping, read-back, `before`/`after`) runs on
//! any host against `AudioBackend`. Fixture: `OMNIS_AUDIO_FIXTURE`.

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, FixtureCache, Step, PLAN_REASON, READ_REASON};
use crate::host::{locked, Host};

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
    /// `E_UNSUPPORTED` when `IPolicyConfig` is not present, `E_DENIED` when the switch is refused.
    fn set_route(&mut self, role: &str, id: &str) -> Step<()>;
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
            Ok(None) => run(&mut **locked(&host.audio), call, &|| host.settle()),
        }
    }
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

/// `IAudioEndpointVolume` speaks scalars in 0.0..=1.0; the wire speaks whole percent.
pub fn scalar_to_percent(scalar: f32) -> i64 {
    ((f64::from(scalar) * 100.0).round() as i64).clamp(0, 100)
}

pub fn percent_to_scalar(percent: i64) -> f32 {
    (percent.clamp(0, 100) as f32) / 100.0
}

/// Endpoints with coarse hardware steps report the nearest step, so a read-back one percent away
/// from the request still counts as reaching it.
pub fn reached(read: i64, want: i64) -> bool {
    (read - want).abs() <= 1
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
            if !reached(av, want) || am != muted {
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
            if let Err(fail) = be.set_route(role, device) {
                return fail.into_result_before(false, before);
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
            if !reached(ag, want) {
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
            if after.len() != ids.len() || after.iter().any(|a| !reached(a.volume, want)) {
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

    fn set_route(&mut self, role: &str, id: &str) -> Step<()> {
        if role == "input" {
            self.input_id = Some(id.to_string());
        } else {
            self.output_id = Some(id.to_string());
        }
        Ok(())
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
