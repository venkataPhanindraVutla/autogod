//! Every group's logic against fake backends: validation, clamping, read-back, error mapping and the
//! `before`/`after` shapes. Runs on any host; the live Windows code is compile-checked only.

use std::sync::{Arc, Mutex};

use omnis_helper_proto::{Call, ErrorCode, Params, ToolResult};
use omnis_helper_windows::audio::{self, AppStream, AudioBackend, Device};
use omnis_helper_windows::common::{Fail, Step};
use omnis_helper_windows::connectivity::{self, ConnBackend};
use omnis_helper_windows::display::{self, DisplayBackend, Geometry, ModeInfo, Night};
use omnis_helper_windows::host::{locked, Listener};
use omnis_helper_windows::testing::{assert_contract, code, explanation, TestHost};
use omnis_helper_windows::utilities::{Clip, UtilBackend, Utilities};
use serde_json::{json, Value};

fn params(pairs: &[(&str, &str)]) -> Params {
    Params::from_pairs(pairs)
}

fn check(result: ToolResult) -> ToolResult {
    assert_contract(&result);
    result
}

// ---------------------------------------------------------------- audio

#[derive(Default)]
struct FakeAudio {
    volume: i64,
    muted: bool,
    /// The endpoint rounds a write to a multiple of this step.
    step: i64,
    gain: i64,
    inputs: Vec<Device>,
    outputs: Vec<Device>,
    input_id: Option<String>,
    output_id: Option<String>,
    route_error: Option<Fail>,
    apps: Vec<AppStream>,
    refuse_write: bool,
}

impl AudioBackend for FakeAudio {
    fn read_output(&mut self) -> Option<(i64, bool)> {
        self.output_id.as_ref().map(|_| (self.volume, self.muted))
    }
    fn write_output(&mut self, volume: i64, muted: bool) -> bool {
        if self.refuse_write {
            return false;
        }
        let step = self.step.max(1);
        self.volume = (volume + step / 2) / step * step;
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
        if let Some(fail) = self.route_error.clone() {
            return Err(fail);
        }
        if role == "input" {
            self.input_id = Some(id.to_string());
        } else {
            self.output_id = Some(id.to_string());
        }
        Ok(())
    }
    fn read_gain(&mut self, device: Option<&str>) -> Option<(i64, String)> {
        Some((self.gain, device.map(str::to_string).or_else(|| self.input_id.clone())?))
    }
    fn write_gain(&mut self, _device: &str, gain: i64) -> bool {
        self.gain = gain;
        true
    }
    fn apps(&mut self) -> Result<Vec<AppStream>, String> {
        Ok(self.apps.clone())
    }
    fn set_app_volume(&mut self, id: &str, volume: i64) -> bool {
        self.apps.iter_mut().find(|a| a.id == id).map(|a| a.volume = volume).is_some()
    }
}

fn device(id: &str, name: &str) -> Device {
    Device { id: id.into(), name: name.into() }
}

fn audio_fake() -> FakeAudio {
    FakeAudio {
        volume: 40,
        step: 1,
        gain: 55,
        inputs: vec![device("mic1", "Microphone"), device("mic2", "Headset Mic")],
        outputs: vec![device("spk1", "Speakers"), device("spk2", "Headphones")],
        input_id: Some("mic1".into()),
        output_id: Some("spk1".into()),
        apps: vec![
            AppStream { id: "s1".into(), name: "chrome".into(), pid: Some(10), volume: 100, muted: false },
            AppStream { id: "s2".into(), name: "chrome".into(), pid: Some(10), volume: 80, muted: false },
            AppStream { id: "s3".into(), name: "spotify".into(), pid: Some(11), volume: 50, muted: true },
        ],
        ..FakeAudio::default()
    }
}

fn audio_run(be: &mut FakeAudio, method: &str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(audio::run(be, &Call { method, params: &p, dry_run: dry }, &|| {}))
}

