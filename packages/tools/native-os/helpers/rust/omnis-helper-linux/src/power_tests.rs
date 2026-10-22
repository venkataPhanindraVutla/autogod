use super::*;
use crate::testing::{call, code, explanation, TestHost};
use omnis_helper_proto::{CommandOutput, MapEnv};

fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
    let power = Power::default();
    call(&|c: &Call| power.handle(&t.host, c), method, params, dry)
}

fn battery(on_battery: bool, state: u32) -> BatteryReading {
    BatteryReading {
        percent: 71.6,
        state,
        on_battery,
        seconds_to_empty: 7200,
        seconds_to_full: 1800,
        capacity_percent: Some(88.0),
    }
}

#[test]
fn battery_summary_maps_upower_state_and_reads_the_cycle_count_from_sys() {
    let dir = tempfile::tempdir().unwrap();
    let bat = dir.path().join("class/power_supply/BAT0");
    std::fs::create_dir_all(&bat).unwrap();
    std::fs::write(bat.join("type"), "Battery\n").unwrap();
    std::fs::write(bat.join("cycle_count"), "312\n").unwrap();
    let mut t = TestHost::new();
    t.host.sys_root = dir.path().to_path_buf();
    *t.system.battery.lock().unwrap() = Some(battery(true, 2));
    let r = go(&t, "power.battery", &[], false);
    assert_eq!(
        r.after,
        json!({"percent": 72, "source": "battery", "charging": false, "minutes_remaining": 120, "health": "normal", "cycles": 312})
    );
    *t.system.battery.lock().unwrap() = Some(battery(false, 1));
    let r = go(&t, "power.battery", &[], false);
    assert_eq!(
        (r.after["source"].clone(), r.after["charging"].clone(), r.after["minutes_remaining"].clone()),
        (json!("ac"), json!(true), json!(30))
    );
    *t.system.battery.lock().unwrap() =
        Some(BatteryReading { capacity_percent: Some(55.0), seconds_to_empty: 0, ..battery(true, 2) });
    let r = go(&t, "power.battery", &[], false);
    assert_eq!(
        (r.after["health"].clone(), r.after["minutes_remaining"].clone(), r.after["cycles"].clone()),
        (json!("service"), Value::Null, json!(312))
    );
}

#[test]
fn no_battery_unprivileged_energy_and_a_bus_failure_are_reported_honestly() {
    let t = TestHost::new();
    assert_eq!(explanation(&go(&t, "power.battery", &[], false)), "this system has no battery");
    *t.system.battery.lock().unwrap() = Some(battery(true, 2));
    let r = go(&t, "power.battery", &[("include_processes", "true")], false);
    assert_eq!((code(&r), explanation(&r).as_str()), ("E_DENIED", "per-process energy needs a privileged reading"));
    *t.system.fail.lock().unwrap() = Some("no bus".into());
    assert_eq!(explanation(&go(&t, "power.battery", &[], false)), "UPower is not available");
}

