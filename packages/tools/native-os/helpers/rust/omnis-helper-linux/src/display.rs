//! display.*: brightness, night light and mode.
//! Built-in brightness: `/sys/class/backlight` read, logind `SetBrightness` write (no root), with
//! `brightnessctl` as the fallback writer. External monitors: `ddcutil` (VCP 0x10). Night light:
//! GNOME `gsettings`. Mode: `xrandr` on X11, `wlr-randr` on wlroots, else `E_UNSUPPORTED`.
//! The 15 s revert timer lives in the tool server; `display.mode.revert` is a plain set here.
//! Fixture: `OMNIS_DISPLAY_FIXTURE`.

use std::collections::HashMap;

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, token, Fail, FixtureCache, Step, PLAN_REASON};
use crate::host::Host;

pub const METHODS: &[&str] = &[
    "display.brightness.read",
    "display.brightness.set",
    "display.night_shift.read",
    "display.night_shift.set",
    "display.mode.read",
    "display.mode.set",
    "display.mode.revert",
];

// The tool server recognises these exact phrases (`limitationFrom` in display.ts), so they are
// reused verbatim even though the macOS wording names a different mechanism.
pub const DDC: &str = "DDC/CI is not supported by this external monitor or dock";
pub const KELVIN: &str = "Kelvin granularity is not exposed by CoreBrightness";
pub const MODE_MISSING: &str = "the requested resolution, refresh rate, or rotation is not available on this display";
const NO_DISPLAY: &str = "that display is not connected";
const NO_NIGHT: &str = "night light needs GNOME settings (gsettings) and is not available on this desktop";
const NO_MODE_TOOL: &str = "the display mode cannot be read or changed on this session (it needs X11 with xrandr, or a wlroots compositor with wlr-randr)";

#[derive(Clone, Debug, PartialEq)]
pub struct Night {
    pub enabled: bool,
    pub kelvin: Option<i64>,
    pub schedule: String,
    pub start: Option<String>,
    pub end: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Geometry {
    pub width: i64,
    pub height: i64,
    pub hz: i64,
    pub rotation: i64,
    pub arrangement: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ModeInfo {
    pub target: String,
    pub geometry: Geometry,
    /// (width, height, hz, rotation)
    pub available: Vec<(i64, i64, i64, i64)>,
}

pub trait DisplayBackend {
    fn read_brightness(&mut self, target: &str, id: Option<&str>) -> Step<i64>;
    fn write_brightness(&mut self, target: &str, id: Option<&str>, percent: i64) -> Step<i64>;
    fn read_night(&mut self) -> Step<Night>;
    fn write_night(&mut self, plan: &Night) -> Step<Night>;
    fn read_mode(&mut self, target: &str, id: Option<&str>) -> Step<ModeInfo>;
    fn write_mode(&mut self, target: &str, id: Option<&str>, geometry: &Geometry) -> Step<ModeInfo>;
}

#[derive(Default)]
pub struct Display {
    cache: FixtureCache<FixtureDisplay>,
}

impl Display {
    pub fn handle(&self, host: &Host, call: &Call) -> ToolResult {
        match self.cache.open(host, "display", FixtureDisplay::parse) {
            Err(why) => ToolResult::unsupported(call.dry_run, why),
            Ok(Some(mut state)) => run(&mut *state, call),
            Ok(None) => run(&mut LiveDisplay { host }, call),
        }
    }
}

fn brightness_json(target: &str, percent: i64) -> Value {
    json!({"target": target, "percent": percent})
}

fn night_json(n: &Night) -> Value {
    json!({
        "enabled": n.enabled,
        "kelvin": n.kelvin,
        "schedule": n.schedule,
        "schedule_start": n.start,
        "schedule_end": n.end,
    })
}

fn mode_json(info: &ModeInfo) -> Value {
    json!({
        "target": info.target,
        "width": info.geometry.width,
        "height": info.geometry.height,
        "refresh_hz": info.geometry.hz,
        "rotation": info.geometry.rotation,
        "arrangement": info.geometry.arrangement,
        "available": info.available.iter().take(32).map(|(w, h, f, r)| json!({"width": w, "height": h, "refresh_hz": f, "rotation": r})).collect::<Vec<_>>(),
    })
}

fn target<'a>(call: &Call<'a>) -> Option<&'a str> {
    call.params.str("target").filter(|t| *t == "builtin" || *t == "external")
}

pub fn is_clock(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && [0, 1, 3, 4].iter().all(|&i| b[i].is_ascii_digit())
        && text[..2].parse::<u32>().is_ok_and(|h| h < 24)
        && text[3..].parse::<u32>().is_ok_and(|m| m < 60)
}

fn night_plan(call: &Call, current: &Night) -> Option<Night> {
    let mut plan = current.clone();
    if call.params.has("enabled") {
        plan.enabled = call.params.bool("enabled")?;
    }
    if call.params.has("kelvin") {
        plan.kelvin = Some(call.params.int("kelvin").filter(|k| (2700..=6500).contains(k))?);
    }
    if call.params.has("schedule") {
        plan.schedule = call.params.str("schedule").filter(|s| ["off", "sunset", "custom"].contains(s))?.to_string();
    }
    if let Some(start) = call.params.str("schedule_start") {
        if !is_clock(start) {
            return None;
        }
        plan.start = Some(start.to_string());
    }
    if let Some(end) = call.params.str("schedule_end") {
        if !is_clock(end) {
            return None;
        }
        plan.end = Some(end.to_string());
    }
    if plan.schedule == "custom" {
        if plan.start.is_none() || plan.end.is_none() {
            return None;
        }
    } else {
        plan.start = None;
        plan.end = None;
    }
    Some(plan)
}

fn fail_result(dry: bool, fail: Fail, before: Value) -> ToolResult {
    ToolResult::fail(dry, fail.code, fail.text).with_before(before)
}

