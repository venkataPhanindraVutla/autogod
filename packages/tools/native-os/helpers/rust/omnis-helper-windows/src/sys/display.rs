//! Display: the laptop panel's brightness through WMI (`WmiMonitorBrightness`,
//! `WmiMonitorBrightnessMethods`), external monitors through DDC/CI (`GetMonitorBrightness`,
//! `SetMonitorBrightness`), mode through `EnumDisplaySettingsExW` and `ChangeDisplaySettingsExW`,
//! arrangement through `QueryDisplayConfig` and `SetDisplayConfig`. Night light has no public API.
//!
//! A mode change is applied without `CDS_UPDATEREGISTRY`, so it is not saved: Windows returns to the
//! saved mode at the next sign-in if nothing reverts it first (the tool server's 15 s timer does).

use windows::core::{w, BOOL, BSTR, PCWSTR};
use windows::Win32::Devices::Display::{
    DestroyPhysicalMonitors, DisplayConfigGetDeviceInfo, GetDisplayConfigBufferSizes, GetMonitorBrightness,
    GetNumberOfPhysicalMonitorsFromHMONITOR, GetPhysicalMonitorsFromHMONITOR, QueryDisplayConfig, SetDisplayConfig,
    SetMonitorBrightness, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_MODE_INFO, DISPLAYCONFIG_PATH_INFO,
    DISPLAYCONFIG_SOURCE_DEVICE_NAME, DISPLAYCONFIG_TOPOLOGY_ID, PHYSICAL_MONITOR, QDC_DATABASE_CURRENT,
    QDC_ONLY_ACTIVE_PATHS, SDC_APPLY, SDC_TOPOLOGY_CLONE, SDC_TOPOLOGY_EXTEND, SDC_TOPOLOGY_EXTERNAL,
};
use windows::Win32::Foundation::{HWND, LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    ChangeDisplaySettingsExW, EnumDisplayMonitors, EnumDisplaySettingsExW, GetMonitorInfoW, CDS_TYPE, DEVMODEW,
    DISP_CHANGE_SUCCESSFUL, DM_DISPLAYFREQUENCY, DM_DISPLAYORIENTATION, DM_PELSHEIGHT, DM_PELSWIDTH,
    ENUM_CURRENT_SETTINGS, ENUM_DISPLAY_SETTINGS_FLAGS, ENUM_DISPLAY_SETTINGS_MODE, HDC, HMONITOR, MONITORINFOEXW,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoSetProxyBlanket, CLSCTX_INPROC_SERVER, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL,
    RPC_C_IMP_LEVEL_IMPERSONATE,
};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Variant::{VariantClear, VARIANT, VT_BSTR, VT_I2, VT_I4, VT_UI1, VT_UI2, VT_UI4};
use windows::Win32::System::Wmi::{
    IWbemClassObject, IWbemLocator, IWbemServices, WbemLocator, WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY,
    WBEM_GENERIC_FLAG_TYPE, WBEM_INFINITE,
};

use super::{com, from_wide, pcwstr, wide};
use crate::common::{Fail, Step};
use crate::display::{
    degrees_of_dmdo, dmdo_of_degrees, sorted_modes, DisplayBackend, Geometry, ModeInfo, Night, DDC, MODE_MISSING,
    NO_DISPLAY, NO_NIGHT,
};

const NO_PANEL: &str = "this machine has no controllable built-in panel (WMI reports no brightness control)";

#[derive(Default)]
pub struct WinDisplay;

// ---------------------------------------------------------------- topology

#[derive(Clone, Debug)]
struct Output {
    /// `\\.\DISPLAY1`.
    gdi: String,
    internal: bool,
}

/// `DISPLAYCONFIG_VIDEO_OUTPUT_TECHNOLOGY` values for a panel wired inside the machine.
fn internal_technology(value: i32) -> bool {
    matches!(value as u32, 0x8000_0000 | 11 | 13)
}

