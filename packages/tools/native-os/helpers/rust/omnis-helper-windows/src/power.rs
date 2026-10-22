//! power.*: transitions through `SetSuspendState` and `InitiateShutdownW`, the profile through the
//! built-in power schemes (`PowerGetActiveScheme`, `PowerSetActiveScheme`), the battery through
//! `GetSystemPowerStatus`, resources through cumulative kernel counters sampled over a short window.
//! Live backend: `sys/power.rs`, Windows only. Fixture: `OMNIS_POWER_FIXTURE`.
//!
//! `force` maps to the shutdown force flags; it does not apply to sleep. Scheduled transitions
//! (`when`) belong to the harness scheduler, so the helper refuses them rather than faking a timer.

use std::sync::Mutex;
use std::time::Instant;

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, Fail, FixtureCache, Step, PLAN_REASON};
use crate::host::{BatteryReading, Host, ProcRow, Scheme};

pub const METHODS: &[&str] = &["power.transition", "power.profile", "power.battery", "power.resources"];

#[derive(Default)]
pub struct Power {
    cache: FixtureCache<Value>,
    /// The fixture's profile changes in memory.
    profile: Mutex<Option<String>>,
}

impl Power {
    pub fn handle(&self, host: &Host, call: &Call) -> ToolResult {
        match self.cache.open(host, "power", |value| value.is_object().then(|| value.clone())) {
            Err(why) => ToolResult::unsupported(call.dry_run, why),
            Ok(Some(fixture)) => {
                let mut profile = self.profile.lock().unwrap_or_else(|p| p.into_inner());
                if profile.is_none() {
                    *profile = fixture["profile"].as_str().map(str::to_string);
                }
                match call.method {
                    "power.battery" => fixture_battery(&fixture, call),
                    "power.resources" => fixture_resources(&fixture, call),
                    "power.profile" => {
                        let current = profile.clone().unwrap_or_else(|| "balanced".to_string());
                        profile_call(call, current, &mut FixtureProfile(&mut profile))
                    }
                    "power.transition" => transition(host, call, true),
                    _ => ToolResult::unsupported(call.dry_run, "the helper does not implement that method"),
                }
            }
            Ok(None) => match call.method {
                "power.battery" => live_battery(host, call),
                "power.resources" => live_resources(host, call),
                "power.profile" => live_profile(host, call),
                "power.transition" => transition(host, call, false),
                _ => ToolResult::unsupported(call.dry_run, "the helper does not implement that method"),
            },
        }
    }
}

trait ProfileIo {
    fn set(&mut self, wire: &str) -> bool;
    fn get(&mut self) -> Option<String>;
}

struct FixtureProfile<'a>(&'a mut Option<String>);

impl ProfileIo for FixtureProfile<'_> {
    fn set(&mut self, wire: &str) -> bool {
        *self.0 = Some(wire.to_string());
        true
    }

    fn get(&mut self) -> Option<String> {
        self.0.clone()
    }
}

struct LiveProfile<'a>(&'a Host);

impl ProfileIo for LiveProfile<'_> {
    fn set(&mut self, wire: &str) -> bool {
        to_scheme(wire).is_some_and(|scheme| self.0.power.set_scheme(scheme).is_ok())
    }

    fn get(&mut self) -> Option<String> {
        self.0.settle();
        read_profile(self.0).ok()
    }
}

// ---------------------------------------------------------------- profile

pub fn to_wire(scheme: Scheme) -> &'static str {
    match scheme {
        Scheme::PowerSaver => "low_power",
        Scheme::Balanced => "balanced",
        Scheme::HighPerformance => "high_performance",
    }
}

pub fn to_scheme(profile: &str) -> Option<Scheme> {
    match profile {
        "low_power" => Some(Scheme::PowerSaver),
        "balanced" => Some(Scheme::Balanced),
        "high_performance" => Some(Scheme::HighPerformance),
        _ => None,
    }
}

