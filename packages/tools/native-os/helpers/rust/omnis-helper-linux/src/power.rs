//! power.*: transitions through logind (D-Bus), the profile through `powerprofilesctl`, the battery
//! through UPower (D-Bus) and `/sys`, resources through `/proc`. Fixture: `OMNIS_POWER_FIXTURE`.
//!
//! logind has no "force" flag: `force` is accepted and reported, and an inhibitor that blocks the
//! transition comes back as `E_DENIED`. Scheduled transitions (`when`) belong to the harness
//! scheduler, so the helper refuses them rather than faking a timer.

use std::sync::Mutex;
use std::time::Instant;

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::{json, Value};

use crate::common::{schema, FixtureCache, Step, PLAN_REASON};
use crate::host::{BatteryReading, Host};
use crate::procfs;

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
        to_tool(wire).is_some_and(|tool| self.0.stdout("powerprofilesctl", &["set", tool]).is_some())
    }

    fn get(&mut self) -> Option<String> {
        self.0.settle();
        read_profile(self.0).ok()
    }
}

// ---------------------------------------------------------------- profile

fn to_wire(profile: &str) -> Option<&'static str> {
    match profile {
        "power-saver" => Some("low_power"),
        "balanced" => Some("balanced"),
        "performance" => Some("high_performance"),
        _ => None,
    }
}

fn to_tool(profile: &str) -> Option<&'static str> {
    match profile {
        "low_power" => Some("power-saver"),
        "balanced" => Some("balanced"),
        "high_performance" => Some("performance"),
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
    let text = host.stdout("powerprofilesctl", &["get"]).ok_or_else(|| {
        crate::common::Fail::unsupported(
            "power profiles are not available (power-profiles-daemon is not installed or not running)",
        )
    })?;
    to_wire(text.trim())
        .map(str::to_string)
        .ok_or_else(|| crate::common::Fail::unsupported("the power profile is not one this helper knows"))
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
        // No unprivileged source for per-process energy exists on Linux (powertop needs root).
        return ToolResult::denied(dry, "per-process energy needs a privileged reading");
    }
    let reading = match host.system_bus.battery() {
        Ok(Some(reading)) => reading,
        Ok(None) => return ToolResult::unsupported(dry, "this system has no battery"),
        Err(_) => return ToolResult::unsupported(dry, "UPower is not available"),
    };
    let summary = battery_json(&reading, cycle_count(host));
    ToolResult::ok(dry, summary.clone(), summary, "a battery read changes nothing")
}

pub fn battery_json(reading: &BatteryReading, cycles: Option<i64>) -> Value {
    let charging = reading.state == 1;
    let seconds = if charging {
        reading.seconds_to_full
    } else if reading.on_battery {
        reading.seconds_to_empty
    } else {
        0
    };
    let health = match reading.capacity_percent {
        Some(capacity) if capacity >= 80.0 => "normal",
        Some(_) => "service",
        None => "unknown",
    };
    json!({
        "percent": reading.percent.round().clamp(0.0, 100.0) as i64,
        "source": if reading.on_battery { "battery" } else { "ac" },
        "charging": charging,
        "minutes_remaining": if seconds > 0 { json!(seconds / 60) } else { Value::Null },
        "health": health,
        "cycles": cycles,
    })
}