fn outputs() -> Vec<Output> {
    let (mut paths, mut modes) = (0u32, 0u32);
    // SAFETY: both counters are valid out pointers.
    if unsafe { GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut paths, &mut modes) }.0 != 0 {
        return Vec::new();
    }
    let mut path_info = vec![DISPLAYCONFIG_PATH_INFO::default(); paths as usize];
    let mut mode_info = vec![DISPLAYCONFIG_MODE_INFO::default(); modes as usize];
    // SAFETY: the buffers have the sizes the counters say.
    if unsafe {
        QueryDisplayConfig(
            QDC_ONLY_ACTIVE_PATHS,
            &mut paths,
            path_info.as_mut_ptr(),
            &mut modes,
            mode_info.as_mut_ptr(),
            None,
        )
    }
    .0 != 0
    {
        return Vec::new();
    }
    path_info[..paths as usize]
        .iter()
        .filter_map(|path| {
            let mut name = DISPLAYCONFIG_SOURCE_DEVICE_NAME::default();
            name.header.r#type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
            name.header.size = std::mem::size_of::<DISPLAYCONFIG_SOURCE_DEVICE_NAME>() as u32;
            name.header.adapterId = path.sourceInfo.adapterId;
            name.header.id = path.sourceInfo.id;
            // SAFETY: the header's size matches the struct that contains it.
            if unsafe { DisplayConfigGetDeviceInfo(&mut name.header) } != 0 {
                return None;
            }
            Some(Output {
                gdi: from_wide(&name.viewGdiDeviceName),
                internal: internal_technology(path.targetInfo.outputTechnology.0),
            })
        })
        .collect()
}

/// The arrangement the system is in now: `extend`, `mirror` or `secondary_only`.
fn topology() -> &'static str {
    let (mut paths, mut modes) = (0u32, 0u32);
    // SAFETY: counters are valid out pointers.
    if unsafe { GetDisplayConfigBufferSizes(QDC_DATABASE_CURRENT, &mut paths, &mut modes) }.0 != 0 {
        return "extend";
    }
    let mut path_info = vec![DISPLAYCONFIG_PATH_INFO::default(); paths as usize];
    let mut mode_info = vec![DISPLAYCONFIG_MODE_INFO::default(); modes as usize];
    let mut id = DISPLAYCONFIG_TOPOLOGY_ID::default();
    // SAFETY: the buffers have the sizes the counters say; `id` is a valid out pointer.
    let status = unsafe {
        QueryDisplayConfig(
            QDC_DATABASE_CURRENT,
            &mut paths,
            path_info.as_mut_ptr(),
            &mut modes,
            mode_info.as_mut_ptr(),
            Some(&mut id),
        )
    };
    if status.0 != 0 {
        return "extend";
    }
    crate::display::arrangement_of_topology(id.0 as u32)
}

fn select(target: &str, id: Option<&str>) -> Step<Output> {
    let all = outputs();
    if target == "builtin" {
        return all.into_iter().find(|o| o.internal).ok_or_else(|| Fail::unsupported(NO_DISPLAY));
    }
    let external: Vec<Output> = all.into_iter().filter(|o| !o.internal).collect();
    match id {
        Some(text) => {
            let index: usize = text.parse().map_err(|_| Fail::unsupported(NO_DISPLAY))?;
            external.get(index.wrapping_sub(1)).cloned().ok_or_else(|| Fail::unsupported(NO_DISPLAY))
        }
        None => external.into_iter().next().ok_or_else(|| Fail::unsupported(NO_DISPLAY)),
    }
}

// ---------------------------------------------------------------- built-in brightness (WMI)