/// Shared by the fixture and the live backend. `current` is already in wire form.
fn profile_call(call: &Call, current: String, io: &mut dyn ProfileIo) -> ToolResult {
    let dry = call.dry_run;
    let Some(requested) = call.params.str("profile") else {
        let snapshot = json!({"profile": current});
        return ToolResult::ok(dry, snapshot.clone(), snapshot, "a profile read changes nothing");
    };
    if !["low_power", "balanced", "high_performance"].contains(&requested) {
        return schema(dry);
    }
    let before = json!({"profile": current});
    if requested == current {
        return ToolResult::ok(dry, before.clone(), before, "the profile is already set");
    }
    if dry {
        return ToolResult::ok(true, before, json!({"profile": requested}), PLAN_REASON);
    }
    if !io.set(requested) {
        return ToolResult::denied(false, "the power profile change was refused").with_before(before);
    }
    let Some(after) = io.get() else {
        return ToolResult::fail(false, ErrorCode::Partial, "the power profile could not be read back")
            .with_before(before);
    };
    if after != requested {
        return ToolResult::fail(false, ErrorCode::Partial, "the power profile did not change")
            .with_before(before)
            .with_after(json!({"profile": after}));
    }
    ToolResult::ok(false, before, json!({"profile": after}), "").with_undo_handle(format!("power.profile:{current}"))
}

fn read_profile(host: &Host) -> Step<String> {
    match host.power.scheme() {
        Ok(Some(scheme)) => Ok(to_wire(scheme).to_string()),
        Ok(None) => Err(Fail::unsupported(
            "the active power plan is not Power saver, Balanced or High performance, so it has no profile name",
        )),
        Err(_) => Err(Fail::unsupported("the active power plan could not be read")),
    }
}

fn live_profile(host: &Host, call: &Call) -> ToolResult {
    let current = match read_profile(host) {
        Ok(p) => p,
        Err(fail) => return fail.into_result(call.dry_run),
    };
    profile_call(call, current, &mut LiveProfile(host))
}

// ---------------------------------------------------------------- battery

fn live_battery(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    if call.params.bool("include_processes") == Some(true) {
        // Windows exposes per-process energy only through ETW with elevation.
        return ToolResult::denied(dry, "per-process energy needs a privileged reading");
    }
    let reading = match host.power.battery() {
        Ok(Some(reading)) => reading,
        Ok(None) => return ToolResult::unsupported(dry, "this system has no battery"),
        Err(_) => return ToolResult::unsupported(dry, "the battery status could not be read"),
    };
    let summary = battery_json(&reading);
    ToolResult::ok(dry, summary.clone(), summary, "a battery read changes nothing")
}

/// `GetSystemPowerStatus` has no cycle count or design capacity, so `health` is `unknown` and
/// `cycles` null.
pub fn battery_json(reading: &BatteryReading) -> Value {
    json!({
        "percent": reading.percent.round().clamp(0.0, 100.0) as i64,
        "source": if reading.on_ac { "ac" } else { "battery" },
        "charging": reading.charging,
        "minutes_remaining": match reading.seconds_remaining {
            Some(seconds) if seconds > 0 && !reading.on_ac => json!(seconds / 60),
            _ => Value::Null,
        },
        "health": "unknown",
        "cycles": null,
    })
}

fn fixture_battery(fixture: &Value, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let bad = || ToolResult::unsupported(dry, "battery reading was not a summary");
    let (Some(percent), Some(source), Some(charging), Some(health)) = (
        fixture["percent"].as_i64().filter(|p| (0..=100).contains(p)),
        fixture["source"].as_str().filter(|s| *s == "ac" || *s == "battery"),
        fixture["charging"].as_bool(),
        fixture["health"].as_str().filter(|h| ["normal", "service", "unknown"].contains(h)),
    ) else {
        return bad();
    };
    let include = call.params.bool("include_processes") == Some(true);
    if include && fixture["privileged"] != json!(true) {
        return ToolResult::denied(dry, "per-process energy needs a privileged reading");
    }
    let mut summary = json!({
        "percent": percent,
        "source": source,
        "charging": charging,
        "minutes_remaining": fixture.get("minutes_remaining").cloned().unwrap_or(Value::Null),
        "health": health,
        "cycles": fixture.get("cycles").cloned().unwrap_or(Value::Null),
    });
    if include {
        let Some(items) = fixture["consumers"].as_array() else { return bad() };
        let consumers: Vec<Value> = items
            .iter()
            .take(5)
            .filter_map(|c| Some(json!({"name": safe_name(c["name"].as_str()?), "watts": c["watts"].as_i64()?})))
            .collect();
        summary["consumers"] = Value::Array(consumers);
    }
    ToolResult::ok(dry, summary.clone(), summary, "a battery read changes nothing")
}

