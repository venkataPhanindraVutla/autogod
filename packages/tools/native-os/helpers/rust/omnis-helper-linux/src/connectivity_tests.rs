use super::*;
use crate::testing::{call, code, explanation, TestHost};
use omnis_helper_proto::{CommandOutput, MapEnv};

fn go(t: &TestHost, method: &str, params: &[(&str, &str)], dry: bool) -> ToolResult {
    let conn = Connectivity;
    call(&|c: &Call| conn.handle(&t.host, c), method, params, dry)
}

const DEVICES: &str = "lo:loopback\nwlan0:wifi\n";
const SHOW: &str = "IP4.ADDRESS[1]:192.168.1.20/24\nIP4.GATEWAY:192.168.1.1\n";

fn wifi_up(t: &TestHost, active: &[&str]) {
    t.runner.on_ok("nmcli radio wifi", "enabled\n");
    t.runner.on_ok("nmcli -t -f DEVICE,TYPE device", DEVICES);
    for list in active {
        t.runner.on_ok("nmcli -t -f ACTIVE,SSID device wifi list ifname wlan0 --rescan no", list);
    }
    t.runner.on_ok("nmcli -t -f IP4.ADDRESS,IP4.GATEWAY device show wlan0", SHOW);
}

#[test]
fn terse_split_prefix_mask_and_security_mapping() {
    assert_eq!(split_terse(r"a:b\:c:d\\e"), vec!["a", "b:c", r"d\e"]);
    assert_eq!(prefix_to_mask(24).as_deref(), Some("255.255.255.0"));
    assert_eq!(prefix_to_mask(20).as_deref(), Some("255.255.240.0"));
    assert_eq!(prefix_to_mask(33), None);
    for (text, want) in [
        ("", "open"),
        ("--", "open"),
        ("WPA2", "wpa2"),
        ("WPA1 WPA2", "wpa2"),
        ("WPA2 WPA3", "wpa3"),
        ("WPA1", "wpa"),
        ("WEP", "wep"),
        ("802.1X", "unknown"),
    ] {
        assert_eq!(security_of(text), want, "{text}");
    }
    assert!(is_mac("AA:bb:00:11:22:33") && !is_mac("AA:bb:00:11:22") && !is_mac("GG:bb:00:11:22:33"));
    assert!(is_label("USB STICK") && !is_label("..") && !is_label("a/b") && !is_label("trail.") && !is_label(" x"));
}

#[test]
fn wifi_status_reads_ssid_ip_gateway_and_subnet() {
    let t = TestHost::new();
    wifi_up(&t, &["no:Other\nyes:Home\\:Net\n"]);
    let r = go(&t, "net.wifi.status", &[], false);
    assert_eq!(
        r.after,
        json!({"power": "on", "ssid": "Home:Net", "ip": "192.168.1.20", "gateway": "192.168.1.1", "subnet": "255.255.255.0"})
    );
    let off = TestHost::new();
    off.runner.on_ok("nmcli radio wifi", "disabled\n");
    assert_eq!(go(&off, "net.wifi.status", &[], false).after["power"], json!("off"));
    assert_eq!(
        explanation(&go(&TestHost::new(), "net.wifi.status", &[], false)),
        "NetworkManager (nmcli) is not installed"
    );
}

#[test]
fn wifi_scan_dedupes_by_strongest_signal_and_maps_dbm() {
    let t = TestHost::new();
    t.runner.on_ok("nmcli radio wifi", "enabled\n");
    t.runner.on_ok(
        "nmcli -t -f SSID,SIGNAL,SECURITY device wifi list",
        "Cafe:60:WPA2\nCafe:80:WPA2\n:50:WPA2\nOpen Net:30:\nOld:20:WEP\n",
    );
    let r = go(&t, "net.wifi.scan", &[], false);
    let nets = r.after["networks"].as_array().unwrap();
    assert_eq!(nets[0], json!({"ssid": "Cafe", "rssi": -60, "security": "wpa2"}));
    assert_eq!(nets.len(), 3);
    assert_eq!(nets[1]["security"], json!("open"));
    let off = TestHost::new();
    off.runner.on_ok("nmcli radio wifi", "disabled\n");
    assert_eq!(code(&go(&off, "net.wifi.scan", &[], false)), "E_DENIED");
}