fn wmi() -> Option<IWbemServices> {
    com();
    // SAFETY: standard WMI connection to ROOT\WMI; the proxy blanket lets the call impersonate the user.
    unsafe {
        let locator: IWbemLocator = CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER).ok()?;
        let services = locator
            .ConnectServer(&BSTR::from("ROOT\\WMI"), &BSTR::new(), &BSTR::new(), &BSTR::new(), 0, &BSTR::new(), None)
            .ok()?;
        CoSetProxyBlanket(
            &services,
            RPC_C_AUTHN_WINNT,
            RPC_C_AUTHZ_NONE,
            None,
            RPC_C_AUTHN_LEVEL_CALL,
            RPC_C_IMP_LEVEL_IMPERSONATE,
            None,
            EOAC_NONE,
        )
        .ok()?;
        Some(services)
    }
}

fn first_instance(services: &IWbemServices, class: &str) -> Option<IWbemClassObject> {
    let query = BSTR::from(format!("SELECT * FROM {class} WHERE Active = TRUE"));
    // SAFETY: COM calls on live objects; `Next` fills at most one slot.
    unsafe {
        let rows = services
            .ExecQuery(&BSTR::from("WQL"), &query, WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY, None)
            .ok()?;
        let mut slot: [Option<IWbemClassObject>; 1] = [None];
        let mut returned = 0u32;
        let _ = rows.Next(WBEM_INFINITE, &mut slot, &mut returned);
        if returned == 0 {
            return None;
        }
        slot[0].take()
    }
}

fn variant_u8(value: u8) -> VARIANT {
    let mut variant = VARIANT::default();
    // SAFETY: writes the type tag and the matching union member of a fresh VARIANT.
    unsafe {
        let inner = &mut *variant.Anonymous.Anonymous;
        inner.vt = VT_UI1;
        inner.Anonymous.bVal = value;
    }
    variant
}

fn variant_u32(value: u32) -> VARIANT {
    let mut variant = VARIANT::default();
    // SAFETY: as above; WMI reads a 32-bit integer for the timeout.
    unsafe {
        let inner = &mut *variant.Anonymous.Anonymous;
        inner.vt = VT_I4;
        inner.Anonymous.lVal = value as i32;
    }
    variant
}

/// The integer in a numeric VARIANT, whatever width WMI used for the CIM type.
fn variant_number(variant: &VARIANT) -> Option<i64> {
    // SAFETY: the type tag says which union member is valid.
    unsafe {
        let inner = &variant.Anonymous.Anonymous;
        match inner.vt {
            VT_UI1 => Some(i64::from(inner.Anonymous.bVal)),
            VT_I4 => Some(i64::from(inner.Anonymous.lVal)),
            VT_I2 => Some(i64::from(inner.Anonymous.iVal)),
            VT_UI2 => Some(i64::from(inner.Anonymous.uiVal)),
            VT_UI4 => Some(i64::from(inner.Anonymous.ulVal)),
            _ => None,
        }
    }
}

fn variant_bstr(variant: &VARIANT) -> Option<BSTR> {
    // SAFETY: the type tag says the BSTR member is valid.
    unsafe {
        let inner = &variant.Anonymous.Anonymous;
        (inner.vt == VT_BSTR).then(|| (*inner.Anonymous.bstrVal).clone())
    }
}

fn wmi_brightness() -> Option<i64> {
    let services = wmi()?;
    let instance = first_instance(&services, "WmiMonitorBrightness")?;
    let mut value = VARIANT::default();
    // SAFETY: `value` is a valid out pointer and is cleared after reading.
    unsafe {
        instance.Get(w!("CurrentBrightness"), 0, &mut value, None, None).ok()?;
        let read = variant_number(&value);
        let _ = VariantClear(&mut value);
        read
    }
}