#[test]
fn audio_output_write_clamps_validates_and_reads_back() {
    let mut be = audio_fake();
    let r = audio_run(&mut be, "audio.write_output", &[("volume", "65"), ("muted", "false")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before, json!({"volume": 40, "muted": false}));
    assert_eq!(r.after, json!({"volume": 65, "muted": false}));
    for bad in ["101", "-1", "abc", "1000", ""] {
        let r = audio_run(&mut be, "audio.write_output", &[("volume", bad), ("muted", "false")], false);
        assert_eq!(explanation(&r), "arguments do not match the schema", "{bad}");
    }
    assert_eq!(code(&audio_run(&mut be, "audio.write_output", &[("volume", "10")], false)), "E_UNSUPPORTED");
    let dry = audio_run(&mut be, "audio.write_output", &[("volume", "5"), ("muted", "true")], true);
    assert!(dry.dry_run && dry.after == json!({"volume": 5, "muted": true}));
    assert_eq!(be.volume, 65, "a dry run changes nothing");
}

#[test]
fn audio_endpoints_that_step_coarsely_pass_within_one_percent_and_fail_beyond() {
    let mut be = audio_fake();
    be.step = 2;
    let ok = audio_run(&mut be, "audio.write_output", &[("volume", "51"), ("muted", "false")], false);
    assert!(ok.ok, "52 is within one percent of 51: {ok:?}");
    be.step = 10;
    let partial = audio_run(&mut be, "audio.write_output", &[("volume", "44"), ("muted", "false")], false);
    assert_eq!(code(&partial), "E_PARTIAL");
    assert_eq!(partial.after, json!({"volume": 40, "muted": false}));
    be.refuse_write = true;
    assert_eq!(
        code(&audio_run(&mut be, "audio.write_output", &[("volume", "44"), ("muted", "false")], false)),
        "E_UNSUPPORTED"
    );
    be.output_id = None;
    assert_eq!(explanation(&audio_run(&mut be, "audio.read_output", &[], false)), "there is no default audio device");
}

#[test]
fn audio_route_switch_reports_a_missing_policy_interface_as_unsupported() {
    let mut be = audio_fake();
    let r = audio_run(&mut be, "audio.set_route", &[("role", "output"), ("device_id", "spk2")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before["output_id"], json!("spk1"));
    assert_eq!(r.after["output_id"], json!("spk2"));
    be.route_error =
        Some(Fail::unsupported("switching the default audio device is not available on this version of Windows"));
    let r = audio_run(&mut be, "audio.set_route", &[("role", "input"), ("device_id", "mic2")], false);
    assert_eq!(code(&r), "E_UNSUPPORTED");
    assert_eq!(r.before["input_id"], json!("mic1"), "the failure still reports the state it left alone");
    let unknown = audio_run(&mut be, "audio.set_route", &[("role", "input"), ("device_id", "ghost")], false);
    assert_eq!(explanation(&unknown), "that audio device is not connected");
    assert_eq!(
        explanation(&audio_run(&mut be, "audio.set_route", &[("role", "midi"), ("device_id", "x")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn audio_input_gain_reads_writes_and_checks_the_device() {
    let mut be = audio_fake();
    let r = audio_run(&mut be, "audio.write_input_gain", &[("gain", "80"), ("device_id", "mic2")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after, json!({"gain": 80, "device_id": "mic2"}));
    assert_eq!(audio_run(&mut be, "audio.read_input_gain", &[], false).after["gain"], json!(80));
    assert_eq!(
        code(&audio_run(&mut be, "audio.write_input_gain", &[("gain", "80"), ("device_id", "ghost")], false)),
        "E_UNSUPPORTED"
    );
    assert_eq!(code(&audio_run(&mut be, "audio.write_input_gain", &[("gain", "200")], false)), "E_UNSUPPORTED");
}

#[test]
fn audio_per_app_volume_lists_sessions_and_sets_every_match() {
    let mut be = audio_fake();
    let list = audio_run(&mut be, "audio.apps.list", &[], false);
    assert_eq!(list.after["apps"].as_array().unwrap().len(), 3);
    assert_eq!(list.after["apps"][2], json!({"id": "s3", "name": "spotify", "pid": 11, "volume": 50, "muted": true}));
    let r = audio_run(&mut be, "audio.apps.set_volume", &[("app", "Chrome"), ("volume", "30")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.before.as_array().unwrap().len(), 2);
    assert!(r.after.as_array().unwrap().iter().all(|a| a["volume"] == json!(30)));
    let by_id = audio_run(&mut be, "audio.apps.set_volume", &[("id", "s3"), ("volume", "0")], false);
    assert!(by_id.ok);
    let both = audio_run(&mut be, "audio.apps.set_volume", &[("id", "s3"), ("app", "spotify"), ("volume", "0")], false);
    assert_eq!(explanation(&both), "arguments do not match the schema");
    let none = audio_run(&mut be, "audio.apps.set_volume", &[("app", "vlc"), ("volume", "10")], false);
    assert_eq!(explanation(&none), "that application is not playing audio");
}

// ---------------------------------------------------------------- display

struct FakeDisplay {
    builtin: Option<i64>,
    external: Option<i64>,
    /// A write lands this far from the request, as a panel that snaps to its levels does.
    snap: i64,
    mode: ModeInfo,
    mode_error: Option<Fail>,
}

fn mode_info() -> ModeInfo {
    ModeInfo {
        target: "builtin".into(),
        geometry: Geometry { width: 1920, height: 1080, hz: 60, rotation: 0, arrangement: "extend".into() },
        available: vec![(1920, 1080, 60, 0), (1280, 720, 60, 0)],
    }
}

impl DisplayBackend for FakeDisplay {
    fn read_brightness(&mut self, target: &str, _id: Option<&str>) -> Step<i64> {
        let value = if target == "builtin" { self.builtin } else { self.external };
        value.ok_or_else(|| Fail::unsupported(if target == "external" { display::DDC } else { display::NO_DISPLAY }))
    }
    fn write_brightness(&mut self, target: &str, id: Option<&str>, percent: i64) -> Step<i64> {
        self.read_brightness(target, id)?;
        let landed = (percent + self.snap).clamp(0, 100);
        if target == "builtin" {
            self.builtin = Some(landed)
        } else {
            self.external = Some(landed)
        }
        Ok(landed)
    }
    fn read_night(&mut self) -> Step<Night> {
        Err(Fail::unsupported(display::NO_NIGHT))
    }
    fn write_night(&mut self, _plan: &Night) -> Step<Night> {
        Err(Fail::unsupported(display::NO_NIGHT))
    }
    fn read_mode(&mut self, _target: &str, _id: Option<&str>) -> Step<ModeInfo> {
        Ok(self.mode.clone())
    }
    fn write_mode(&mut self, _target: &str, _id: Option<&str>, geometry: &Geometry) -> Step<ModeInfo> {
        if let Some(fail) = self.mode_error.clone() {
            return Err(fail);
        }
        self.mode.geometry = geometry.clone();
        Ok(self.mode.clone())
    }
}

fn display_fake() -> FakeDisplay {
    FakeDisplay { builtin: Some(30), external: None, snap: 0, mode: mode_info(), mode_error: None }
}

fn display_run(be: &mut FakeDisplay, method: &str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(display::run(be, &Call { method, params: &p, dry_run: dry }))
}

#[test]
fn display_brightness_builtin_and_external_with_the_ddc_phrase() {
    let mut be = display_fake();
    let r = display_run(&mut be, "display.brightness.set", &[("target", "builtin"), ("percent", "70")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!((r.before["percent"].clone(), r.after["percent"].clone()), (json!(30), json!(70)));
    let ext = display_run(&mut be, "display.brightness.read", &[("target", "external")], false);
    assert_eq!((code(&ext), explanation(&ext).as_str()), ("E_UNSUPPORTED", display::DDC));
    for bad in ["101", "-5", "x"] {
        let r = display_run(&mut be, "display.brightness.set", &[("target", "builtin"), ("percent", bad)], false);
        assert_eq!(explanation(&r), "arguments do not match the schema");
    }
    let dry = display_run(&mut be, "display.brightness.set", &[("target", "builtin"), ("percent", "5")], true);
    assert!(dry.dry_run);
    assert_eq!(be.builtin, Some(70));
}

#[test]
fn display_night_light_is_unsupported_with_a_reason_on_read_and_set() {
    let mut be = display_fake();
    for (method, pairs) in
        [("display.night_shift.read", vec![]), ("display.night_shift.set", vec![("enabled", "true")])]
    {
        let r = display_run(&mut be, method, &pairs, false);
        assert_eq!((code(&r), explanation(&r).as_str()), ("E_UNSUPPORTED", display::NO_NIGHT), "{method}");
    }
}

#[test]
fn display_mode_set_checks_the_offered_modes_and_reports_the_read_back() {
    let mut be = display_fake();
    let set = |be: &mut FakeDisplay, w: &str, h: &str, hz: &str, rot: &str, arr: &str| {
        display_run(
            be,
            "display.mode.set",
            &[
                ("target", "builtin"),
                ("width", w),
                ("height", h),
                ("refresh_hz", hz),
                ("rotation", rot),
                ("arrangement", arr),
            ],
            false,
        )
    };
    let ok = set(&mut be, "1280", "720", "60", "0", "extend");
    assert!(ok.ok, "{ok:?}");
    assert_eq!(ok.before["width"], json!(1920));
    assert_eq!(ok.after["width"], json!(1280));
    let missing = set(&mut be, "800", "600", "75", "0", "extend");
    assert_eq!(explanation(&missing), display::MODE_MISSING);
    assert_eq!(explanation(&set(&mut be, "1280", "720", "60", "45", "extend")), "arguments do not match the schema");
    assert_eq!(explanation(&set(&mut be, "1280", "720", "60", "0", "tile")), "arguments do not match the schema");
    be.mode_error = Some(Fail::denied("the display mode change was refused"));
    assert_eq!(code(&set(&mut be, "1920", "1080", "60", "0", "extend")), "E_DENIED");
    let revert = display_run(
        &mut display_fake(),
        "display.mode.revert",
        &[
            ("target", "builtin"),
            ("width", "1920"),
            ("height", "1080"),
            ("refresh_hz", "60"),
            ("rotation", "0"),
            ("arrangement", "extend"),
        ],
        false,
    );
    assert!(revert.ok);
}

// ---------------------------------------------------------------- connectivity

#[derive(Default)]
struct FakeConn {
    wifi_on: bool,
    ssid: Option<String>,
    known: Vec<String>,
    seen_passwords: Arc<Mutex<Vec<String>>>,
    bt_on: bool,
    volumes: Vec<String>,
    blockers: Vec<(i64, String)>,
    ejected: Vec<String>,
}

impl ConnBackend for FakeConn {
    fn wifi_status(&mut self) -> Step<Value> {
        let link = self.wifi_on.then(|| self.ssid.clone()).flatten();
        Ok(
            json!({"power": if self.wifi_on { "on" } else { "off" }, "ssid": link, "ip": null, "gateway": null, "subnet": null}),
        )
    }
    fn wifi_scan(&mut self) -> Step<Value> {
        if !self.wifi_on {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        Ok(
            json!({"networks": self.known.iter().map(|s| json!({"ssid": s, "rssi": -60, "security": "wpa2"})).collect::<Vec<_>>()}),
        )
    }
    fn wifi_set_power(&mut self, on: bool) -> Step<()> {
        self.wifi_on = on;
        if !on {
            self.ssid = None;
        }
        Ok(())
    }
    fn wifi_connect(&mut self, ssid: &str, password: &str) -> Step<()> {
        self.seen_passwords.lock().unwrap().push(password.to_string());
        if !self.known.iter().any(|s| s == ssid) {
            return Err(Fail::unsupported("the network was not found"));
        }
        self.ssid = Some(ssid.to_string());
        Ok(())
    }
    fn wifi_disconnect(&mut self) -> Step<()> {
        self.ssid = None;
        Ok(())
    }
    fn bt_status(&mut self) -> Step<Value> {
        Ok(json!({"power": if self.bt_on { "on" } else { "off" }, "devices": []}))
    }
    fn bt_set_power(&mut self, on: bool) -> Step<()> {
        self.bt_on = on;
        Ok(())
    }
    fn bt_connect(&mut self, _address: &str, _connect: bool) -> Step<()> {
        Err(Fail::unsupported("Windows has no public API to connect or disconnect a paired Bluetooth device"))
    }
    fn bt_battery(&mut self, _address: &str) -> Step<Value> {
        Err(Fail::unsupported("no battery"))
    }
    fn volumes(&mut self) -> Step<Value> {
        Ok(json!({"volumes": self.volumes.iter().map(|l| json!({"label": l})).collect::<Vec<_>>()}))
    }
    fn blockers(&mut self, label: &str) -> Step<Value> {
        if !self.volumes.iter().any(|l| l == label) {
            return Err(Fail::unsupported("no such volume"));
        }
        Ok(
            json!({"blockers": self.blockers.iter().map(|(pid, name)| json!({"pid": pid, "name": name})).collect::<Vec<_>>()}),
        )
    }
    fn eject(&mut self, label: &str) -> Step<()> {
        self.volumes.retain(|l| l != label);
        self.ejected.push(label.to_string());
        Ok(())
    }
    fn mount(&mut self, _label: &str) -> Step<()> {
        Err(Fail::unsupported("Windows cannot remount an ejected volume; unplug and reinsert the drive"))
    }
}

fn conn_run(be: &mut FakeConn, method: &str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(connectivity::dispatch(be, &Call { method, params: &p, dry_run: dry }, &|| {}))
}

#[test]
fn wifi_connect_hands_the_password_to_the_backend_and_never_echoes_it() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let mut be =
        FakeConn { wifi_on: true, known: vec!["Home".into()], seen_passwords: seen.clone(), ..FakeConn::default() };
    let r = conn_run(&mut be, "net.wifi.connect", &[("ssid", "Home"), ("password", "hunter2-secret")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after["ssid"], json!("Home"));
    assert_eq!(seen.lock().unwrap().as_slice(), ["hunter2-secret"]);
    assert!(!r.to_value().to_string().contains("hunter2"), "the key is not in the reply");
    let dry = conn_run(&mut be, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "dry-run-secret")], true);
    assert!(dry.dry_run && !dry.to_value().to_string().contains("dry-run-secret"));
    assert_eq!(seen.lock().unwrap().len(), 1, "a dry run never reaches the backend's connect");
    let missing = conn_run(&mut be, "net.wifi.connect", &[("ssid", "Cafe"), ("password", "x")], false);
    assert_eq!(explanation(&missing), "the network was not found");
    for bad in [&[("ssid", "Home")][..], &[("ssid", ""), ("password", "x")], &[("ssid", "Home"), ("password", "")]] {
        assert_eq!(
            explanation(&conn_run(&mut be, "net.wifi.connect", bad, false)),
            "arguments do not match the schema"
        );
    }
}

#[test]
fn wifi_power_status_and_disconnect_use_the_read_back() {
    let mut be =
        FakeConn { wifi_on: true, ssid: Some("Home".into()), known: vec!["Home".into()], ..FakeConn::default() };
    let off = conn_run(&mut be, "net.wifi.set_power", &[("enabled", "false")], false);
    assert!(off.ok);
    assert_eq!(
        (off.before["power"].clone(), off.after["power"].clone(), off.after["ssid"].clone()),
        (json!("on"), json!("off"), Value::Null)
    );
    assert_eq!(code(&conn_run(&mut be, "net.wifi.scan", &[], false)), "E_DENIED");
}

#[test]
fn radios_read_and_set_cover_airplane_mode_and_bluetooth_connect_is_unsupported() {
    let mut be = FakeConn { wifi_on: true, bt_on: true, ..FakeConn::default() };
    let r = conn_run(&mut be, "net.radios.set", &[("wifi", "off"), ("bluetooth", "off")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after, json!({"wifi": "off", "bluetooth": "off"}));
    let bt = conn_run(&mut be, "net.bluetooth.connect", &[("address", "AA:BB:CC:00:11:22")], false);
    assert_eq!(code(&bt), "E_UNSUPPORTED");
    assert_eq!(
        explanation(&conn_run(&mut be, "net.bluetooth.connect", &[("address", "nope")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn storage_eject_refuses_while_files_are_open_and_mount_is_unsupported() {
    let mut be =
        FakeConn { volumes: vec!["USB Drive".into()], blockers: vec![(77, "Notepad".into())], ..FakeConn::default() };
    let blockers = conn_run(&mut be, "storage.blockers", &[("label", "USB Drive")], false);
    assert_eq!(blockers.after, json!({"blockers": [{"pid": 77, "name": "Notepad"}]}));
    let refused = conn_run(&mut be, "storage.eject", &[("label", "USB Drive")], false);
    assert_eq!((code(&refused), explanation(&refused).as_str()), ("E_DENIED", "the volume has open files"));
    assert!(be.ejected.is_empty());
    be.blockers.clear();
    let done = conn_run(&mut be, "storage.eject", &[("label", "USB Drive")], false);
    assert!(done.ok, "{done:?}");
    assert_eq!(done.after, json!({"volumes": []}));
    let mount = conn_run(&mut be, "storage.mount", &[("label", "USB Drive")], false);
    assert_eq!(code(&mount), "E_UNSUPPORTED");
    assert_eq!(
        explanation(&conn_run(&mut be, "storage.eject", &[("label", "../x")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn input_methods_are_not_advertised_on_windows() {
    assert!(!connectivity::METHODS.iter().any(|m| m.starts_with("input.")));
}

// ---------------------------------------------------------------- utilities

#[derive(Default)]
struct FakeUtil {
    clip: Clip,
    toasts: Arc<Mutex<Vec<(String, String)>>>,
    toast_error: bool,
    refuse_write: bool,
}

impl UtilBackend for FakeUtil {
    fn read_clip(&mut self) -> Step<Clip> {
        Ok(self.clip.clone())
    }
    fn write_clip(&mut self, text: &str) -> Step<()> {
        if self.refuse_write {
            return Err(Fail::denied("the clipboard refused the change"));
        }
        self.clip =
            Clip { types: vec!["text/plain".into()], concealed: false, source: String::new(), text: text.into() };
        Ok(())
    }
    fn notify(&mut self, title: &str, body: &str) -> Step<()> {
        if self.toast_error {
            return Err(Fail::unsupported("the notification could not be posted"));
        }
        self.toasts.lock().unwrap().push((title.into(), body.into()));
        Ok(())
    }
    fn focus_installed(&mut self) -> bool {
        false
    }
    fn focus_write(&mut self, _enabled: bool) -> Step<()> {
        Err(Fail::unsupported("no"))
    }
    fn focus_read(&mut self) -> Option<bool> {
        None
    }
}

fn util_run(t: &TestHost, util: &Utilities, method: &str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(util.handle(&t.host, &Call { method, params: &p, dry_run: dry }))
}

#[test]
fn clipboard_write_reads_back_and_a_concealed_copy_is_never_read_out() {
    let t = TestHost::new();
    let util = Utilities::default();
    *locked(&t.host.util) = Box::new(FakeUtil::default());
    let r = util_run(&t, &util, "utilities.clipboard.write", &[("text", "hello wörld")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.after["text"], json!("hello wörld"));
    assert_eq!(r.after["byte_length"], json!("hello wörld".len()));
    let read = util_run(&t, &util, "utilities.clipboard.read", &[], false);
    assert_eq!(read.after["types"], json!("text/plain"));
    *locked(&t.host.util) = Box::new(FakeUtil {
        clip: Clip {
            types: vec!["ExcludeClipboardContentFromMonitorProcessing".into()],
            concealed: true,
            source: "keepass".into(),
            text: "p4ssw0rd".into(),
        },
        ..FakeUtil::default()
    });
    let hidden = util_run(&t, &util, "utilities.clipboard.read", &[], false);
    assert_eq!((hidden.after["text"].clone(), hidden.after["byte_length"].clone()), (json!(""), json!(0)));
    assert!(!hidden.to_value().to_string().contains("p4ssw0rd"));
    let over = util_run(&t, &util, "utilities.clipboard.write", &[("text", "x")], false);
    assert!(over.ok);
    assert_eq!(over.before, json!({"concealed": true, "byte_length": 0}), "the old secret's length is not reported");
}

#[test]
fn clipboard_refusals_and_dry_runs() {
    let t = TestHost::new();
    let util = Utilities::default();
    *locked(&t.host.util) = Box::new(FakeUtil { refuse_write: true, ..FakeUtil::default() });
    assert_eq!(code(&util_run(&t, &util, "utilities.clipboard.write", &[("text", "x")], false)), "E_DENIED");
    let dry = util_run(&t, &util, "utilities.clipboard.write", &[("text", "abc")], true);
    assert!(dry.dry_run && dry.after == json!({"byte_length": 3}));
    assert_eq!(
        explanation(&util_run(&t, &util, "utilities.clipboard.write", &[], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn toasts_post_and_list_what_this_helper_posted_and_report_failure() {
    let t = TestHost::new();
    let util = Utilities::default();
    let toasts = Arc::new(Mutex::new(Vec::new()));
    *locked(&t.host.util) = Box::new(FakeUtil { toasts: toasts.clone(), ..FakeUtil::default() });
    let r = util_run(&t, &util, "utilities.notify.post", &[("title", "Done"), ("body", "Build finished")], false);
    assert_eq!(r.after, json!({"delivered": true}));
    assert_eq!(toasts.lock().unwrap().as_slice(), [("Done".to_string(), "Build finished".to_string())]);
    assert_eq!(
        util_run(&t, &util, "utilities.notify.list", &[], false).after,
        json!({"items": [{"id": "n-1", "title": "Done"}]})
    );
    let dry = util_run(&t, &util, "utilities.notify.post", &[("title", "Later"), ("body", "")], true);
    assert_eq!(dry.after, json!({"delivered": false, "planned": "post"}));
    assert_eq!(toasts.lock().unwrap().len(), 1);
    *locked(&t.host.util) = Box::new(FakeUtil { toast_error: true, ..FakeUtil::default() });
    assert_eq!(
        code(&util_run(&t, &util, "utilities.notify.post", &[("title", "x"), ("body", "")], false)),
        "E_UNSUPPORTED"
    );
}

#[test]
fn calendar_and_do_not_disturb_are_unsupported_with_a_reason() {
    let t = TestHost::new();
    let util = Utilities::default();
    *locked(&t.host.util) = Box::new(FakeUtil::default());
    for method in [
        "utilities.calendar.query",
        "utilities.calendar.create",
        "utilities.calendar.update",
        "utilities.calendar.remove",
    ] {
        let r = util_run(&t, &util, method, &[], false);
        assert_eq!(code(&r), "E_UNSUPPORTED");
        assert!(explanation(&r).starts_with("Windows has no system calendar store"));
    }
    let focus = util_run(&t, &util, "utilities.notify.focus", &[("enabled", "true"), ("shortcut", "Omnis")], false);
    assert!(explanation(&focus).contains("Focus Assist"));
}

// ---------------------------------------------------------------- process

fn proc_call(t: &TestHost, method: &str, pairs: &[(&str, &str)], dry: bool) -> ToolResult {
    let p = params(pairs);
    check(omnis_helper_windows::process::handle(&t.host, &Call { method, params: &p, dry_run: dry }))
}

fn proc_host() -> TestHost {
    let t = TestHost::new();
    // 4242 is the helper (see TestHost). Its parent chain: 100 (server) <- 50 (harness).
    t.procs.add(4, 0, "System", false);
    t.procs.add(50, 4, "harness.exe", true);
    t.procs.add(100, 50, "server.exe", true);
    t.procs.add(4242, 100, "omnis-native-helper.exe", true);
    t.procs.add(300, 50, "node.exe", true);
    t.procs.add(301, 300, "vite.exe", true);
    t.procs.add(302, 301, "esbuild.exe", true);
    t.procs.add(900, 4, "svchost.exe", false);
    t
}

#[test]
fn proc_list_filters_and_reports_the_windows_shape() {
    let t = proc_host();
    let all = proc_call(&t, "proc.list", &[], false);
    assert_eq!(all.after["processes"].as_array().unwrap().len(), 8);
    let node = proc_call(&t, "proc.list", &[("name", "NODE")], false);
    assert_eq!(node.after["processes"][0]["pid"], json!(300));
    assert_eq!(node.after["processes"][0]["uid"], Value::Null);
    assert_eq!(node.after["processes"][0]["state"], json!("R"));
    assert_eq!(node.after["processes"][0]["owned"], json!(true), "the ownership flag stands in for a uid");
    let svc = proc_call(&t, "proc.list", &[("name", "svchost")], false);
    assert_eq!(svc.after["processes"][0]["owned"], json!(false));
    let kids = proc_call(&t, "proc.list", &[("ppid", "300")], false);
    assert_eq!(kids.after["processes"].as_array().unwrap().len(), 1);
    assert_eq!(explanation(&proc_call(&t, "proc.list", &[("pid", "0")], false)), "arguments do not match the schema");
}

#[test]
fn proc_listeners_join_the_owner_name_and_filter_by_port() {
    let t = proc_host();
    *t.procs.listeners.lock().unwrap() = vec![
        Listener { address: "0.0.0.0".into(), port: 5173, pid: 301 },
        Listener { address: "::".into(), port: 80, pid: 0 },
        Listener { address: "127.0.0.1".into(), port: 3000, pid: 300 },
    ];
    let all = proc_call(&t, "proc.listeners", &[], false);
    let ports: Vec<Value> = all.after["listeners"].as_array().unwrap().iter().map(|l| l["port"].clone()).collect();
    assert_eq!(ports, vec![json!(80), json!(3000), json!(5173)]);
    assert_eq!(all.after["listeners"][0]["pid"], Value::Null);
    let one = proc_call(&t, "proc.listeners", &[("port", "5173")], false);
    assert_eq!(one.after["listeners"][0]["name"], json!("vite.exe"));
    assert_eq!(
        proc_call(&t, "proc.listeners", &[("pid", "300")], false).after["listeners"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        explanation(&proc_call(&t, "proc.listeners", &[("port", "70000")], false)),
        "arguments do not match the schema"
    );
}

#[test]
fn kill_tree_ends_children_first_and_reads_back() {
    let t = proc_host();
    let r = proc_call(&t, "proc.kill_tree", &[("pid", "300")], false);
    assert!(r.ok, "{r:?}");
    assert_eq!(*t.procs.terminated.lock().unwrap(), vec![302, 301, 300]);
    assert_eq!(r.after["remaining"], json!([]));
    let dry = proc_call(&proc_host(), "proc.kill_tree", &[("pid", "300")], true);
    assert!(dry.dry_run);
    assert_eq!(dry.before["pids"], json!([302, 301, 300]));
}

#[test]
fn kill_tree_refuses_system_the_helper_its_parents_foreign_trees_and_unsupported_signals() {
    let t = proc_host();
    assert_eq!(code(&proc_call(&t, "proc.kill_tree", &[("pid", "4")], false)), "E_DENIED");
    assert_eq!(code(&proc_call(&t, "proc.kill_tree", &[("pid", "100")], false)), "E_DENIED", "the helper's parent");
    assert_eq!(code(&proc_call(&t, "proc.kill_tree", &[("pid", "4242")], false)), "E_DENIED", "the helper itself");
    assert_eq!(
        explanation(&proc_call(&t, "proc.kill_tree", &[("pid", "900")], false)),
        "the process tree is not owned by this user"
    );
    assert_eq!(
        explanation(&proc_call(&t, "proc.kill_tree", &[("pid", "77777")], false)),
        "that process does not exist"
    );
    assert_eq!(code(&proc_call(&t, "proc.kill_tree", &[("pid", "300"), ("signal", "HUP")], false)), "E_UNSUPPORTED");
    assert_eq!(
        explanation(&proc_call(&t, "proc.kill_tree", &[("pid", "300"), ("signal", "STOP")], false)),
        "arguments do not match the schema"
    );
    assert!(t.procs.terminated.lock().unwrap().is_empty(), "every refusal happened before anything was ended");
}

#[test]
fn kill_tree_reports_partial_when_a_process_survives_and_denied_when_the_os_refuses() {
    let t = proc_host();
    t.procs.stubborn.lock().unwrap().push(301);
    let r = proc_call(&t, "proc.kill_tree", &[("pid", "300"), ("signal", "KILL")], false);
    assert_eq!(code(&r), "E_PARTIAL");
    assert_eq!(r.after["remaining"], json!([301]));
    let t = proc_host();
    t.procs.denied.lock().unwrap().push(302);
    assert_eq!(code(&proc_call(&t, "proc.kill_tree", &[("pid", "300")], false)), "E_DENIED");
}

// ---------------------------------------------------------------- the whole helper

#[test]
fn the_advertised_methods_are_exactly_what_is_registered() {
    let t = TestHost::new();
    let bridge = omnis_helper_windows::build_bridge(Arc::new(t.host));
    let methods = bridge.dispatcher().methods();
    let mut sorted = methods.clone();
    sorted.sort();
    assert_eq!(methods, sorted);
    for expected in [
        "helper.capabilities",
        "audio.apps.list",
        "audio.apps.set_volume",
        "display.mode.revert",
        "net.wifi.connect",
        "storage.eject",
        "power.transition",
        "apps.kill",
        "windows.focus",
        "utilities.clipboard.read",
        "keychain.set",
        "apps.open_url",
        "registry.set_user_key",
        "permissions.probe",
        "proc.kill_tree",
        "proc.listeners",
    ] {
        assert!(methods.iter().any(|m| m == expected), "{expected} is missing");
    }
    assert!(!methods.iter().any(|m| m.starts_with("input.") || m.starts_with("gui.") || m.starts_with("vision.")));
}

#[test]
fn no_module_outside_pty_spawns_a_process_so_no_secret_can_reach_argv() {
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut checked = 0;
    let mut stack = vec![src];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            if path.extension().is_none_or(|e| e != "rs") || path.file_name().is_some_and(|n| n == "pty.rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            // The only strings allowed to name process spawning are in comments that explain the rule.
            for (number, line) in text.lines().enumerate() {
                let code_part = line.split("//").next().unwrap_or("");
                assert!(
                    !code_part.contains("Command::new")
                        && !code_part.contains("process::Command")
                        && !code_part.contains("CreateProcess"),
                    "{}:{} spawns a process",
                    path.display(),
                    number + 1
                );
            }
            checked += 1;
        }
    }
    assert!(checked > 15, "the scan visited {checked} files");
}

#[test]
fn error_codes_in_replies_are_only_the_closed_set() {
    for result in [
        ToolResult::unsupported(false, "x"),
        ToolResult::denied(false, "x"),
        ToolResult::fail(false, ErrorCode::Timeout, "x"),
        ToolResult::fail(false, ErrorCode::Partial, "x"),
    ] {
        assert_contract(&result);
    }
}