// ---------------------------------------------------------------- resources

/// The anomaly names reach the model, so only plain process names pass.
pub fn safe_name(text: &str) -> String {
    let plain = !text.is_empty()
        && text.len() <= 32
        && text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if plain && !text.contains("sk-") {
        text.to_string()
    } else {
        "process".to_string()
    }
}

/// Busy share of the interval between two (busy, total) counter reads, in whole percent.
pub fn busy_percent(before: (u64, u64), after: (u64, u64)) -> i64 {
    let total = after.1.saturating_sub(before.1);
    if total == 0 {
        return 0;
    }
    let busy = after.0.saturating_sub(before.0).min(total);
    ((busy as f64 * 100.0 / total as f64).round() as i64).clamp(0, 100)
}

/// Processes that used at least half a core over `elapsed` seconds, or hold 2 GiB or more.
/// Returns `(cpu_percent, row)` sorted by CPU, busiest first.
pub fn anomalies(before: &[ProcRow], after: &[ProcRow], elapsed: f64) -> Vec<(i64, Value)> {
    let mut found: Vec<(i64, Value)> = Vec::new();
    for now in after {
        let Some(then) = before.iter().find(|p| p.pid == now.pid) else { continue };
        let seconds = now.cpu_100ns.saturating_sub(then.cpu_100ns) as f64 / 10_000_000.0;
        let cpu = (seconds / elapsed.max(0.001) * 100.0).round() as i64;
        if cpu >= 50 || now.rss_bytes >= 2 * 1024 * 1024 * 1024 {
            found.push((
                cpu,
                json!({"name": safe_name(&now.name), "cpu_percent": cpu.clamp(0, 100), "memory_bytes": now.rss_bytes}),
            ));
        }
    }
    found.sort_by_key(|anomaly| std::cmp::Reverse(anomaly.0));
    found
}

fn live_resources(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let unavailable = || ToolResult::unsupported(dry, "metrics were not a summary");
    let api = &host.power;
    let (Some(cores0), Some(disk0)) = (api.cpu_counters(), api.disk_counters()) else { return unavailable() };
    let procs0 = host.procs.list().unwrap_or_default();
    let started = Instant::now();
    if !host.sample.is_zero() {
        std::thread::sleep(host.sample);
    }
    let elapsed = started.elapsed().as_secs_f64().max(0.001);
    let (Some(cores1), Some(disk1), Some(memory)) = (api.cpu_counters(), api.disk_counters(), api.memory()) else {
        return unavailable();
    };
    let per_core: Vec<i64> = cores0.iter().zip(&cores1).take(32).map(|(a, b)| busy_percent(*a, *b)).collect();
    let sum = |cores: &[(u64, u64)]| cores.iter().fold((0u64, 0u64), |acc, c| (acc.0 + c.0, acc.1 + c.1));
    let rate = |before: u64, after: u64| {
        if host.sample.is_zero() {
            0
        } else {
            (after.saturating_sub(before) as f64 / elapsed) as i64
        }
    };
    let found = if host.sample.is_zero() {
        Vec::new()
    } else {
        anomalies(&procs0, &host.procs.list().unwrap_or_default(), elapsed)
    };
    let summary = json!({
        "cpu_percent": busy_percent(sum(&cores0), sum(&cores1)),
        "per_core": per_core,
        "memory": {"used_bytes": memory.used, "cached_bytes": memory.cached, "free_bytes": memory.free},
        "disk": {"read_bytes_per_sec": rate(disk0.0, disk1.0), "write_bytes_per_sec": rate(disk0.1, disk1.1)},
        "gpu_percent": null,
        "anomalies": found.into_iter().take(5).map(|(_, v)| v).collect::<Vec<_>>(),
    });
    ToolResult::ok(dry, summary.clone(), summary, "a diagnostics read changes nothing")
}