fn wmi_set_brightness(percent: i64) -> bool {
    let Some(services) = wmi() else { return false };
    let Some(instance) = first_instance(&services, "WmiMonitorBrightnessMethods") else { return false };
    // SAFETY: COM calls on live objects; every VARIANT is cleared after use.
    unsafe {
        let mut path = VARIANT::default();
        if instance.Get(w!("__PATH"), 0, &mut path, None, None).is_err() {
            return false;
        }
        let path_text = variant_bstr(&path);
        let _ = VariantClear(&mut path);
        let Some(path_text) = path_text else { return false };
        let mut class: Option<IWbemClassObject> = None;
        if services
            .GetObject(&BSTR::from("WmiMonitorBrightnessMethods"), Default::default(), None, Some(&mut class), None)
            .is_err()
        {
            return false;
        }
        let Some(class) = class else { return false };
        let mut signature: Option<IWbemClassObject> = None;
        if class.GetMethod(w!("WmiSetBrightness"), 0, &mut signature, std::ptr::null_mut()).is_err() {
            return false;
        }
        let Some(signature) = signature else { return false };
        let Ok(params) = signature.SpawnInstance(0) else { return false };
        let timeout = variant_u32(0);
        let level = variant_u8(percent.clamp(0, 100) as u8);
        if params.Put(w!("Timeout"), 0, &timeout, 0).is_err() || params.Put(w!("Brightness"), 0, &level, 0).is_err() {
            return false;
        }
        services
            .ExecMethod(
                &path_text,
                &BSTR::from("WmiSetBrightness"),
                WBEM_GENERIC_FLAG_TYPE(0),
                None,
                &params,
                None,
                None,
            )
            .is_ok()
    }
}

// ---------------------------------------------------------------- external brightness (DDC/CI)

struct Physical(Vec<PHYSICAL_MONITOR>);

impl Drop for Physical {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            // SAFETY: the handles came from GetPhysicalMonitorsFromHMONITOR.
            unsafe {
                let _ = DestroyPhysicalMonitors(&self.0);
            }
        }
    }
}

unsafe extern "system" fn collect_monitor(monitor: HMONITOR, _: HDC, _: *mut RECT, lparam: LPARAM) -> BOOL {
    // SAFETY: `lparam` is the address of the Vec passed to EnumDisplayMonitors below.
    let found = unsafe { &mut *(lparam.0 as *mut Vec<(HMONITOR, String)>) };
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    // SAFETY: `cbSize` is set for the extended struct.
    if unsafe { GetMonitorInfoW(monitor, &mut info.monitorInfo) }.as_bool() {
        found.push((monitor, from_wide(&info.szDevice)));
    }
    BOOL(1)
}

fn monitor_of(gdi: &str) -> Option<HMONITOR> {
    let mut found: Vec<(HMONITOR, String)> = Vec::new();
    // SAFETY: the callback only touches the Vec behind `lparam`, which outlives the call.
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(collect_monitor), LPARAM(&mut found as *mut _ as isize));
    }
    found.into_iter().find(|(_, name)| name.eq_ignore_ascii_case(gdi)).map(|(monitor, _)| monitor)
}

fn physical(monitor: HMONITOR) -> Option<Physical> {
    let mut count = 0u32;
    // SAFETY: `count` is a valid out pointer.
    unsafe { GetNumberOfPhysicalMonitorsFromHMONITOR(monitor, &mut count) }.ok()?;
    if count == 0 {
        return None;
    }
    let mut handles = vec![PHYSICAL_MONITOR::default(); count as usize];
    // SAFETY: the array holds `count` entries.
    unsafe { GetPhysicalMonitorsFromHMONITOR(monitor, &mut handles) }.ok()?;
    Some(Physical(handles))
}

fn ddc_read(gdi: &str) -> Option<(i64, i64)> {
    let monitors = physical(monitor_of(gdi)?)?;
    let handle = monitors.0.first()?.hPhysicalMonitor;
    let (mut min, mut current, mut max) = (0u32, 0u32, 0u32);
    // SAFETY: all three are valid out pointers.
    if unsafe { GetMonitorBrightness(handle, &mut min, &mut current, &mut max) } == 0 || max <= min {
        return None;
    }
    // Percent of the range the monitor reports.
    Some((i64::from(current - min.min(current)), i64::from(max - min)))
}

