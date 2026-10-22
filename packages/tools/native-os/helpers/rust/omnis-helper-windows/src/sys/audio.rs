#![allow(non_snake_case)] // the undocumented COM interface keeps its Windows method names

//! Core Audio. Volume, mute and input gain: `IAudioEndpointVolume` on the default (or named)
//! endpoint. Devices: `IMMDeviceEnumerator`. Default route: `IPolicyConfig`, which is undocumented,
//! so its absence is reported as `E_UNSUPPORTED` rather than guessed around. Per-app volume: WASAPI
//! sessions on the default render endpoint (`IAudioSessionManager2`, `ISimpleAudioVolume`).

use std::ffi::c_void;

use windows::core::{Interface, BOOL, GUID, HRESULT, PCWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
use windows::Win32::Media::Audio::{
    eCapture, eCommunications, eConsole, eMultimedia, eRender, EDataFlow, ERole, IAudioSessionControl2,
    IAudioSessionManager2, IMMDevice, IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL, STGM_READ};

use super::{com, from_pwstr, pcwstr, wide};
use crate::audio::{percent_to_scalar as scalar, scalar_to_percent as percent, AppStream, AudioBackend, Device};
use crate::common::{Fail, Step};

pub struct WinAudio;

/// `IPolicyConfig` (Windows 10 and later). Undocumented: the vtable layout is the one every
/// third-party default-device switcher uses. Only `SetDefaultEndpoint` is called; the other slots
/// exist to keep the layout right.
#[windows::core::interface("f8679f50-850a-41cf-9c72-430f290290c8")]
unsafe trait IPolicyConfig: windows::core::IUnknown {
    unsafe fn GetMixFormat(&self, device: PCWSTR, format: *mut *mut c_void) -> HRESULT;
    unsafe fn GetDeviceFormat(&self, device: PCWSTR, default: BOOL, format: *mut *mut c_void) -> HRESULT;
    unsafe fn ResetDeviceFormat(&self, device: PCWSTR) -> HRESULT;
    unsafe fn SetDeviceFormat(&self, device: PCWSTR, endpoint: *mut c_void, mix: *mut c_void) -> HRESULT;
    unsafe fn GetProcessingPeriod(
        &self,
        device: PCWSTR,
        default: BOOL,
        default_period: *mut i64,
        minimum_period: *mut i64,
    ) -> HRESULT;
    unsafe fn SetProcessingPeriod(&self, device: PCWSTR, period: *mut i64) -> HRESULT;
    unsafe fn GetShareMode(&self, device: PCWSTR, mode: *mut c_void) -> HRESULT;
    unsafe fn SetShareMode(&self, device: PCWSTR, mode: *mut c_void) -> HRESULT;
    unsafe fn GetPropertyValue(
        &self,
        device: PCWSTR,
        fx_store: BOOL,
        key: *const PROPERTYKEY,
        value: *mut c_void,
    ) -> HRESULT;
    unsafe fn SetPropertyValue(
        &self,
        device: PCWSTR,
        fx_store: BOOL,
        key: *const PROPERTYKEY,
        value: *mut c_void,
    ) -> HRESULT;
    unsafe fn SetDefaultEndpoint(&self, device: PCWSTR, role: ERole) -> HRESULT;
    unsafe fn SetEndpointVisibility(&self, device: PCWSTR, visible: BOOL) -> HRESULT;
}

/// `CPolicyConfigClient`.
const POLICY_CONFIG_CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);

fn enumerator() -> Option<IMMDeviceEnumerator> {
    com();
    // SAFETY: standard COM activation of the system device enumerator.
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }.ok()
}

fn flow(role: &str) -> EDataFlow {
    if role == "input" {
        eCapture
    } else {
        eRender
    }
}

fn default_device(flow: EDataFlow) -> Option<IMMDevice> {
    // SAFETY: the enumerator is a live COM object.
    unsafe { enumerator()?.GetDefaultAudioEndpoint(flow, eMultimedia) }.ok()
}

fn device_by_id(id: &str) -> Option<IMMDevice> {
    let text = wide(id);
    // SAFETY: `text` is zero-terminated and outlives the call.
    unsafe { enumerator()?.GetDevice(pcwstr(&text)) }.ok()
}

fn device_id(device: &IMMDevice) -> Option<String> {
    // SAFETY: GetId returns a CoTaskMem string that is freed right after copying.
    unsafe {
        let id = device.GetId().ok()?;
        let text = from_pwstr(id);
        CoTaskMemFree(Some(id.0 as *const c_void));
        Some(text)
    }
}

fn device_name(device: &IMMDevice) -> String {
    // SAFETY: property store calls on a live device; the returned string is freed after copying.
    unsafe {
        let name = device
            .OpenPropertyStore(STGM_READ)
            .and_then(|store| store.GetValue(&PKEY_Device_FriendlyName))
            .and_then(|value| PropVariantToStringAlloc(&value))
            .map(|text| {
                let copy = from_pwstr(text);
                CoTaskMemFree(Some(text.0 as *const c_void));
                copy
            })
            .unwrap_or_default();
        if name.is_empty() {
            "unknown".to_string()
        } else {
            name
        }
    }
}

fn devices(flow: EDataFlow) -> Vec<Device> {
    let Some(enumerator) = enumerator() else { return Vec::new() };
    // SAFETY: COM calls on live objects; indexes stay below GetCount.
    unsafe {
        let Ok(collection) = enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) else { return Vec::new() };
        let count = collection.GetCount().unwrap_or(0);
        (0..count)
            .filter_map(|index| collection.Item(index).ok())
            .filter_map(|device| Some(Device { id: device_id(&device)?, name: device_name(&device) }))
            .collect()
    }
}