fn fixture_resources(fixture: &Value, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let whole = |key: &str| fixture[key].as_i64().filter(|n| *n >= 0);
    let (Some(cpu), Some(used), Some(cached), Some(free), Some(read), Some(written)) = (
        whole("cpu_percent").filter(|n| *n <= 100),
        whole("used_bytes"),
        whole("cached_bytes"),
        whole("free_bytes"),
        whole("read_bytes_per_sec"),
        whole("write_bytes_per_sec"),
    ) else {
        return ToolResult::unsupported(dry, "metrics were not a summary");
    };
    let (Some(cores), Some(items)) = (fixture["per_core"].as_array(), fixture["anomalies"].as_array()) else {
        return ToolResult::unsupported(dry, "metrics were not a summary");
    };
    let summary = json!({
        "cpu_percent": cpu,
        "per_core": cores.iter().take(32).filter_map(Value::as_i64).collect::<Vec<_>>(),
        "memory": {"used_bytes": used, "cached_bytes": cached, "free_bytes": free},
        "disk": {"read_bytes_per_sec": read, "write_bytes_per_sec": written},
        "gpu_percent": fixture.get("gpu_percent").cloned().unwrap_or(Value::Null),
        "anomalies": items.iter().take(5).filter_map(|a| Some(json!({"name": safe_name(a["name"].as_str()?), "cpu_percent": a["cpu_percent"].as_i64()?, "memory_bytes": a["memory_bytes"].as_i64()?}))).collect::<Vec<_>>(),
    });
    ToolResult::ok(dry, summary.clone(), summary, "a diagnostics read changes nothing")
}

// ---------------------------------------------------------------- transition

fn transition(host: &Host, call: &Call, fixture: bool) -> ToolResult {
    let dry = call.dry_run;
    let p = call.params;
    let Some(action) = p.str("action") else { return schema(dry) };
    if !["sleep", "hibernate", "restart", "shutdown"].contains(&action) {
        return schema(dry);
    }
    if p.has("when") {
        return ToolResult::unsupported(dry, "timed power transitions are scheduled by the harness, not the helper");
    }
    let force = p.bool("force").unwrap_or(false);
    let confirmed = p.bool("confirmed") == Some(true);
    let after = json!({"action": action, "force": force, "mechanism": if dry { "preview" } else { "helper" }});
    // The capability query is a read, so it also gates a dry run: a plan the system cannot carry out is not a plan.
    if !fixture && (action == "sleep" || action == "hibernate") && !host.power.can_suspend(action == "hibernate") {
        return ToolResult::unsupported(dry, format!("this system cannot {action}"));
    }
    if dry {
        return ToolResult::ok(true, Value::Null, after, PLAN_REASON);
    }
    if !confirmed {
        return ToolResult::denied(false, "tier 3 requires confirmation");
    }
    if !fixture {
        let done = match action {
            "sleep" => host.power.suspend(false),
            "hibernate" => host.power.suspend(true),
            "restart" => host.power.shutdown(true, force),
            _ => host.power.shutdown(false, force),
        };
        if let Err(why) = done {
            return if why == "denied" {
                ToolResult::denied(false, "permission was refused")
            } else {
                ToolResult::unsupported(false, "the power helper cannot do that")
            };
        }
    }
    ToolResult::ok(
        false,
        Value::Null,
        json!({"action": action, "force": force, "mechanism": "helper", "applied": true}),
        "a power transition cannot be undone by the tool",
    )
}

#[cfg(test)]
#[path = "power_tests.rs"]
mod tests;