#[test]
fn wifi_join_never_puts_the_password_in_argv_and_reads_back_the_ssid() {
    let t = TestHost::new();
    wifi_up(&t, &["yes:Home\n", "yes:Cafe\n"]);
    t.runner.on_ok("nmcli --ask device wifi connect Cafe", "Device 'wlan0' successfully activated\n");
    let r = go(&t, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "hunter2-correct-horse")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!((r.before["ssid"].clone(), r.after["ssid"].clone()), (json!("Home"), json!("Cafe")));
    assert!(!t.runner.argv_contains("hunter2"), "{:?}", t.runner.argv_calls());
    assert_eq!(t.runner.stdin_of("nmcli"), vec![b"hunter2-correct-horse\n".to_vec()]);
    assert!(!r.to_value().to_string().contains("hunter2"));
}

#[test]
fn wifi_join_failures_use_fixed_phrases_and_never_echo_nmcli_text() {
    for (stderr, want_code, want_text) in [
        ("Error: No network with SSID 'Cafe hunter2' found.", "E_UNSUPPORTED", "the network was not found"),
        (
            "Error: Connection activation failed: Secrets were required, but not provided. hunter2",
            "E_DENIED",
            "the network refused the credential",
        ),
        ("Error: something else hunter2", "E_UNSUPPORTED", "the network could not be joined"),
    ] {
        let t = TestHost::new();
        wifi_up(&t, &["yes:Home\n"]);
        t.runner.on("nmcli --ask device wifi connect Cafe", Ok(CommandOutput::failed(4, stderr)));
        let r = go(&t, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "hunter2")], false);
        assert_eq!((code(&r), explanation(&r).as_str()), (want_code, want_text));
        assert!(!r.to_value().to_string().contains("hunter2"));
        assert_eq!(r.before["ssid"], json!("Home"));
    }
    let t = TestHost::new();
    wifi_up(&t, &["yes:Home\n"]);
    assert_eq!(
        explanation(&go(&t, "net.wifi.connect", &[("ssid", "-evil"), ("password", "x")], false)),
        "that network name cannot be passed to NetworkManager safely"
    );
    assert_eq!(
        explanation(&go(&t, "net.wifi.connect", &[("ssid", "Cafe")], false)),
        "arguments do not match the schema"
    );
    assert!(go(&t, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "x")], true).dry_run);
    assert!(!t.runner.argv_calls().iter().any(|c| c.contains("--ask")));
}