fn ddc_write(gdi: &str, percent: i64) -> bool {
    let Some(monitors) = monitor_of(gdi).and_then(physical) else { return false };
    let Some(first) = monitors.0.first() else { return false };
    let handle = first.hPhysicalMonitor;
    let (mut min, mut current, mut max) = (0u32, 0u32, 0u32);
    // SAFETY: valid out pointers.
    if unsafe { GetMonitorBrightness(handle, &mut min, &mut current, &mut max) } == 0 || max <= min {
        return false;
    }
    let value = min + ((percent.clamp(0, 100) as f64 / 100.0) * f64::from(max - min)).round() as u32;
    // SAFETY: the handle is a physical monitor handle.
    unsafe { SetMonitorBrightness(handle, value) != 0 }
}

// ---------------------------------------------------------------- mode

fn devmode(gdi: &str, index: ENUM_DISPLAY_SETTINGS_MODE) -> Option<DEVMODEW> {
    let name = wide(gdi);
    let mut mode = DEVMODEW { dmSize: std::mem::size_of::<DEVMODEW>() as u16, ..Default::default() };
    // SAFETY: `dmSize` is set and `name` is zero-terminated.
    unsafe { EnumDisplaySettingsExW(pcwstr(&name), index, &mut mode, ENUM_DISPLAY_SETTINGS_FLAGS(0)) }
        .as_bool()
        .then_some(mode)
}

fn rotation_of(mode: &DEVMODEW) -> i64 {
    // SAFETY: the display variant of the union is the one EnumDisplaySettings fills for displays.
    degrees_of_dmdo(unsafe { mode.Anonymous1.Anonymous2.dmDisplayOrientation.0 })
}

fn read_geometry(gdi: &str) -> Option<Geometry> {
    let mode = devmode(gdi, ENUM_CURRENT_SETTINGS)?;
    Some(Geometry {
        width: i64::from(mode.dmPelsWidth),
        height: i64::from(mode.dmPelsHeight),
        hz: i64::from(mode.dmDisplayFrequency),
        rotation: rotation_of(&mode),
        arrangement: topology().to_string(),
    })
}

fn read_mode_info(target: &str, gdi: &str) -> Step<ModeInfo> {
    let geometry = read_geometry(gdi).ok_or_else(|| Fail::unsupported(NO_DISPLAY))?;
    let mut raw = Vec::new();
    let mut index = 0u32;
    while let Some(mode) = devmode(gdi, ENUM_DISPLAY_SETTINGS_MODE(index)) {
        raw.push((i64::from(mode.dmPelsWidth), i64::from(mode.dmPelsHeight), i64::from(mode.dmDisplayFrequency)));
        index += 1;
        if index > 2000 {
            break;
        }
    }
    Ok(ModeInfo { target: target.to_string(), available: sorted_modes(&raw, geometry.rotation), geometry })
}

impl DisplayBackend for WinDisplay {
    fn read_brightness(&mut self, target: &str, id: Option<&str>) -> Step<i64> {
        if target == "builtin" {
            return wmi_brightness().ok_or_else(|| Fail::unsupported(NO_PANEL));
        }
        let output = select(target, id).map_err(|_| Fail::unsupported(DDC))?;
        ddc_read(&output.gdi)
            .map(|(current, range)| (current * 100 / range.max(1)).clamp(0, 100))
            .ok_or_else(|| Fail::unsupported(DDC))
    }