#[test]
fn resources_come_from_proc() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::write(
        root.join("stat"),
        "cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 50 0 50 350 50 0 0 0 0 0\ncpu1 50 0 50 350 50 0 0 0 0 0\n",
    )
    .unwrap();
    std::fs::write(root.join("meminfo"), "MemTotal: 8000 kB\nMemFree: 1000 kB\nMemAvailable: 5000 kB\nBuffers: 100 kB\nCached: 2000 kB\nSReclaimable: 200 kB\n").unwrap();
    std::fs::write(root.join("diskstats"), "   8       0 sda 1 0 100 0 1 0 200 0 0 0 0\n").unwrap();
    std::fs::create_dir_all(root.join("1")).unwrap();
    std::fs::write(root.join("1/stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 1 1 0 0 20 0 1 0 1 1 1 0").unwrap();
    let mut t = TestHost::new();
    t.host.proc_root = root.to_path_buf();
    let r = go(&t, "power.resources", &[], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(
        r.after["memory"],
        json!({"used_bytes": 3000 * 1024, "cached_bytes": 2300 * 1024, "free_bytes": 1000 * 1024})
    );
    assert_eq!(r.after["per_core"], json!([0, 0]));
    assert_eq!(r.after["gpu_percent"], Value::Null);
    assert_eq!(r.after["anomalies"], json!([]));
    let missing = go(&TestHost::new(), "power.resources", &[], false);
    assert_eq!(explanation(&missing), "metrics were not a summary");
}

#[test]
fn process_names_in_anomalies_are_sanitised() {
    assert_eq!(safe_name("chrome"), "chrome");
    assert_eq!(safe_name("sk-live-abc"), "process");
    assert_eq!(safe_name("a b"), "process");
    assert_eq!(safe_name(&"x".repeat(33)), "process");
}

#[test]
fn profile_read_set_and_read_back_with_the_wire_names() {
    let t = TestHost::new();
    t.runner.on_ok("powerprofilesctl get", "balanced\n");
    t.runner.on_ok("powerprofilesctl get", "power-saver\n");
    t.runner.on_ok("powerprofilesctl set power-saver", "");
    let r = go(&t, "power.profile", &[("profile", "low_power")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!((r.before["profile"].clone(), r.after["profile"].clone()), (json!("balanced"), json!("low_power")));
    assert_eq!(r.undo_handle.as_deref(), Some("power.profile:balanced"));
    let perf = TestHost::new();
    perf.runner.on_ok("powerprofilesctl get", "performance\n");
    assert_eq!(go(&perf, "power.profile", &[], false).after["profile"], json!("high_performance"));
}

#[test]
fn profile_failures_and_dry_runs() {
    let stuck = TestHost::new();
    stuck.runner.on_ok("powerprofilesctl get", "balanced\n");
    stuck.runner.on_ok("powerprofilesctl set power-saver", "");
    assert_eq!(code(&go(&stuck, "power.profile", &[("profile", "low_power")], false)), "E_PARTIAL");
    let refused = TestHost::new();
    refused.runner.on_ok("powerprofilesctl get", "balanced\n");
    refused.runner.on("powerprofilesctl set power-saver", Ok(CommandOutput::failed(1, "denied")));
    assert_eq!(code(&go(&refused, "power.profile", &[("profile", "low_power")], false)), "E_DENIED");
    let dry = TestHost::new();
    dry.runner.on_ok("powerprofilesctl get", "balanced\n");
    let r = go(&dry, "power.profile", &[("profile", "high_performance")], true);
    assert!(r.dry_run && r.ok);
    assert_eq!(r.after["profile"], json!("high_performance"));
    assert!(!dry.runner.argv_calls().iter().any(|c| c.contains(" set ")));
    assert_eq!(
        explanation(&go(&dry, "power.profile", &[("profile", "turbo")], false)),
        "arguments do not match the schema"
    );
    assert!(
        explanation(&go(&TestHost::new(), "power.profile", &[], false)).starts_with("power profiles are not available")
    );
}

#[test]
fn transitions_go_through_logind_only_when_confirmed() {
    let t = TestHost::new();
    let preview = go(&t, "power.transition", &[("action", "shutdown")], true);
    assert_eq!(preview.after, json!({"action": "shutdown", "force": false, "mechanism": "preview"}));
    assert!(t.system.power.lock().unwrap().is_empty());
    let unconfirmed = go(&t, "power.transition", &[("action", "shutdown")], false);
    assert_eq!((code(&unconfirmed), explanation(&unconfirmed).as_str()), ("E_DENIED", "tier 3 requires confirmation"));
    assert!(t.system.power.lock().unwrap().is_empty());
    let done = go(&t, "power.transition", &[("action", "restart"), ("confirmed", "true"), ("force", "true")], false);
    assert!(done.ok);
    assert_eq!(done.after, json!({"action": "restart", "force": true, "mechanism": "helper", "applied": true}));
    assert_eq!(*t.system.power.lock().unwrap(), vec!["Reboot".to_string()]);
    for (action, method) in [("sleep", "Suspend"), ("hibernate", "Hibernate"), ("shutdown", "PowerOff")] {
        assert!(go(&t, "power.transition", &[("action", action), ("confirmed", "true")], false).ok);
        assert_eq!(t.system.power.lock().unwrap().last().map(String::as_str), Some(method));
    }
}

#[test]
fn transition_refusals_are_typed() {
    let t = TestHost::new();
    t.system.can.lock().unwrap().insert("Hibernate".into(), "na".into());
    let r = go(&t, "power.transition", &[("action", "hibernate"), ("confirmed", "true")], false);
    assert_eq!(explanation(&r), "this system cannot hibernate");
    assert_eq!(
        explanation(&go(&t, "power.transition", &[("action", "hibernate")], true)),
        "this system cannot hibernate"
    );
    *t.system.fail.lock().unwrap() =
        Some("org.freedesktop.DBus.Error.AccessDenied: Interactive authentication required".into());
    assert_eq!(code(&go(&t, "power.transition", &[("action", "sleep"), ("confirmed", "true")], false)), "E_DENIED");
    assert_eq!(
        explanation(&go(&t, "power.transition", &[("action", "nap")], false)),
        "arguments do not match the schema"
    );
    let timed = go(&t, "power.transition", &[("action", "sleep"), ("when", "later")], false);
    assert_eq!(explanation(&timed), "timed power transitions are scheduled by the harness, not the helper");
}

#[test]
fn the_fixture_serves_battery_resources_and_profile_without_touching_the_system() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("power.json");
    std::fs::write(&file, r#"{"percent":80,"source":"battery","charging":false,"minutes_remaining":100,"health":"normal","cycles":5,"privileged":true,"consumers":[{"name":"firefox","watts":4},{"name":"bad name","watts":1}],"cpu_percent":10,"per_core":[10,20],"used_bytes":1,"cached_bytes":2,"free_bytes":3,"read_bytes_per_sec":4,"write_bytes_per_sec":5,"gpu_percent":null,"anomalies":[{"name":"top","cpu_percent":99,"memory_bytes":7}],"profile":"balanced"}"#).unwrap();
    let t = TestHost::with_env(MapEnv::default().with("OMNIS_POWER_FIXTURE", file.to_str().unwrap()));
    let power = Power::default();
    let go = |m: &str, p: &[(&str, &str)]| call(&|c: &Call| power.handle(&t.host, c), m, p, false);
    let b = go("power.battery", &[("include_processes", "true")]);
    assert_eq!(b.after["consumers"], json!([{"name": "firefox", "watts": 4}, {"name": "process", "watts": 1}]));
    assert_eq!(go("power.resources", &[]).after["anomalies"][0]["name"], json!("top"));
    assert_eq!(go("power.profile", &[("profile", "low_power")]).after["profile"], json!("low_power"));
    assert_eq!(go("power.profile", &[]).after["profile"], json!("low_power"));
    assert!(go("power.transition", &[("action", "shutdown"), ("confirmed", "true")]).ok);
    assert!(t.system.power.lock().unwrap().is_empty() && t.runner.calls().is_empty());
}