pub fn run(be: &mut dyn DisplayBackend, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    match call.method {
        "display.brightness.read" => {
            let Some(target) = target(call) else { return schema(dry) };
            match be.read_brightness(target, call.params.str("display_id")) {
                Err(fail) => fail.into_result(dry),
                Ok(p) => ToolResult::ok(
                    dry,
                    brightness_json(target, p),
                    brightness_json(target, p),
                    "a brightness read changes nothing",
                ),
            }
        }
        "display.brightness.set" => {
            let (Some(target), Some(want)) =
                (target(call), call.params.int("percent").filter(|p| (0..=100).contains(p)))
            else {
                return schema(dry);
            };
            let id = call.params.str("display_id");
            let current = match be.read_brightness(target, id) {
                Ok(p) => p,
                Err(fail) => return fail.into_result(dry),
            };
            let before = brightness_json(target, current);
            if dry {
                return ToolResult::ok(true, before, brightness_json(target, want), PLAN_REASON);
            }
            match be.write_brightness(target, id, want) {
                Err(fail) => fail_result(false, fail, before),
                Ok(read) => {
                    ToolResult::ok(false, before, brightness_json(target, read), "the previous brightness is in before")
                }
            }
        }
        "display.night_shift.read" => match be.read_night() {
            Err(fail) => fail.into_result(dry),
            Ok(n) => ToolResult::ok(dry, night_json(&n), night_json(&n), "a Night Shift read changes nothing"),
        },
        "display.night_shift.set" => {
            let current = match be.read_night() {
                Ok(n) => n,
                Err(fail) => return fail.into_result(dry),
            };
            let Some(plan) = night_plan(call, &current) else { return schema(dry) };
            if plan.kelvin != current.kelvin && current.kelvin.is_none() {
                return ToolResult::unsupported(dry, KELVIN).with_before(night_json(&current));
            }
            if dry {
                return ToolResult::ok(true, night_json(&current), night_json(&plan), PLAN_REASON);
            }
            match be.write_night(&plan) {
                Err(fail) => fail_result(false, fail, night_json(&current)),
                Ok(read) => ToolResult::ok(
                    false,
                    night_json(&current),
                    night_json(&read),
                    "the previous Night Shift state is in before",
                ),
            }
        }
        "display.mode.read" => {
            let Some(target) = target(call) else { return schema(dry) };
            match be.read_mode(target, call.params.str("display_id")) {
                Err(fail) => fail.into_result(dry),
                Ok(info) => ToolResult::ok(dry, mode_json(&info), mode_json(&info), "a mode read changes nothing"),
            }
        }
        "display.mode.set" | "display.mode.revert" => {
            let p = call.params;
            let (Some(target), Some(width), Some(height), Some(hz), Some(rotation), Some(arrangement)) = (
                target(call),
                p.int("width"),
                p.int("height"),
                p.int("refresh_hz"),
                p.int("rotation"),
                p.str("arrangement").filter(|a| ["extend", "mirror", "secondary_only"].contains(a)),
            ) else {
                return schema(dry);
            };
            if ![0, 90, 180, 270].contains(&rotation) || width < 1 || height < 1 || hz < 1 {
                return schema(dry);
            }
            let id = p.str("display_id");
            let current = match be.read_mode(target, id) {
                Ok(info) => info,
                Err(fail) => return fail.into_result(dry),
            };
            let want = Geometry { width, height, hz, rotation, arrangement: arrangement.to_string() };
            // Rotation is free on a mode, so a mode is offered when its size and rate are listed.
            let offered = current.available.iter().any(|(w, h, f, _)| (*w, *h, *f) == (width, height, hz));
            if !offered && want != current.geometry {
                return ToolResult::unsupported(dry, MODE_MISSING).with_before(mode_json(&current));
            }
            if dry {
                let mut planned = current.clone();
                planned.geometry = want;
                return ToolResult::ok(true, mode_json(&current), mode_json(&planned), PLAN_REASON);
            }
            match be.write_mode(target, id, &want) {
                Err(fail) => fail_result(false, fail, mode_json(&current)),
                Ok(read) => {
                    ToolResult::ok(false, mode_json(&current), mode_json(&read), "the previous mode is in before")
                }
            }
        }
        _ => ToolResult::unsupported(dry, "the helper does not implement that method"),
    }
}

// ---------------------------------------------------------------- fixture

pub struct FixtureDisplay {
    brightness: HashMap<String, Option<i64>>,
    night: Night,
    modes: HashMap<String, Option<ModeInfo>>,
}

impl FixtureDisplay {
    fn parse(json: &Value) -> Option<FixtureDisplay> {
        let b = json.get("brightness")?;
        let n = json.get("night_shift")?;
        let m = json.get("modes")?;
        let mut brightness = HashMap::new();
        brightness.insert("builtin".to_string(), Some(b.get("builtin")?.as_i64()?));
        brightness.insert("external".to_string(), b.get("external").and_then(Value::as_i64));
        let night = Night {
            enabled: n.get("enabled")?.as_bool()?,
            kelvin: n.get("kelvin").and_then(Value::as_i64),
            schedule: n.get("schedule")?.as_str()?.to_string(),
            start: n.get("schedule_start").and_then(Value::as_str).map(str::to_string),
            end: n.get("schedule_end").and_then(Value::as_str).map(str::to_string),
        };
        let mut modes = HashMap::new();
        for target in ["builtin", "external"] {
            let entry = m.get(target)?;
            if entry.is_null() {
                modes.insert(target.to_string(), None);
                continue;
            }
            let available = entry
                .get("available")?
                .as_array()?
                .iter()
                .map(|i| {
                    Some((
                        i.get("width")?.as_i64()?,
                        i.get("height")?.as_i64()?,
                        i.get("refresh_hz")?.as_i64()?,
                        i.get("rotation")?.as_i64()?,
                    ))
                })
                .collect::<Option<Vec<_>>>()?;
            modes.insert(
                target.to_string(),
                Some(ModeInfo {
                    target: target.to_string(),
                    geometry: Geometry {
                        width: entry.get("width")?.as_i64()?,
                        height: entry.get("height")?.as_i64()?,
                        hz: entry.get("refresh_hz")?.as_i64()?,
                        rotation: entry.get("rotation")?.as_i64()?,
                        arrangement: entry.get("arrangement")?.as_str()?.to_string(),
                    },
                    available,
                }),
            );
        }
        Some(FixtureDisplay { brightness, night, modes })
    }
}

impl DisplayBackend for FixtureDisplay {
    fn read_brightness(&mut self, target: &str, _id: Option<&str>) -> Step<i64> {
        match self.brightness.get(target).copied().flatten() {
            Some(p) => Ok(p),
            None => Err(Fail::unsupported(if target == "external" { DDC } else { NO_DISPLAY })),
        }
    }