fn cycle_count(host: &Host) -> Option<i64> {
    let dir = host.sys_root.join("class/power_supply");
    let mut names: Vec<_> = std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).collect();
    names.sort();
    names.into_iter().find_map(|path| {
        let kind = std::fs::read_to_string(path.join("type")).ok()?;
        if kind.trim() != "Battery" {
            return None;
        }
        std::fs::read_to_string(path.join("cycle_count")).ok()?.trim().parse::<i64>().ok().filter(|n| *n > 0)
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

fn live_resources(host: &Host, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    let root = &host.proc_root;
    let unavailable = || ToolResult::unsupported(dry, "metrics were not a summary");
    let (Some((cores0, total0)), Some(disk0)) = (procfs::cpu_times(root), procfs::disk_sectors(root)) else {
        return unavailable();
    };
    let procs0 = procfs::list(root);
    let started = Instant::now();
    if !host.sample.is_zero() {
        std::thread::sleep(host.sample);
    }
    let elapsed = started.elapsed().as_secs_f64().max(0.001);
    let (Some((cores1, total1)), Some(disk1), Some(memory)) =
        (procfs::cpu_times(root), procfs::disk_sectors(root), procfs::memory(root))
    else {
        return unavailable();
    };
    let per_core: Vec<i64> = cores0.iter().zip(&cores1).take(32).map(|(a, b)| procfs::busy_percent(*a, *b)).collect();
    let rate = |before: u64, after: u64| {
        if host.sample.is_zero() {
            0
        } else {
            (after.saturating_sub(before) as f64 * 512.0 / elapsed) as i64
        }
    };
    let ticks = nix::unistd::sysconf(nix::unistd::SysconfVar::CLK_TCK).ok().flatten().unwrap_or(100) as f64;
    let mut anomalies: Vec<(i64, Value)> = Vec::new();
    if !host.sample.is_zero() {
        for after in procfs::list(root) {
            let Some(before) = procs0.iter().find(|p| p.pid == after.pid) else { continue };
            let cpu =
                ((after.cpu_ticks.saturating_sub(before.cpu_ticks)) as f64 / ticks / elapsed * 100.0).round() as i64;
            if cpu >= 50 || after.rss_bytes >= 2 * 1024 * 1024 * 1024 {
                anomalies.push((cpu, json!({"name": safe_name(&after.name), "cpu_percent": cpu.clamp(0, 100), "memory_bytes": after.rss_bytes})));
            }
        }
        anomalies.sort_by_key(|anomaly| std::cmp::Reverse(anomaly.0));
    }
    let summary = json!({
        "cpu_percent": procfs::busy_percent(total0, total1),
        "per_core": per_core,
        "memory": {"used_bytes": memory.used, "cached_bytes": memory.cached, "free_bytes": memory.free},
        "disk": {"read_bytes_per_sec": rate(disk0.0, disk1.0), "write_bytes_per_sec": rate(disk0.1, disk1.1)},
        "gpu_percent": null,
        "anomalies": anomalies.into_iter().take(5).map(|(_, v)| v).collect::<Vec<_>>(),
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
    let logind = match action {
        "sleep" => "Suspend",
        "hibernate" => "Hibernate",
        "restart" => "Reboot",
        "shutdown" => "PowerOff",
        _ => return schema(dry),
    };
    if p.has("when") {
        return ToolResult::unsupported(dry, "timed power transitions are scheduled by the harness, not the helper");
    }
    let force = p.bool("force").unwrap_or(false);
    let confirmed = p.bool("confirmed") == Some(true);
    let after = json!({"action": action, "force": force, "mechanism": if dry { "preview" } else { "helper" }});
    if !fixture {
        // `CanXxx` is a read, so it also gates a dry run: a plan the system cannot carry out is not a plan.
        match host.system_bus.power_can(logind) {
            Ok(answer) if answer == "yes" || answer == "challenge" => {}
            Ok(_) => return ToolResult::unsupported(dry, format!("this system cannot {action}")),
            Err(_) => return ToolResult::unsupported(dry, "logind is not available"),
        }
    }
    if dry {
        return ToolResult::ok(true, Value::Null, after, PLAN_REASON);
    }
    if !confirmed {
        return ToolResult::denied(false, "tier 3 requires confirmation");
    }
    if !fixture {
        if let Err(why) = host.system_bus.power_do(logind) {
            let denied = ["AccessDenied", "Interactive authentication", "inhibited", "Operation not permitted"]
                .iter()
                .any(|m| why.contains(m));
            return if denied {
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