#[test]
fn wifi_power_and_disconnect_read_back_and_flag_a_change_that_did_not_stick() {
    let t = TestHost::new();
    t.runner.on_ok("nmcli radio wifi", "enabled\n");
    t.runner.on_ok("nmcli radio wifi", "disabled\n");
    t.runner.on_ok("nmcli radio wifi off", "");
    t.runner.on_ok("nmcli -t -f DEVICE,TYPE device", DEVICES);
    t.runner.on_ok("nmcli -t -f ACTIVE,SSID device wifi list ifname wlan0 --rescan no", "yes:Home\n");
    t.runner.on_ok("nmcli -t -f IP4.ADDRESS,IP4.GATEWAY device show wlan0", SHOW);
    let r = go(&t, "net.wifi.set_power", &[("enabled", "false")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after["power"], json!("off"));
    let stuck = TestHost::new();
    stuck.runner.on_ok("nmcli radio wifi", "enabled\n");
    stuck.runner.on_ok("nmcli radio wifi off", "");
    stuck.runner.on_ok("nmcli -t -f DEVICE,TYPE device", DEVICES);
    stuck.runner.on_ok("nmcli -t -f ACTIVE,SSID device wifi list ifname wlan0 --rescan no", "yes:Home\n");
    stuck.runner.on_ok("nmcli -t -f IP4.ADDRESS,IP4.GATEWAY device show wlan0", SHOW);
    assert_eq!(code(&go(&stuck, "net.wifi.set_power", &[("enabled", "false")], false)), "E_PARTIAL");
    let d = TestHost::new();
    wifi_up(&d, &["yes:Home\n", ""]);
    d.runner.on_ok("nmcli device disconnect wlan0", "");
    let r = go(&d, "net.wifi.disconnect", &[], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after["ssid"], Value::Null);
}

const BT_SHOW: &str = "Controller AA:BB:CC:00:11:22 (public)\n\tName: laptop\n\tPowered: yes\n";

fn bt_up(t: &TestHost, connected_seq: &[&str]) {
    t.runner.on_ok("bluetoothctl show", BT_SHOW);
    t.runner.on_ok("bluetoothctl devices Paired", "Device 11:22:33:44:55:66 Headset\n");
    for c in connected_seq {
        t.runner.on_ok(
            "bluetoothctl info 11:22:33:44:55:66",
            &format!("Device 11:22:33:44:55:66 (public)\n\tName: Headset\n\tPaired: yes\n\tConnected: {c}\n\tBattery Percentage: 0x5a (90)\n"),
        );
    }
}

#[test]
fn bluetooth_status_lists_paired_devices_with_battery_and_connect_reads_back() {
    let t = TestHost::new();
    // dispatch reads status twice around the connect, and bt_connect reads it once to check pairing.
    bt_up(&t, &["no", "no", "yes"]);
    t.runner.on_ok("bluetoothctl connect 11:22:33:44:55:66", "Connection successful\n");
    let r = go(&t, "net.bluetooth.connect", &[("address", "11:22:33:44:55:66")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before["devices"][0]["connected"], json!(false));
    assert_eq!(
        r.after["devices"][0],
        json!({"name": "Headset", "address": "11:22:33:44:55:66", "paired": true, "connected": true, "battery_percent": 90})
    );
    let battery = go(&t, "net.bluetooth.battery", &[("address", "11:22:33:44:55:66")], false);
    assert_eq!(battery.after, json!({"battery_percent": 90}));
    assert_eq!(
        explanation(&go(&t, "net.bluetooth.battery", &[("address", "99:22:33:44:55:66")], false)),
        "no paired device matches"
    );
    assert_eq!(
        explanation(&go(&t, "net.bluetooth.connect", &[("address", "nope")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn bluetooth_off_has_no_devices_and_connect_is_denied_and_no_adapter_is_unsupported() {
    let t = TestHost::new();
    t.runner.on_ok("bluetoothctl show", "Controller AA (public)\n\tPowered: no\n");
    let status = go(&t, "net.bluetooth.status", &[], false);
    assert_eq!(status.after, json!({"power": "off", "devices": []}));
    assert_eq!(code(&go(&t, "net.bluetooth.connect", &[("address", "11:22:33:44:55:66")], false)), "E_DENIED");
    let none = TestHost::new();
    none.runner.on("bluetoothctl show", Ok(CommandOutput::failed(1, "No default controller available")));
    assert_eq!(explanation(&go(&none, "net.bluetooth.status", &[], false)), "this machine has no Bluetooth adapter");
}

#[test]
fn radios_use_rfkill_and_fall_back_to_the_tools() {
    let on = r#"{"rfkilldevices":[{"id":0,"type":"wlan","device":"phy0","soft":"unblocked","hard":"unblocked"},{"id":1,"type":"bluetooth","device":"hci0","soft":"unblocked","hard":"unblocked"}]}"#;
    let off = r#"{"rfkilldevices":[{"id":0,"type":"wlan","device":"phy0","soft":"blocked","hard":"unblocked"},{"id":1,"type":"bluetooth","device":"hci0","soft":"blocked","hard":"unblocked"}]}"#;
    let t = TestHost::new();
    // before read, the radios_set capability probe, the read-back
    t.runner.on_ok("rfkill -J", on);
    t.runner.on_ok("rfkill -J", on);
    t.runner.on_ok("rfkill -J", off);
    t.runner.on_ok("rfkill block wlan", "");
    t.runner.on_ok("rfkill block bluetooth", "");
    let r = go(&t, "net.radios.set", &[("wifi", "off"), ("bluetooth", "off")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before, json!({"wifi": "on", "bluetooth": "on"}));
    assert_eq!(r.after, json!({"wifi": "off", "bluetooth": "off"}));
    let partial = TestHost::new();
    partial.runner.on_ok("rfkill -J", on);
    partial.runner.on_ok("rfkill block wlan", "");
    assert_eq!(code(&go(&partial, "net.radios.set", &[("wifi", "off"), ("bluetooth", "off")], false)), "E_PARTIAL");
    let fallback = TestHost::new();
    fallback.runner.on_ok("nmcli radio wifi", "enabled\n");
    fallback.runner.on_ok("nmcli -t -f DEVICE,TYPE device", DEVICES);
    fallback.runner.on_ok("nmcli -t -f ACTIVE,SSID device wifi list ifname wlan0 --rescan no", "no:x\n");
    fallback.runner.on_ok("bluetoothctl show", "Powered: no\n");
    assert_eq!(go(&fallback, "net.radios.read", &[], false).after, json!({"wifi": "on", "bluetooth": "off"}));
}

fn gs(t: &TestHost, schema: &str, key: &str, value: &str) {
    t.runner.on_ok(&format!("gsettings get {schema} {key}"), value);
}

#[test]
fn input_reads_gnome_settings_and_writes_them_back() {
    const MOUSE: &str = "org.gnome.desktop.peripherals.mouse";
    const PAD: &str = "org.gnome.desktop.peripherals.touchpad";
    let t = TestHost::new();
    gs(&t, PAD, "natural-scroll", "true");
    gs(&t, PAD, "natural-scroll", "false");
    gs(&t, MOUSE, "speed", "0.0");
    gs(&t, PAD, "speed", "0.0");
    gs(&t, MOUSE, "double-click", "uint32 400");
    t.runner.on_prefix("gsettings set", Ok(CommandOutput::ok("")));
    let r = go(&t, "input.write", &[("scroll", "standard")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before["scroll"], json!("natural"));
    assert_eq!(r.after["scroll"], json!("standard"));
    assert_eq!(r.before["pointer_acceleration"], json!(1.5));
    assert_eq!(r.after["double_click_threshold_ms"], json!(400));
    assert!(t
        .runner
        .argv_calls()
        .contains(&"gsettings set org.gnome.desktop.peripherals.touchpad natural-scroll false".to_string()));
    assert_eq!(
        explanation(&go(&t, "input.write", &[("keyboard_backlight", "3")], false)),
        "keyboard backlight is not scriptable on this system"
    );
    assert_eq!(
        explanation(&go(&t, "input.write", &[("scroll", "sideways")], false)),
        "arguments do not match the schema"
    );
    assert_eq!(
        explanation(&go(&TestHost::new(), "input.read", &[], false)),
        "pointer settings need GNOME settings (gsettings) and are not available on this desktop"
    );
}

const LSBLK_MOUNTED: &str = r#"{"blockdevices":[{"name":"/dev/sda","label":null,"mountpoint":null,"rm":true,"hotplug":true,"type":"disk","children":[{"name":"/dev/sda1","label":"USB STICK","mountpoint":"MOUNT","rm":true,"hotplug":true,"type":"part"}]},{"name":"/dev/nvme0n1","label":null,"mountpoint":null,"rm":false,"hotplug":false,"type":"disk","children":[{"name":"/dev/nvme0n1p1","label":"EFI","mountpoint":"/boot/efi","rm":false,"hotplug":false,"type":"part"}]}]}"#;
const LSBLK: &str = "lsblk -J -p -o NAME,LABEL,MOUNTPOINT,RM,HOTPLUG,TYPE";

#[test]
fn storage_lists_only_mounted_removable_volumes_and_older_lsblk_string_flags_work() {
    let t = TestHost::new();
    t.runner.on_ok(
        LSBLK,
        &LSBLK_MOUNTED.replace("MOUNT", "/media/u/USB STICK").replace("true", "\"1\"").replace("false", "\"0\""),
    );
    assert_eq!(go(&t, "storage.volumes", &[], false).after, json!({"volumes": [{"label": "USB STICK"}]}));
}

#[test]
fn eject_is_refused_while_a_process_holds_the_volume_and_names_the_holder() {
    let dir = tempfile::tempdir().unwrap();
    let mount = dir.path().join("mnt");
    std::fs::create_dir_all(mount.join("work")).unwrap();
    let proc = dir.path().join("proc");
    std::fs::create_dir_all(proc.join("4242/fd")).unwrap();
    std::fs::write(proc.join("4242/comm"), "vim\n").unwrap();
    std::os::unix::fs::symlink(mount.join("work"), proc.join("4242/cwd")).unwrap();
    std::fs::create_dir_all(proc.join("77")).unwrap();
    std::fs::write(proc.join("77/comm"), "other\n").unwrap();
    let mut t = TestHost::new();
    t.host.proc_root = proc;
    t.runner.on_ok(LSBLK, &LSBLK_MOUNTED.replace("MOUNT", mount.to_str().unwrap()));
    let blockers = go(&t, "storage.blockers", &[("label", "USB STICK")], false);
    assert_eq!(blockers.after, json!({"blockers": [{"pid": 4242, "name": "vim"}]}));
    let eject = go(&t, "storage.eject", &[("label", "USB STICK")], false);
    assert_eq!((code(&eject), explanation(&eject).as_str()), ("E_DENIED", "the volume has open files"));
    assert!(!t.runner.argv_calls().iter().any(|c| c.starts_with("udisksctl")));
}

#[test]
fn eject_unmounts_and_mount_brings_it_back_with_read_back() {
    let dir = tempfile::tempdir().unwrap();
    let mut t = TestHost::new();
    t.host.proc_root = dir.path().join("proc");
    let mounted = LSBLK_MOUNTED.replace("MOUNT", "/media/u/USB STICK");
    let unmounted = LSBLK_MOUNTED.replace("\"MOUNT\"", "null");
    // volumes, the blocker check's disk lookup, eject's disk lookup, the read-back
    t.runner.on_ok(LSBLK, &mounted);
    t.runner.on_ok(LSBLK, &mounted);
    t.runner.on_ok(LSBLK, &mounted);
    t.runner.on_ok(LSBLK, &unmounted);
    t.runner.on_ok("udisksctl unmount -b /dev/sda1 --no-user-interaction", "Unmounted /dev/sda1.\n");
    let r = go(&t, "storage.eject", &[("label", "USB STICK")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after, json!({"volumes": []}));
    let m = TestHost::new();
    m.runner.on_ok(LSBLK, &unmounted);
    m.runner.on_ok(LSBLK, &unmounted);
    m.runner.on_ok(LSBLK, &mounted);
    m.runner.on_ok("udisksctl mount -b /dev/sda1 --no-user-interaction", "Mounted /dev/sda1 at /media/u/USB STICK\n");
    let r = go(&m, "storage.mount", &[("label", "USB STICK")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after, json!({"volumes": [{"label": "USB STICK"}]}));
    let denied = TestHost::new();
    denied.runner.on_ok(LSBLK, &unmounted);
    denied.runner.on(
        "udisksctl mount -b /dev/sda1 --no-user-interaction",
        Ok(CommandOutput::failed(1, "Error: Not authorized to perform operation")),
    );
    assert_eq!(code(&go(&denied, "storage.mount", &[("label", "USB STICK")], false)), "E_DENIED");
    assert_eq!(
        explanation(&go(&denied, "storage.mount", &[("label", "../x")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn the_fixture_is_read_and_written_and_hides_the_psk() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("conn.json");
    std::fs::write(
        &file,
        r#"{"wifi":{"power":"on","networks":[{"ssid":"Cafe","rssi":-50,"security":"wpa2","psk":"sekret"}]},"bluetooth":{"power":"on","devices":[{"name":"H","address":"11:22:33:44:55:66","paired":true,"connected":false,"battery_percent":50}]},"volumes":[{"label":"USB","mounted":true,"blockers":[{"pid":9,"name":"x"}]}],"input":{"scroll":"natural"}}"#,
    )
    .unwrap();
    let t = TestHost::with_env(MapEnv::default().with("OMNIS_CONNECTIVITY_FIXTURE", file.to_str().unwrap()));
    let scan = go(&t, "net.wifi.scan", &[], false);
    assert!(!scan.to_value().to_string().contains("sekret"));
    assert_eq!(code(&go(&t, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "wrong")], false)), "E_DENIED");
    let ok = go(&t, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "sekret")], false);
    assert!(ok.ok);
    assert_eq!(ok.after["ip"], json!("192.168.1.20"));
    assert!(std::fs::read_to_string(&file).unwrap().contains("\"ssid\":\"Cafe\""), "writes go back to the file");
    assert_eq!(
        go(&t, "net.bluetooth.connect", &[("address", "11:22:33:44:55:66")], false).after["devices"][0]["connected"],
        json!(true)
    );
    assert_eq!(code(&go(&t, "storage.eject", &[("label", "USB")], false)), "E_DENIED");
    assert_eq!(go(&t, "input.write", &[("scroll", "standard")], false).after["scroll"], json!("standard"));
    assert!(t.runner.calls().is_empty());
}
