use super::*;
use crate::host::MemoryReading;
use crate::testing::{call, code, explanation, TestHost};
use omnis_helper_proto::MapEnv;

fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
    let power = Power::default();
    call(&|c: &Call| power.handle(&t.host, c), method, params, dry)
}

fn battery(on_ac: bool, charging: bool, seconds: Option<i64>) -> BatteryReading {
    BatteryReading { percent: 71.6, on_ac, charging, seconds_remaining: seconds }
}

#[test]
fn battery_summary_maps_the_power_status() {
    let t = TestHost::new();
    *t.power.battery.lock().unwrap() = Some(battery(false, false, Some(7200)));
    let r = go(&t, "power.battery", &[], false);
    assert_eq!(
        r.after,
        json!({"percent": 72, "source": "battery", "charging": false, "minutes_remaining": 120, "health": "unknown", "cycles": null})
    );
    *t.power.battery.lock().unwrap() = Some(battery(true, true, Some(1800)));
    let r = go(&t, "power.battery", &[], false);
    assert_eq!(
        (r.after["source"].clone(), r.after["charging"].clone(), r.after["minutes_remaining"].clone()),
        (json!("ac"), json!(true), Value::Null),
        "Windows reports the time left on battery only"
    );
    *t.power.battery.lock().unwrap() = Some(battery(false, false, None));
    assert_eq!(go(&t, "power.battery", &[], false).after["minutes_remaining"], Value::Null);
}

#[test]
fn no_battery_unprivileged_energy_and_an_api_failure_are_reported_honestly() {
    let t = TestHost::new();
    assert_eq!(explanation(&go(&t, "power.battery", &[], false)), "this system has no battery");
    *t.power.battery.lock().unwrap() = Some(battery(false, false, None));
    let r = go(&t, "power.battery", &[("include_processes", "true")], false);
    assert_eq!((code(&r), explanation(&r).as_str()), ("E_DENIED", "per-process energy needs a privileged reading"));
    *t.power.fail.lock().unwrap() = Some("no api".into());
    assert_eq!(explanation(&go(&t, "power.battery", &[], false)), "the battery status could not be read");
}

#[test]
fn busy_share_is_computed_between_two_counter_reads() {
    assert_eq!(busy_percent((100, 1000), (400, 2000)), 30);
    assert_eq!(busy_percent((0, 0), (0, 0)), 0);
    assert_eq!(busy_percent((0, 100), (500, 200)), 100, "busy cannot exceed total");
}

#[test]
fn resources_come_from_the_counters() {
    let t = TestHost::new();
    {
        let mut cpu = t.power.cpu.lock().unwrap();
        cpu.push_back(vec![(0, 0), (0, 0)]);
        cpu.push_back(vec![(50, 100), (100, 100)]);
        let mut disk = t.power.disk.lock().unwrap();
        disk.push_back((1000, 2000));
        disk.push_back((3000, 5000));
        *t.power.memory.lock().unwrap() = Some(MemoryReading { used: 3000, cached: 2000, free: 1000 });
    }
    let r = go(&t, "power.resources", &[], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after["per_core"], json!([50, 100]));
    assert_eq!(r.after["cpu_percent"], json!(75));
    assert_eq!(r.after["memory"], json!({"used_bytes": 3000, "cached_bytes": 2000, "free_bytes": 1000}));
    assert_eq!(r.after["gpu_percent"], Value::Null);
    // The test host has no sampling window, so rates and anomalies are not measured.
    assert_eq!(r.after["disk"], json!({"read_bytes_per_sec": 0, "write_bytes_per_sec": 0}));
    assert_eq!(r.after["anomalies"], json!([]));
    assert_eq!(explanation(&go(&TestHost::new(), "power.resources", &[], false)), "metrics were not a summary");
}

fn row(pid: u32, name: &str, cpu_100ns: u64, rss: u64) -> ProcRow {
    ProcRow { pid, name: name.into(), cpu_100ns, rss_bytes: rss, ..ProcRow::default() }
}

#[test]
fn anomalies_are_busy_or_huge_processes_with_safe_names_sorted_by_cpu() {
    let before = [
        row(1, "calm.exe", 0, 10),
        row(2, "busy.exe", 0, 10),
        row(3, "sk-secret.exe", 0, 10),
        row(4, "big.exe", 0, 3 << 30),
    ];
    // Over 2 seconds: busy used 1.4 s (70 %), the secret-named one 1.6 s (80 %), calm 0.1 s.
    let after = [
        row(1, "calm.exe", 1_000_000, 10),
        row(2, "busy.exe", 14_000_000, 10),
        row(3, "sk-secret.exe", 16_000_000, 10),
        row(4, "big.exe", 0, 3 << 30),
        row(5, "new.exe", 99_000_000, 10),
    ];
    let found = anomalies(&before, &after, 2.0);
    let names: Vec<String> = found.iter().map(|(_, v)| v["name"].as_str().unwrap().to_string()).collect();
    assert_eq!(names, vec!["process", "busy.exe", "big.exe"]);
    assert_eq!(found[0].0, 80);
    assert_eq!(found[2].1["memory_bytes"], json!(3u64 << 30));
}