fn endpoint_volume(device: &IMMDevice) -> Option<IAudioEndpointVolume> {
    // SAFETY: Activate with a null activation parameter is the documented call for this interface.
    unsafe { device.Activate::<IAudioEndpointVolume>(CLSCTX_ALL, None) }.ok()
}

struct Session {
    id: String,
    pid: u32,
    volume: ISimpleAudioVolume,
}

fn sessions() -> Result<Vec<Session>, String> {
    let device = default_device(eRender).ok_or_else(|| "there is no default audio device".to_string())?;
    // SAFETY: COM calls on live objects; indexes stay below GetCount.
    unsafe {
        let manager = device
            .Activate::<IAudioSessionManager2>(CLSCTX_ALL, None)
            .map_err(|_| "audio sessions are not available".to_string())?;
        let list = manager.GetSessionEnumerator().map_err(|_| "audio sessions are not available".to_string())?;
        let count = list.GetCount().unwrap_or(0);
        let mut found = Vec::new();
        for index in 0..count {
            let Ok(control) = list.GetSession(index) else { continue };
            let Ok(detail) = control.cast::<IAudioSessionControl2>() else { continue };
            // S_OK means "this is the system sounds session"; it has no application behind it.
            if detail.IsSystemSoundsSession().is_ok() {
                continue;
            }
            let pid = detail.GetProcessId().unwrap_or(0);
            let Ok(volume) = control.cast::<ISimpleAudioVolume>() else { continue };
            let id = detail.GetSessionInstanceIdentifier().map(|text| {
                let copy = from_pwstr(text);
                CoTaskMemFree(Some(text.0 as *const c_void));
                copy
            });
            let Ok(id) = id else { continue };
            found.push(Session { id, pid, volume });
        }
        Ok(found)
    }
}

impl AudioBackend for WinAudio {
    fn read_output(&mut self) -> Option<(i64, bool)> {
        let volume = endpoint_volume(&default_device(eRender)?)?;
        // SAFETY: COM calls on a live object.
        unsafe { Some((percent(volume.GetMasterVolumeLevelScalar().ok()?), volume.GetMute().ok()?.as_bool())) }
    }

    fn write_output(&mut self, volume: i64, muted: bool) -> bool {
        let Some(endpoint) = default_device(eRender).and_then(|d| endpoint_volume(&d)) else { return false };
        // SAFETY: COM calls on a live object; a null event context is allowed.
        unsafe {
            endpoint.SetMasterVolumeLevelScalar(scalar(volume), std::ptr::null()).is_ok()
                && endpoint.SetMute(muted, std::ptr::null()).is_ok()
        }
    }

    fn inputs(&mut self) -> Vec<Device> {
        devices(eCapture)
    }

    fn outputs(&mut self) -> Vec<Device> {
        devices(eRender)
    }

    fn default_id(&mut self, role: &str) -> Option<String> {
        device_id(&default_device(flow(role))?)
    }

    fn set_route(&mut self, _role: &str, id: &str) -> Step<()> {
        com();
        // SAFETY: standard COM activation; a missing class or interface means the undocumented API is gone.
        let policy: IPolicyConfig =
            unsafe { CoCreateInstance(&POLICY_CONFIG_CLIENT, None, CLSCTX_ALL) }.map_err(|_| {
                Fail::unsupported("switching the default audio device is not available on this version of Windows")
            })?;
        let text = wide(id);
        for role in [eConsole, eMultimedia, eCommunications] {
            // SAFETY: `text` is zero-terminated; the vtable slot is SetDefaultEndpoint.
            let status = unsafe { policy.SetDefaultEndpoint(pcwstr(&text), role) };
            if status.is_err() {
                return Err(Fail::denied("the device switch was refused"));
            }
        }
        Ok(())
    }

    fn read_gain(&mut self, device: Option<&str>) -> Option<(i64, String)> {
        let device = match device {
            Some(id) => device_by_id(id)?,
            None => default_device(eCapture)?,
        };
        let id = device_id(&device)?;
        // SAFETY: COM call on a live object.
        let gain = unsafe { endpoint_volume(&device)?.GetMasterVolumeLevelScalar().ok()? };
        Some((percent(gain), id))
    }

    fn write_gain(&mut self, device: &str, gain: i64) -> bool {
        let Some(endpoint) = device_by_id(device).and_then(|d| endpoint_volume(&d)) else { return false };
        // SAFETY: COM call on a live object; a null event context is allowed.
        unsafe { endpoint.SetMasterVolumeLevelScalar(scalar(gain), std::ptr::null()).is_ok() }
    }

    fn apps(&mut self) -> Result<Vec<AppStream>, String> {
        let mut apps = Vec::new();
        for session in sessions()? {
            // SAFETY: COM calls on live objects.
            let (volume, muted) = unsafe {
                (
                    session.volume.GetMasterVolume().map(percent).unwrap_or(100),
                    session.volume.GetMute().map(|m| m.as_bool()).unwrap_or(false),
                )
            };
            apps.push(AppStream {
                id: session.id,
                name: super::process_name(session.pid).unwrap_or_else(|| "unknown".to_string()),
                pid: (session.pid != 0).then_some(i64::from(session.pid)),
                volume,
                muted,
            });
        }
        Ok(apps)
    }

    fn set_app_volume(&mut self, id: &str, volume: i64) -> bool {
        let Ok(found) = sessions() else { return false };
        let Some(session) = found.into_iter().find(|s| s.id == id) else { return false };
        // SAFETY: COM call on a live object; a null event context is allowed.
        unsafe { session.volume.SetMasterVolume(scalar(volume), std::ptr::null()).is_ok() }
    }
}
