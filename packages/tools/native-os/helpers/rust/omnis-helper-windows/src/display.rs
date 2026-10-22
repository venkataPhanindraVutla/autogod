//! display.*: brightness, night light and mode.
//! Live backend (`sys/display.rs`, Windows only): the laptop panel through WMI
//! (`WmiMonitorBrightness`, `WmiMonitorBrightnessMethods`), external monitors through DDC/CI
//! (`GetMonitorBrightness`, `SetMonitorBrightness`), mode and arrangement through
//! `ChangeDisplaySettingsExW` and `SetDisplayConfig`. Night light has no public API: `E_UNSUPPORTED`.
//! The 15 s revert timer lives in the tool server; `display.mode.revert` is a plain set here.
//! Fixture: `OMNIS_DISPLAY_FIXTURE`.

use std::collections::HashMap;

use omnis_helper_proto::{Call, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, Fail, FixtureCache, Step, PLAN_REASON};
use crate::host::{locked, Host};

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
pub const NO_DISPLAY: &str = "that display is not connected";
pub const NO_NIGHT: &str = "Windows has no public API for night light, so it cannot be read or changed";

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
            Ok(None) => run(&mut **locked(&host.display), call),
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

// ---------------------------------------------------------------- Windows value mappings

/// `DMDO_DEFAULT`, `DMDO_90`, `DMDO_180`, `DMDO_270` to degrees.
pub fn degrees_of_dmdo(value: u32) -> i64 {
    match value {
        1 => 90,
        2 => 180,
        3 => 270,
        _ => 0,
    }
}

pub fn dmdo_of_degrees(degrees: i64) -> u32 {
    match degrees {
        90 => 1,
        180 => 2,
        270 => 3,
        _ => 0,
    }
}

/// `DISPLAYCONFIG_TOPOLOGY_ID`: 1 internal, 2 clone, 4 extend, 8 external.
pub fn arrangement_of_topology(id: u32) -> &'static str {
    match id {
        2 => "mirror",
        8 => "secondary_only",
        _ => "extend",
    }
}

/// The modes `EnumDisplaySettingsExW` lists, one per size and rate, largest and fastest first.
/// Windows lists a mode once per colour depth and scaling flag, so duplicates are common.
pub fn sorted_modes(raw: &[(i64, i64, i64)], rotation: i64) -> Vec<(i64, i64, i64, i64)> {
    let mut modes: Vec<(i64, i64, i64)> = raw.iter().copied().filter(|(w, h, f)| *w > 0 && *h > 0 && *f > 1).collect();
    modes.sort_by(|a, b| (b.0 * b.1, b.2).cmp(&(a.0 * a.1, a.2)).then(a.cmp(b)));
    modes.dedup();
    modes.into_iter().map(|(w, h, f)| (w, h, f, rotation)).collect()
}

/// Whether a read-back is the mode that was asked for.
pub fn geometry_reached(read: &Geometry, want: &Geometry) -> bool {
    (read.width, read.height, read.hz, read.rotation) == (want.width, want.height, want.hz, want.rotation)
        && read.arrangement == want.arrangement
}

#[cfg(test)]
mod windows_tests {
    use super::*;

    #[test]
    fn orientation_constants_map_to_degrees_and_back() {
        for degrees in [0, 90, 180, 270] {
            assert_eq!(degrees_of_dmdo(dmdo_of_degrees(degrees)), degrees);
        }
        assert_eq!(degrees_of_dmdo(9), 0);
    }

    #[test]
    fn topology_ids_map_to_arrangements() {
        assert_eq!(arrangement_of_topology(4), "extend");
        assert_eq!(arrangement_of_topology(2), "mirror");
        assert_eq!(arrangement_of_topology(8), "secondary_only");
        assert_eq!(arrangement_of_topology(1), "extend");
    }

    #[test]
    fn mode_lists_are_deduplicated_sorted_and_carry_the_current_rotation() {
        let raw =
            [(1280, 720, 60), (1920, 1080, 60), (1920, 1080, 60), (1920, 1080, 144), (640, 480, 1), (1280, 720, 30)];
        assert_eq!(
            sorted_modes(&raw, 90),
            vec![(1920, 1080, 144, 90), (1920, 1080, 60, 90), (1280, 720, 60, 90), (1280, 720, 30, 90)]
        );
    }

    #[test]
    fn a_mode_read_back_must_match_size_rate_rotation_and_arrangement() {
        let want = Geometry { width: 1920, height: 1080, hz: 60, rotation: 0, arrangement: "extend".into() };
        assert!(geometry_reached(&want, &want));
        assert!(!geometry_reached(&Geometry { hz: 59, ..want.clone() }, &want));
        assert!(!geometry_reached(&Geometry { arrangement: "mirror".into(), ..want.clone() }, &want));
    }
}