#[test]
fn process_names_in_anomalies_are_sanitised() {
    assert_eq!(safe_name("chrome.exe"), "chrome.exe");
    assert_eq!(safe_name("sk-live-abc"), "process");
    assert_eq!(safe_name("a b"), "process");
    assert_eq!(safe_name(&"x".repeat(33)), "process");
}

#[test]
fn profile_read_set_and_read_back_with_the_wire_names() {
    let t = TestHost::new();
    *t.power.scheme.lock().unwrap() = Some(Scheme::Balanced);
    let r = go(&t, "power.profile", &[("profile", "low_power")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!((r.before["profile"].clone(), r.after["profile"].clone()), (json!("balanced"), json!("low_power")));
    assert_eq!(r.undo_handle.as_deref(), Some("power.profile:balanced"));
    assert_eq!(*t.power.calls.lock().unwrap(), vec!["scheme:PowerSaver".to_string()]);
    *t.power.scheme.lock().unwrap() = Some(Scheme::HighPerformance);
    assert_eq!(go(&t, "power.profile", &[], false).after["profile"], json!("high_performance"));
    let same = go(&t, "power.profile", &[("profile", "high_performance")], false);
    assert!(same.ok && same.undo_handle.is_none());
}

#[test]
fn profile_failures_and_dry_runs() {
    let stuck = TestHost::new();
    *stuck.power.scheme.lock().unwrap() = Some(Scheme::Balanced);
    *stuck.power.sticky_scheme.lock().unwrap() = true;
    assert_eq!(code(&go(&stuck, "power.profile", &[("profile", "low_power")], false)), "E_PARTIAL");
    let refused = TestHost::new();
    *refused.power.scheme.lock().unwrap() = Some(Scheme::Balanced);
    *refused.power.refuse_scheme.lock().unwrap() = true;
    assert_eq!(code(&go(&refused, "power.profile", &[("profile", "low_power")], false)), "E_DENIED");
    let dry = TestHost::new();
    *dry.power.scheme.lock().unwrap() = Some(Scheme::Balanced);
    let r = go(&dry, "power.profile", &[("profile", "high_performance")], true);
    assert!(r.dry_run && r.ok);
    assert_eq!(r.after["profile"], json!("high_performance"));
    assert!(dry.power.calls.lock().unwrap().is_empty());
    assert_eq!(
        explanation(&go(&dry, "power.profile", &[("profile", "turbo")], false)),
        "arguments do not match the schema"
    );
    let custom = TestHost::new();
    assert!(explanation(&go(&custom, "power.profile", &[], false)).starts_with("the active power plan is not"));
    *custom.power.scheme_error.lock().unwrap() = true;
    assert_eq!(explanation(&go(&custom, "power.profile", &[], false)), "the active power plan could not be read");
}

#[test]
fn transitions_run_only_when_confirmed_and_force_reaches_the_shutdown_call() {
    let t = TestHost::new();
    let preview = go(&t, "power.transition", &[("action", "shutdown")], true);
    assert_eq!(preview.after, json!({"action": "shutdown", "force": false, "mechanism": "preview"}));
    assert!(t.power.calls.lock().unwrap().is_empty());
    let unconfirmed = go(&t, "power.transition", &[("action", "shutdown")], false);
    assert_eq!((code(&unconfirmed), explanation(&unconfirmed).as_str()), ("E_DENIED", "tier 3 requires confirmation"));
    assert!(t.power.calls.lock().unwrap().is_empty());
    let done = go(&t, "power.transition", &[("action", "restart"), ("confirmed", "true"), ("force", "true")], false);
    assert!(done.ok);
    assert_eq!(done.after, json!({"action": "restart", "force": true, "mechanism": "helper", "applied": true}));
    for (action, expected) in
        [("sleep", "suspend:false"), ("hibernate", "suspend:true"), ("shutdown", "shutdown:restart=false,force=false")]
    {
        assert!(go(&t, "power.transition", &[("action", action), ("confirmed", "true")], false).ok);
        assert_eq!(t.power.calls.lock().unwrap().last().map(String::as_str), Some(expected));
    }
    assert_eq!(t.power.calls.lock().unwrap()[0], "shutdown:restart=true,force=true");
}

#[test]
fn transition_refusals_are_typed() {
    let t = TestHost::new();
    t.power.cannot.lock().unwrap().push("hibernate".into());
    assert_eq!(
        explanation(&go(&t, "power.transition", &[("action", "hibernate"), ("confirmed", "true")], false)),
        "this system cannot hibernate"
    );
    assert_eq!(
        explanation(&go(&t, "power.transition", &[("action", "hibernate")], true)),
        "this system cannot hibernate"
    );
    *t.power.fail.lock().unwrap() = Some("denied".into());
    assert_eq!(code(&go(&t, "power.transition", &[("action", "sleep"), ("confirmed", "true")], false)), "E_DENIED");
    *t.power.fail.lock().unwrap() = Some("suspend".into());
    assert_eq!(
        code(&go(&t, "power.transition", &[("action", "sleep"), ("confirmed", "true")], false)),
        "E_UNSUPPORTED"
    );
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
    assert!(t.power.calls.lock().unwrap().is_empty());
}