    fn write_brightness(&mut self, target: &str, id: Option<&str>, percent: i64) -> Step<i64> {
        if target == "builtin" {
            self.read_brightness(target, id)?;
            if !wmi_set_brightness(percent) {
                return Err(Fail::denied("display brightness change was denied"));
            }
        } else {
            let output = select(target, id).map_err(|_| Fail::unsupported(DDC))?;
            if !ddc_write(&output.gdi, percent) {
                return Err(Fail::unsupported(DDC));
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
        let read = self
            .read_brightness(target, id)
            .map_err(|_| Fail::new(omnis_helper_proto::ErrorCode::Partial, "brightness could not be read back"))?;
        // Panels snap to the levels they support; a distant read-back means the write did nothing.
        if (read - percent).abs() > 10 {
            return Err(Fail::new(
                omnis_helper_proto::ErrorCode::Partial,
                "the display did not reach the requested brightness",
            ));
        }
        Ok(read)
    }

    fn read_night(&mut self) -> Step<Night> {
        Err(Fail::unsupported(NO_NIGHT))
    }

    fn write_night(&mut self, _plan: &Night) -> Step<Night> {
        Err(Fail::unsupported(NO_NIGHT))
    }

    fn read_mode(&mut self, target: &str, id: Option<&str>) -> Step<ModeInfo> {
        let output = select(target, id)?;
        read_mode_info(target, &output.gdi)
    }

    fn write_mode(&mut self, target: &str, id: Option<&str>, geometry: &Geometry) -> Step<ModeInfo> {
        let output = select(target, id)?;
        let before = read_mode_info(target, &output.gdi)?;
        if geometry.arrangement != before.geometry.arrangement {
            let topology = match geometry.arrangement.as_str() {
                "mirror" => SDC_TOPOLOGY_CLONE,
                "secondary_only" => SDC_TOPOLOGY_EXTERNAL,
                _ => SDC_TOPOLOGY_EXTEND,
            };
            // SAFETY: a topology-only change takes no path or mode arrays.
            if unsafe { SetDisplayConfig(None, None, SDC_APPLY | topology) } != 0 {
                return Err(Fail::denied("the display arrangement change was refused"));
            }
            std::thread::sleep(std::time::Duration::from_millis(800));
        }
        // Rotating a quarter turn swaps the pixel width and height of the same mode.
        let swap = (geometry.rotation % 180 == 90) != (before.geometry.rotation % 180 == 90);
        let (width, height) = if swap { (geometry.height, geometry.width) } else { (geometry.width, geometry.height) };
        let mut mode = devmode(&output.gdi, ENUM_CURRENT_SETTINGS).ok_or_else(|| Fail::unsupported(NO_DISPLAY))?;
        mode.dmPelsWidth = width as u32;
        mode.dmPelsHeight = height as u32;
        mode.dmDisplayFrequency = geometry.hz as u32;
        mode.dmFields |= DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY | DM_DISPLAYORIENTATION;
        mode.Anonymous1.Anonymous2.dmDisplayOrientation =
            windows::Win32::Graphics::Gdi::DEVMODE_DISPLAY_ORIENTATION(dmdo_of_degrees(geometry.rotation));
        let name = wide(&output.gdi);
        let device: PCWSTR = pcwstr(&name);
        // SAFETY: `mode` and `name` outlive both calls. CDS_TEST first so a refused mode changes nothing.
        let tested = unsafe { ChangeDisplaySettingsExW(device, Some(&mode), None, CDS_TYPE(2), None) };
        if tested != DISP_CHANGE_SUCCESSFUL {
            return Err(Fail::unsupported(MODE_MISSING));
        }
        // SAFETY: as above; flags 0 apply the mode for this session without saving it.
        let applied = unsafe { ChangeDisplaySettingsExW(device, Some(&mode), None, CDS_TYPE(0), None) };
        if applied != DISP_CHANGE_SUCCESSFUL {
            return Err(Fail::denied("the display mode change was refused"));
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
        let after = read_mode_info(target, &output.gdi).map_err(|_| {
            Fail::new(omnis_helper_proto::ErrorCode::Partial, "the display mode could not be read back")
        })?;
        if !crate::display::geometry_reached(&after.geometry, geometry) {
            return Err(Fail::new(
                omnis_helper_proto::ErrorCode::Partial,
                "the display did not reach the requested mode",
            ));
        }
        Ok(after)
    }
}

#[allow(dead_code)]
fn unused(_: HWND) {}