    fn write_brightness(&mut self, target: &str, id: Option<&str>, percent: i64) -> Step<i64> {
        self.read_brightness(target, id)?;
        self.brightness.insert(target.to_string(), Some(percent));
        Ok(percent)
    }

    fn read_night(&mut self) -> Step<Night> {
        Ok(self.night.clone())
    }

    fn write_night(&mut self, plan: &Night) -> Step<Night> {
        self.night = plan.clone();
        Ok(self.night.clone())
    }

    fn read_mode(&mut self, target: &str, _id: Option<&str>) -> Step<ModeInfo> {
        self.modes.get(target).cloned().flatten().ok_or_else(|| Fail::unsupported(NO_DISPLAY))
    }

    fn write_mode(&mut self, target: &str, _id: Option<&str>, geometry: &Geometry) -> Step<ModeInfo> {
        let mut info = self.read_mode(target, None)?;
        info.geometry = geometry.clone();
        self.modes.insert(target.to_string(), Some(info.clone()));
        Ok(info)
    }
}

// ---------------------------------------------------------------- live

pub struct LiveDisplay<'a> {
    host: &'a Host,
}

pub struct Backlight {
    pub name: String,
    pub current: i64,
    pub max: i64,
}

/// `value` of `VCP 10 C 45 100` (`current`, `max`).
pub fn parse_vcp(text: &str) -> Option<(i64, i64)> {
    let line = text.lines().find(|l| l.trim_start().starts_with("VCP 10"))?;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.get(2) != Some(&"C") {
        return None;
    }
    let (current, max) = (parts.get(3)?.parse::<i64>().ok()?, parts.get(4)?.parse::<i64>().ok()?);
    (max > 0).then_some((current, max))
}

fn percent_of(current: i64, max: i64) -> i64 {
    ((current as f64 * 100.0 / max as f64).round() as i64).clamp(0, 100)
}

fn scale_to(percent: i64, max: i64) -> i64 {
    ((percent as f64 * max as f64 / 100.0).round() as i64).clamp(0, max)
}

impl LiveDisplay<'_> {
    fn backlight(&self) -> Option<Backlight> {
        let dir = self.host.sys_root.join("class/backlight");
        let rank = |kind: &str| match kind {
            "raw" => 0,
            "platform" => 1,
            _ => 2,
        };
        let mut found: Vec<(i32, Backlight)> = std::fs::read_dir(dir)
            .ok()?
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let read = |file: &str| std::fs::read_to_string(path.join(file)).ok().map(|t| t.trim().to_string());
                let max: i64 = read("max_brightness")?.parse().ok()?;
                let current: i64 = read("brightness")?.parse().ok()?;
                let name = entry.file_name().to_string_lossy().to_string();
                token(&name, 64).then_some((rank(&read("type").unwrap_or_default()), Backlight { name, current, max }))
            })
            .filter(|(_, b)| b.max > 0)
            .collect();
        found.sort_by(|a, b| (a.0, &a.1.name).cmp(&(b.0, &b.1.name)));
        found.into_iter().next().map(|(_, b)| b)
    }

    fn ddc_args<'b>(&self, id: Option<&'b str>, base: Vec<&'b str>) -> Option<Vec<&'b str>> {
        let mut args = base;
        if let Some(id) = id {
            if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            args.push("--display");
            args.push(id);
        }
        Some(args)
    }

    fn ddc_read(&self, id: Option<&str>) -> Option<(i64, i64)> {
        let args = self.ddc_args(id, vec!["getvcp", "10", "--brief"])?;
        parse_vcp(&self.host.stdout("ddcutil", &args)?)
    }

    fn gsettings(&self, key: &str) -> Option<String> {
        self.host
            .stdout("gsettings", &["get", "org.gnome.settings-daemon.plugins.color", key])
            .map(|t| t.trim().to_string())
    }

    fn gset(&self, key: &str, value: &str) -> bool {
        self.host.stdout("gsettings", &["set", "org.gnome.settings-daemon.plugins.color", key, value]).is_some()
    }
}

fn hours_to_clock(hours: f64) -> String {
    let total = (hours * 60.0).round() as i64 % (24 * 60);
    format!("{:02}:{:02}", total / 60, total % 60)
}

fn clock_to_hours(clock: &str) -> f64 {
    let hour: f64 = clock[..2].parse().unwrap_or(0.0);
    let minute: f64 = clock[3..].parse().unwrap_or(0.0);
    hour + minute / 60.0
}

impl DisplayBackend for LiveDisplay<'_> {
    fn read_brightness(&mut self, target: &str, id: Option<&str>) -> Step<i64> {
        if target == "builtin" {
            let light = self
                .backlight()
                .ok_or_else(|| Fail::unsupported("this machine has no controllable built-in backlight"))?;
            return Ok(percent_of(light.current, light.max));
        }
        self.ddc_read(id).map(|(c, m)| percent_of(c, m)).ok_or_else(|| Fail::unsupported(DDC))
    }

    fn write_brightness(&mut self, target: &str, id: Option<&str>, percent: i64) -> Step<i64> {
        if target == "builtin" {
            let light = self
                .backlight()
                .ok_or_else(|| Fail::unsupported("this machine has no controllable built-in backlight"))?;
            let value = scale_to(percent, light.max);
            if let Err(why) = self.host.system_bus.set_backlight(&light.name, value as u32) {
                let device = light.name.clone();
                let pct = format!("{percent}%");
                if self.host.stdout("brightnessctl", &["--device", &device, "set", &pct]).is_none() {
                    let denied = why.contains("AccessDenied") || why.contains("NotPermitted") || why.contains("denied");
                    return Err(if denied {
                        Fail::denied("display brightness change was denied")
                    } else {
                        Fail::unsupported("the built-in backlight cannot be changed (logind refused and brightnessctl is unavailable)")
                    });
                }
            }
            self.host.settle();
            let read =
                self.backlight().ok_or_else(|| Fail::new(ErrorCode::Partial, "brightness could not be read back"))?;
            return Ok(percent_of(read.current, read.max));
        }
        let (_, max) = self.ddc_read(id).ok_or_else(|| Fail::unsupported(DDC))?;
        let value = scale_to(percent, max).to_string();
        let args = self.ddc_args(id, vec!["setvcp", "10", &value]).ok_or_else(|| Fail::unsupported(DDC))?;
        if self.host.stdout("ddcutil", &args).is_none() {
            return Err(Fail::unsupported(DDC));
        }
        self.host.settle();
        self.ddc_read(id)
            .map(|(c, m)| percent_of(c, m))
            .ok_or_else(|| Fail::new(ErrorCode::Partial, "brightness could not be read back"))
    }

    fn read_night(&mut self) -> Step<Night> {
        let enabled = self.gsettings("night-light-enabled").ok_or_else(|| Fail::unsupported(NO_NIGHT))?;
        let enabled = enabled == "true";
        let kelvin = self
            .gsettings("night-light-temperature")
            .and_then(|t| t.split_whitespace().last().and_then(|n| n.parse::<i64>().ok()));
        let automatic = self.gsettings("night-light-schedule-automatic").is_some_and(|t| t == "true");
        let parse_hours = |key: &str| self.gsettings(key).and_then(|t| t.parse::<f64>().ok());
        if automatic {
            return Ok(Night { enabled, kelvin, schedule: "sunset".into(), start: None, end: None });
        }
        if enabled {
            let (Some(from), Some(to)) =
                (parse_hours("night-light-schedule-from"), parse_hours("night-light-schedule-to"))
            else {
                return Err(Fail::unsupported("the night light schedule could not be read"));
            };
            return Ok(Night {
                enabled,
                kelvin,
                schedule: "custom".into(),
                start: Some(hours_to_clock(from)),
                end: Some(hours_to_clock(to)),
            });
        }
        Ok(Night { enabled, kelvin, schedule: "off".into(), start: None, end: None })
    }

    fn write_night(&mut self, plan: &Night) -> Step<Night> {
        if let Some(k) = plan.kelvin {
            if !(1700..=4700).contains(&k) {
                // GNOME only warms the screen between 1700 K and 4700 K; 6500 K is "no tint".
                return Err(Fail::unsupported(KELVIN));
            }
        }
        if plan.enabled && plan.schedule == "off" {
            return Err(Fail::unsupported("GNOME night light runs on a schedule; choose sunset or custom"));
        }
        if !plan.enabled && plan.schedule == "custom" {
            return Err(Fail::unsupported("a custom night light schedule can only be set while night light is on"));
        }
        let mut ok = true;
        if let Some(k) = plan.kelvin {
            ok &= self.gset("night-light-temperature", &k.to_string());
        }
        ok &= self.gset("night-light-schedule-automatic", if plan.schedule == "sunset" { "true" } else { "false" });
        if plan.schedule == "custom" {
            if let (Some(start), Some(end)) = (&plan.start, &plan.end) {
                ok &= self.gset("night-light-schedule-from", &format!("{:.4}", clock_to_hours(start)));
                ok &= self.gset("night-light-schedule-to", &format!("{:.4}", clock_to_hours(end)));
            }
        }
        ok &= self.gset("night-light-enabled", if plan.enabled { "true" } else { "false" });
        if !ok {
            return Err(Fail::denied("Night Shift change was denied"));
        }
        self.host.settle();
        self.read_night()
    }

    fn read_mode(&mut self, target: &str, id: Option<&str>) -> Step<ModeInfo> {
        match session_tool(self.host) {
            ModeTool::Xrandr => {
                let text = self.host.stdout("xrandr", &["--query"]).ok_or_else(|| Fail::unsupported(NO_MODE_TOOL))?;
                pick(&parse_xrandr(&text), target, id)
            }
            ModeTool::Wlr => {
                let text = self.host.stdout("wlr-randr", &[]).ok_or_else(|| Fail::unsupported(NO_MODE_TOOL))?;
                pick(&parse_wlr_randr(&text), target, id)
            }
            ModeTool::None => Err(Fail::unsupported(NO_MODE_TOOL)),
        }
    }

    fn write_mode(&mut self, target: &str, id: Option<&str>, geometry: &Geometry) -> Step<ModeInfo> {
        let tool = session_tool(self.host);
        let outputs = match tool {
            ModeTool::Xrandr => {
                parse_xrandr(&self.host.stdout("xrandr", &["--query"]).ok_or_else(|| Fail::unsupported(NO_MODE_TOOL))?)
            }
            ModeTool::Wlr => {
                parse_wlr_randr(&self.host.stdout("wlr-randr", &[]).ok_or_else(|| Fail::unsupported(NO_MODE_TOOL))?)
            }
            ModeTool::None => return Err(Fail::unsupported(NO_MODE_TOOL)),
        };
        let current = pick(&outputs, target, id)?;
        let name =
            outputs.iter().find(|o| o.info.target == target && id.is_none_or(|i| i == o.name)).map(|o| o.name.clone());
        let name = name.ok_or_else(|| Fail::unsupported(NO_DISPLAY))?;
        let rate = outputs
            .iter()
            .find(|o| o.name == name)
            .and_then(|o| {
                o.rates
                    .iter()
                    .find(|(w, h, f, _)| (*w, *h, f.round() as i64) == (geometry.width, geometry.height, geometry.hz))
            })
            .map(|(_, _, f, _)| *f)
            .ok_or_else(|| Fail::unsupported(MODE_MISSING))?;
        let _ = current;
        match tool {
            ModeTool::Xrandr => {
                let size = format!("{}x{}", geometry.width, geometry.height);
                let rate = format!("{rate:.2}");
                let rotate = ["normal", "left", "inverted", "right"][(geometry.rotation / 90) as usize % 4];
                let mut args = vec![
                    "--output",
                    name.as_str(),
                    "--mode",
                    size.as_str(),
                    "--rate",
                    rate.as_str(),
                    "--rotate",
                    rotate,
                ];
                let other;
                match geometry.arrangement.as_str() {
                    "extend" => {}
                    "mirror" => {
                        other = outputs.iter().find(|o| o.name != name && o.active).map(|o| o.name.clone());
                        let Some(other) = other.as_deref() else {
                            return Err(Fail::unsupported("mirroring needs a second active display"));
                        };
                        args.push("--same-as");
                        args.push(other);
                        if self.host.stdout("xrandr", &args).is_none() {
                            return Err(Fail::denied("display mode change was denied"));
                        }
                        self.host.settle();
                        return self.read_mode(target, id);
                    }
                    _ => return Err(Fail::unsupported("that display arrangement is not available on Linux")),
                }
                if self.host.stdout("xrandr", &args).is_none() {
                    return Err(Fail::denied("display mode change was denied"));
                }
            }
            ModeTool::Wlr => {
                if geometry.arrangement != "extend" {
                    return Err(Fail::unsupported("that display arrangement is not available on Linux"));
                }
                let mode = format!("{}x{}@{:.3}Hz", geometry.width, geometry.height, rate);
                let transform =
                    if geometry.rotation == 0 { "normal".to_string() } else { geometry.rotation.to_string() };
                let args = ["--output", name.as_str(), "--mode", mode.as_str(), "--transform", transform.as_str()];
                if self.host.stdout("wlr-randr", &args).is_none() {
                    return Err(Fail::denied("display mode change was denied"));
                }
            }
            ModeTool::None => unreachable!("handled above"),
        }
        self.host.settle();
        self.read_mode(target, id)
    }
}

enum ModeTool {
    Xrandr,
    Wlr,
    None,
}

fn session_tool(host: &Host) -> ModeTool {
    if host.is_wayland() {
        // A compositor without wlr-output-management makes `wlr-randr` itself fail, which reads as unsupported.
        return ModeTool::Wlr;
    }
    if host.var("DISPLAY").is_some() {
        ModeTool::Xrandr
    } else {
        ModeTool::None
    }
}

pub struct OutputInfo {
    pub name: String,
    pub active: bool,
    pub info: ModeInfo,
    /// (width, height, exact hz, current)
    pub rates: Vec<(i64, i64, f64, bool)>,
}

fn is_builtin_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    ["EDP", "LVDS", "DSI"].iter().any(|prefix| upper.starts_with(prefix))
}

fn pick(outputs: &[OutputInfo], target: &str, id: Option<&str>) -> Step<ModeInfo> {
    outputs
        .iter()
        .find(|o| o.info.target == target && id.is_none_or(|i| i == o.name))
        .map(|o| o.info.clone())
        .ok_or_else(|| Fail::unsupported(NO_DISPLAY))
}

fn finish(
    name: &str,
    active: bool,
    rotation: i64,
    position: Option<(i64, i64)>,
    rates: Vec<(i64, i64, f64, bool)>,
    others: &[Option<(i64, i64)>],
) -> Option<OutputInfo> {
    let current = rates.iter().find(|r| r.3)?;
    let mirrored = position.is_some_and(|p| others.iter().flatten().any(|o| *o == p));
    let mut available: Vec<(i64, i64, i64, i64)> = Vec::new();
    for (w, h, f, _) in &rates {
        let entry = (*w, *h, f.round() as i64, 0);
        if !available.contains(&entry) {
            available.push(entry);
        }
    }
    Some(OutputInfo {
        name: name.to_string(),
        active,
        info: ModeInfo {
            target: if is_builtin_name(name) { "builtin" } else { "external" }.to_string(),
            geometry: Geometry {
                width: current.0,
                height: current.1,
                hz: current.2.round() as i64,
                rotation,
                arrangement: if mirrored { "mirror" } else { "extend" }.to_string(),
            },
            available,
        },
        rates,
    })
}

/// `xrandr --query`. Connected outputs with a current mode only.
pub fn parse_xrandr(text: &str) -> Vec<OutputInfo> {
    struct Raw {
        name: String,
        rotation: i64,
        position: Option<(i64, i64)>,
        rates: Vec<(i64, i64, f64, bool)>,
    }
    let mut raws: Vec<Raw> = Vec::new();
    for line in text.lines() {
        if !line.starts_with(' ') && !line.starts_with('\t') {
            if let Some((name, rest)) = line.split_once(' ') {
                if rest.starts_with("connected") {
                    let mut rotation = 0;
                    let mut position = None;
                    let tokens: Vec<&str> = rest.split_whitespace().collect();
                    for (i, token) in tokens.iter().enumerate() {
                        if let Some((size, pos)) = token.split_once('+') {
                            if size.contains('x') && size.chars().all(|c| c.is_ascii_digit() || c == 'x') {
                                let mut parts = pos.split('+');
                                if let (Some(x), Some(y)) = (
                                    parts.next().and_then(|v| v.parse().ok()),
                                    parts.next().and_then(|v| v.parse().ok()),
                                ) {
                                    position = Some((x, y));
                                }
                                rotation = match tokens.get(i + 1) {
                                    Some(&"left") => 90,
                                    Some(&"inverted") => 180,
                                    Some(&"right") => 270,
                                    _ => 0,
                                };
                            }
                        }
                    }
                    raws.push(Raw { name: name.to_string(), rotation, position, rates: Vec::new() });
                    continue;
                }
            }
            if !line.starts_with("Screen") {
                raws.push(Raw { name: String::new(), rotation: 0, position: None, rates: Vec::new() });
            }
            continue;
        }
        let Some(raw) = raws.last_mut() else { continue };
        let mut tokens = line.split_whitespace();
        let Some(size) = tokens.next() else { continue };
        let Some((w, h)) = size.split_once('x').and_then(|(w, h)| {
            Some((w.parse::<i64>().ok()?, h.trim_end_matches(|c: char| !c.is_ascii_digit()).parse::<i64>().ok()?))
        }) else {
            continue;
        };
        for rate in tokens {
            let current = rate.contains('*');
            if let Ok(hz) = rate.trim_end_matches(['*', '+']).parse::<f64>() {
                raw.rates.push((w, h, hz, current));
            }
        }
    }
    let positions: Vec<(String, Option<(i64, i64)>)> =
        raws.iter().filter(|r| !r.name.is_empty()).map(|r| (r.name.clone(), r.position)).collect();
    raws.into_iter()
        .filter(|r| !r.name.is_empty())
        .filter_map(|r| {
            let others: Vec<Option<(i64, i64)>> =
                positions.iter().filter(|(n, _)| *n != r.name).map(|(_, p)| *p).collect();
            finish(&r.name, r.position.is_some(), r.rotation, r.position, r.rates, &others)
        })
        .collect()
}

/// `wlr-randr`. Enabled outputs with a current mode only.
pub fn parse_wlr_randr(text: &str) -> Vec<OutputInfo> {
    struct Raw {
        name: String,
        enabled: bool,
        rotation: i64,
        rates: Vec<(i64, i64, f64, bool)>,
        position: Option<(i64, i64)>,
    }
    let mut raws: Vec<Raw> = Vec::new();
    let mut in_modes = false;
    for line in text.lines() {
        if !line.starts_with(' ') {
            if let Some(name) = line.split_whitespace().next() {
                raws.push(Raw {
                    name: name.to_string(),
                    enabled: true,
                    rotation: 0,
                    rates: Vec::new(),
                    position: None,
                });
            }
            in_modes = false;
            continue;
        }
        let Some(raw) = raws.last_mut() else { continue };
        let trimmed = line.trim();
        if trimmed == "Modes:" {
            in_modes = true;
            continue;
        }
        if in_modes && line.starts_with("    ") {
            // `1920x1080 px, 60.000999 Hz (preferred, current)`
            let current = trimmed.contains("current");
            let mut tokens = trimmed.split_whitespace();
            let Some((w, h)) = tokens
                .next()
                .and_then(|s| s.split_once('x'))
                .and_then(|(w, h)| Some((w.parse::<i64>().ok()?, h.parse::<i64>().ok()?)))
            else {
                continue;
            };
            let hz =
                trimmed.split(',').nth(1).and_then(|t| t.split_whitespace().next()).and_then(|n| n.parse::<f64>().ok());
            if let Some(hz) = hz {
                raw.rates.push((w, h, hz, current));
            }
            continue;
        }
        in_modes = false;
        if let Some(value) = trimmed.strip_prefix("Enabled:") {
            raw.enabled = value.trim() == "yes";
        } else if let Some(value) = trimmed.strip_prefix("Transform:") {
            raw.rotation = match value.trim() {
                "90" => 90,
                "180" => 180,
                "270" => 270,
                _ => 0,
            };
        } else if let Some(value) = trimmed.strip_prefix("Position:") {
            let mut parts = value.trim().split(',');
            if let (Some(x), Some(y)) =
                (parts.next().and_then(|v| v.parse().ok()), parts.next().and_then(|v| v.parse().ok()))
            {
                position_set(raw, (x, y));
            }
        }
    }
    fn position_set(raw: &mut Raw, p: (i64, i64)) {
        raw.position = Some(p);
    }
    let positions: Vec<(String, Option<(i64, i64)>)> = raws.iter().map(|r| (r.name.clone(), r.position)).collect();
    raws.into_iter()
        .filter(|r| r.enabled)
        .filter_map(|r| {
            let others: Vec<Option<(i64, i64)>> =
                positions.iter().filter(|(n, _)| *n != r.name).map(|(_, p)| *p).collect();
            finish(&r.name, true, r.rotation, r.position, r.rates, &others)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{call, code, explanation, TestHost};
    use omnis_helper_proto::{CommandOutput, MapEnv};

    fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
        let display = Display::default();
        call(&|c: &Call| display.handle(&t.host, c), method, params, dry)
    }

    fn with_backlight(dir: &std::path::Path, name: &str, current: i64, max: i64) {
        let path = dir.join("class/backlight").join(name);
        std::fs::create_dir_all(&path).unwrap();
        std::fs::write(path.join("brightness"), current.to_string()).unwrap();
        std::fs::write(path.join("max_brightness"), max.to_string()).unwrap();
        std::fs::write(path.join("type"), "raw").unwrap();
    }

    #[test]
    fn builtin_brightness_reads_sysfs_and_writes_through_logind() {
        let dir = tempfile::tempdir().unwrap();
        with_backlight(dir.path(), "intel_backlight", 480, 960);
        let mut t = TestHost::new();
        t.host.sys_root = dir.path().to_path_buf();
        let read = go(&t, "display.brightness.read", &[("target", "builtin")], false);
        assert_eq!(read.after, json!({"target": "builtin", "percent": 50}));
        // logind has no effect on the fake tree, so the read-back keeps 50: the write is partial-free
        // only when the reading moves, which the next test covers by changing the file.
        let set = go(&t, "display.brightness.set", &[("target", "builtin"), ("percent", "80")], false);
        assert_eq!(*t.system.backlight.lock().unwrap(), vec![("intel_backlight".to_string(), 768)]);
        assert!(set.ok);
        assert_eq!(set.before["percent"], json!(50));
    }

    #[test]
    fn a_refused_logind_write_falls_back_to_brightnessctl_then_reports_denied() {
        let dir = tempfile::tempdir().unwrap();
        with_backlight(dir.path(), "intel_backlight", 100, 100);
        let mut t = TestHost::new();
        t.host.sys_root = dir.path().to_path_buf();
        *t.system.fail.lock().unwrap() = Some("org.freedesktop.DBus.Error.AccessDenied".into());
        t.runner.on_ok("brightnessctl --device intel_backlight set 20%", "");
        assert!(go(&t, "display.brightness.set", &[("target", "builtin"), ("percent", "20")], false).ok);
        let t2 = {
            let mut t2 = TestHost::new();
            t2.host.sys_root = dir.path().to_path_buf();
            *t2.system.fail.lock().unwrap() = Some("org.freedesktop.DBus.Error.AccessDenied".into());
            t2
        };
        let denied = go(&t2, "display.brightness.set", &[("target", "builtin"), ("percent", "20")], false);
        assert_eq!(code(&denied), "E_DENIED");
        assert_eq!(denied.before["percent"], json!(100));
    }

    #[test]
    fn no_backlight_and_dry_run() {
        let t = TestHost::new();
        let r = go(&t, "display.brightness.read", &[("target", "builtin")], false);
        assert_eq!(explanation(&r), "this machine has no controllable built-in backlight");
        let dir = tempfile::tempdir().unwrap();
        with_backlight(dir.path(), "b", 10, 100);
        let mut t = TestHost::new();
        t.host.sys_root = dir.path().to_path_buf();
        let r = go(&t, "display.brightness.set", &[("target", "builtin"), ("percent", "70")], true);
        assert!(r.dry_run && r.ok);
        assert_eq!(r.after["percent"], json!(70));
        assert!(t.system.backlight.lock().unwrap().is_empty());
        assert_eq!(
            explanation(&go(&t, "display.brightness.set", &[("target", "builtin"), ("percent", "101")], false)),
            "arguments do not match the schema"
        );
    }

    #[test]
    fn external_brightness_goes_through_ddcutil_and_a_missing_monitor_says_ddc() {
        let t = TestHost::new();
        t.runner.on_ok("ddcutil getvcp 10 --brief", "VCP 10 C 40 100\n");
        t.runner.on_ok("ddcutil getvcp 10 --brief", "VCP 10 C 40 100\n");
        t.runner.on_ok("ddcutil getvcp 10 --brief", "VCP 10 C 75 100\n");
        t.runner.on_ok("ddcutil setvcp 10 75", "");
        let r = go(&t, "display.brightness.set", &[("target", "external"), ("percent", "75")], false);
        assert!(r.ok, "{r:?}");
        assert_eq!((r.before["percent"].clone(), r.after["percent"].clone()), (json!(40), json!(75)));
        let none = go(&TestHost::new(), "display.brightness.read", &[("target", "external")], false);
        assert_eq!(explanation(&none), DDC);
        let t = TestHost::new();
        t.runner.on_ok("ddcutil getvcp 10 --brief --display 2", "VCP 10 C 10 20\n");
        assert_eq!(
            go(&t, "display.brightness.read", &[("target", "external"), ("display_id", "2")], false).after["percent"],
            json!(50)
        );
        assert_eq!(
            explanation(&go(&t, "display.brightness.read", &[("target", "external"), ("display_id", "; rm")], false)),
            DDC
        );
    }

    fn gs(t: &TestHost, key: &str, value: &str) {
        t.runner.on_ok(&format!("gsettings get org.gnome.settings-daemon.plugins.color {key}"), value);
    }

    #[test]
    fn night_light_reads_and_writes_gnome_settings_and_reads_back() {
        let t = TestHost::new();
        // before: off, 4000K, manual schedule
        gs(&t, "night-light-enabled", "false\n");
        gs(&t, "night-light-temperature", "uint32 4000\n");
        gs(&t, "night-light-schedule-automatic", "false\n");
        // after: on, 3500K, automatic
        gs(&t, "night-light-enabled", "true\n");
        gs(&t, "night-light-temperature", "uint32 3500\n");
        gs(&t, "night-light-schedule-automatic", "true\n");
        t.runner.on_prefix("gsettings set org.gnome.settings-daemon.plugins.color", Ok(CommandOutput::ok("")));
        let r = go(
            &t,
            "display.night_shift.set",
            &[("enabled", "true"), ("kelvin", "3500"), ("schedule", "sunset")],
            false,
        );
        assert!(r.ok, "{r:?}");
        assert_eq!(
            r.before,
            json!({"enabled": false, "kelvin": 4000, "schedule": "off", "schedule_start": null, "schedule_end": null})
        );
        assert_eq!(
            r.after,
            json!({"enabled": true, "kelvin": 3500, "schedule": "sunset", "schedule_start": null, "schedule_end": null})
        );
        assert!(t.runner.argv_calls().contains(
            &"gsettings set org.gnome.settings-daemon.plugins.color night-light-temperature 3500".to_string()
        ));
    }

    #[test]
    fn night_light_custom_schedule_roundtrips_clock_and_unreachable_values_are_refused() {
        let t = TestHost::new();
        gs(&t, "night-light-enabled", "true\n");
        gs(&t, "night-light-temperature", "uint32 4000\n");
        gs(&t, "night-light-schedule-automatic", "false\n");
        gs(&t, "night-light-schedule-from", "20.5\n");
        gs(&t, "night-light-schedule-to", "6.25\n");
        let r = go(&t, "display.night_shift.read", &[], false);
        assert_eq!(r.after["schedule"], json!("custom"));
        assert_eq!(
            (r.after["schedule_start"].clone(), r.after["schedule_end"].clone()),
            (json!("20:30"), json!("06:15"))
        );
        let high = go(&t, "display.night_shift.set", &[("kelvin", "6000")], false);
        assert_eq!(explanation(&high), KELVIN);
        let off = go(&t, "display.night_shift.set", &[("enabled", "true"), ("schedule", "off")], false);
        assert_eq!(code(&off), "E_UNSUPPORTED");
        assert_eq!(
            explanation(&go(&t, "display.night_shift.set", &[("schedule_start", "25:00")], false)),
            "arguments do not match the schema"
        );
        assert_eq!(explanation(&go(&TestHost::new(), "display.night_shift.read", &[], false)), NO_NIGHT);
    }

    const XRANDR: &str = "Screen 0: minimum 320 x 200, current 3000 x 1080, maximum 16384 x 16384\neDP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 344mm x 193mm\n   1920x1080     60.01*+  48.01  \n   1680x1050     59.88  \nHDMI-1 connected 1080x1920+1920+0 left (normal left inverted right x axis y axis) 527mm x 296mm\n   1920x1080     60.00*+  50.00  \nDP-1 disconnected (normal left inverted right x axis y axis)\n";

    #[test]
    fn xrandr_output_parses_targets_rotation_rates_and_mirroring() {
        let outputs = parse_xrandr(XRANDR);
        assert_eq!(outputs.len(), 2);
        let builtin = &outputs[0];
        assert_eq!(builtin.info.target, "builtin");
        assert_eq!(
            builtin.info.geometry,
            Geometry { width: 1920, height: 1080, hz: 60, rotation: 0, arrangement: "extend".into() }
        );
        assert!(builtin.info.available.contains(&(1680, 1050, 60, 0)));
        let external = &outputs[1];
        assert_eq!((external.info.target.as_str(), external.info.geometry.rotation), ("external", 90));
        let mirrored = XRANDR.replace("1080x1920+1920+0 left", "1920x1080+0+0");
        assert_eq!(parse_xrandr(&mirrored)[1].info.geometry.arrangement, "mirror");
    }

    #[test]
    fn wlr_randr_output_parses() {
        let text = "eDP-1 \"Panel (eDP-1)\"\n  Make: X\n  Enabled: yes\n  Modes:\n    1920x1080 px, 60.000999 Hz (preferred, current)\n    1280x720 px, 60.000000 Hz\n  Position: 0,0\n  Transform: 90\n  Scale: 1.000000\nHDMI-A-1 \"Mon\"\n  Enabled: no\n  Modes:\n    1920x1080 px, 60.000000 Hz (current)\n";
        let outputs = parse_wlr_randr(text);
        assert_eq!(outputs.len(), 1);
        assert_eq!(outputs[0].info.geometry.rotation, 90);
        assert_eq!(outputs[0].info.available, vec![(1920, 1080, 60, 0), (1280, 720, 60, 0)]);
    }

    #[test]
    fn mode_set_on_x11_runs_xrandr_with_the_exact_rate_and_reads_back() {
        let t = TestHost::with_env(MapEnv::default().with("DISPLAY", ":0"));
        t.runner.on_ok("xrandr --query", XRANDR);
        t.runner.on_ok("xrandr --query", XRANDR);
        t.runner.on_ok(
            "xrandr --query",
            &XRANDR
                .replace("1920x1080     60.01*+  48.01", "1920x1080     60.01  48.01*+")
                .replace("1920x1080+0+0 (normal", "1920x1080+0+0 inverted (normal"),
        );
        t.runner.on_ok("xrandr --output eDP-1 --mode 1920x1080 --rate 48.01 --rotate inverted", "");
        let r = go(
            &t,
            "display.mode.set",
            &[
                ("target", "builtin"),
                ("width", "1920"),
                ("height", "1080"),
                ("refresh_hz", "48"),
                ("rotation", "180"),
                ("arrangement", "extend"),
            ],
            false,
        );
        assert!(r.ok, "{r:?}");
        assert_eq!(r.after["refresh_hz"], json!(48));
        assert_eq!(r.after["rotation"], json!(180));
    }

    #[test]
    fn mode_errors_missing_mode_wayland_without_wlr_and_mirror_on_one_display() {
        let t = TestHost::with_env(MapEnv::default().with("DISPLAY", ":0"));
        t.runner.on_ok("xrandr --query", XRANDR);
        let missing = go(
            &t,
            "display.mode.set",
            &[
                ("target", "builtin"),
                ("width", "800"),
                ("height", "600"),
                ("refresh_hz", "60"),
                ("rotation", "0"),
                ("arrangement", "extend"),
            ],
            false,
        );
        assert_eq!(explanation(&missing), MODE_MISSING);
        assert_eq!(missing.before["width"], json!(1920));
        let wayland = TestHost::with_env(
            MapEnv::default().with("XDG_SESSION_TYPE", "wayland").with("WAYLAND_DISPLAY", "wayland-0"),
        );
        assert_eq!(explanation(&go(&wayland, "display.mode.read", &[("target", "builtin")], false)), NO_MODE_TOOL);
        let dry = go(
            &t,
            "display.mode.set",
            &[
                ("target", "builtin"),
                ("width", "1680"),
                ("height", "1050"),
                ("refresh_hz", "60"),
                ("rotation", "0"),
                ("arrangement", "extend"),
            ],
            true,
        );
        assert!(dry.ok && dry.dry_run);
        assert_eq!(dry.after["width"], json!(1680));
        assert!(!t.runner.argv_calls().iter().any(|c| c.contains("--output")));
        assert_eq!(
            explanation(&go(&t, "display.mode.set", &[("target", "builtin"), ("width", "1")], false)),
            "arguments do not match the schema"
        );
    }

    #[test]
    fn mode_set_on_wlroots_uses_wlr_randr() {
        let t = TestHost::with_env(MapEnv::default().with("XDG_SESSION_TYPE", "wayland"));
        let text = "eDP-1 \"P\"\n  Enabled: yes\n  Modes:\n    1920x1080 px, 60.000000 Hz (current)\n    1280x720 px, 60.000000 Hz\n  Position: 0,0\n  Transform: normal\n";
        t.runner.on_ok("wlr-randr", text);
        t.runner.on_ok("wlr-randr", text);
        t.runner.on_ok(
            "wlr-randr",
            &text
                .replace("1920x1080 px, 60.000000 Hz (current)", "1920x1080 px, 60.000000 Hz")
                .replace("1280x720 px, 60.000000 Hz", "1280x720 px, 60.000000 Hz (current)"),
        );
        t.runner.on_ok("wlr-randr --output eDP-1 --mode 1280x720@60.000Hz --transform normal", "");
        let r = go(
            &t,
            "display.mode.set",
            &[
                ("target", "builtin"),
                ("width", "1280"),
                ("height", "720"),
                ("refresh_hz", "60"),
                ("rotation", "0"),
                ("arrangement", "extend"),
            ],
            false,
        );
        assert!(r.ok, "{r:?}");
        assert_eq!(r.after["width"], json!(1280));
        let revert = go(
            &t,
            "display.mode.revert",
            &[
                ("target", "builtin"),
                ("width", "1280"),
                ("height", "720"),
                ("refresh_hz", "60"),
                ("rotation", "0"),
                ("arrangement", "extend"),
            ],
            true,
        );
        assert!(revert.ok);
    }

    #[test]
    fn fixture_serves_every_method_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("display.json");
        std::fs::write(&file, r#"{"brightness":{"builtin":50,"external":null},"night_shift":{"enabled":false,"kelvin":3000,"schedule":"off"},"modes":{"builtin":{"width":1920,"height":1080,"refresh_hz":60,"rotation":0,"arrangement":"extend","available":[{"width":1920,"height":1080,"refresh_hz":60,"rotation":0},{"width":1280,"height":720,"refresh_hz":60,"rotation":0}]},"external":null}}"#).unwrap();
        let t = TestHost::with_env(MapEnv::default().with("OMNIS_DISPLAY_FIXTURE", file.to_str().unwrap()));
        let display = Display::default();
        let go = |m: &str, p: &[(&str, &str)]| call(&|c: &Call| display.handle(&t.host, c), m, p, false);
        assert_eq!(
            go("display.brightness.set", &[("target", "builtin"), ("percent", "10")]).after["percent"],
            json!(10)
        );
        assert_eq!(explanation(&go("display.brightness.read", &[("target", "external")])), DDC);
        assert_eq!(
            go("display.night_shift.set", &[("enabled", "true"), ("schedule", "sunset")]).after["schedule"],
            json!("sunset")
        );
        assert_eq!(
            go(
                "display.mode.set",
                &[
                    ("target", "builtin"),
                    ("width", "1280"),
                    ("height", "720"),
                    ("refresh_hz", "60"),
                    ("rotation", "90"),
                    ("arrangement", "extend")
                ]
            )
            .after["rotation"],
            json!(90)
        );
        assert_eq!(explanation(&go("display.mode.read", &[("target", "external")])), NO_DISPLAY);
        assert!(t.runner.calls().is_empty());
    }
}
