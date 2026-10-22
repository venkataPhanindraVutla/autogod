//! Connectivity. Wi-Fi: the Native Wifi API (`WlanScan`, `WlanGetAvailableNetworkList`,
//! `WlanConnect` with a temporary in-memory profile, `WlanDisconnect`). Radios (Wi-Fi power,
//! Bluetooth power, which together are airplane mode): `Windows.Devices.Radios`. Paired Bluetooth
//! devices: `Windows.Devices.Bluetooth`. Storage: `GetDriveTypeW` and `IOCTL_STORAGE_QUERY_PROPERTY`
//! to find removable volumes, the Restart Manager for what holds files open, `FSCTL_LOCK_VOLUME`
//! and `CM_Request_Device_Eject` to eject.
//!
//! Limits that are Windows', not ours: there is no public API to connect or disconnect a paired
//! Bluetooth device, to read its battery, or to remount an ejected volume. Those are `E_UNSUPPORTED`.

use std::net::Ipv4Addr;

use serde_json::{json, Value};
use windows::core::{GUID, PCWSTR, PWSTR};
use windows::Devices::Bluetooth::{BluetoothConnectionStatus, BluetoothDevice};
use windows::Devices::Enumeration::DeviceInformation;
use windows::Devices::Radios::{Radio, RadioAccessStatus, RadioKind, RadioState};
use windows::Win32::Devices::DeviceAndDriverInstallation::{
    CM_Get_Parent, CM_Request_Device_EjectW, SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInterfaces,
    SetupDiGetClassDevsW, SetupDiGetDeviceInterfaceDetailW, CR_SUCCESS, DIGCF_DEVICEINTERFACE, DIGCF_PRESENT, HDEVINFO,
    SP_DEVICE_INTERFACE_DATA, SP_DEVICE_INTERFACE_DETAIL_DATA_W, SP_DEVINFO_DATA,
};
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, GENERIC_READ, GENERIC_WRITE, HANDLE, WIN32_ERROR};
use windows::Win32::NetworkManagement::IpHelper::{
    GetAdaptersAddresses, GAA_FLAG_INCLUDE_GATEWAYS, IP_ADAPTER_ADDRESSES_LH,
};
use windows::Win32::NetworkManagement::WiFi::{
    dot11_BSS_type_infrastructure, wlan_connection_mode_temporary_profile, wlan_interface_state_connected,
    wlan_intf_opcode_current_connection, WlanCloseHandle, WlanConnect, WlanDisconnect, WlanEnumInterfaces,
    WlanFreeMemory, WlanGetAvailableNetworkList, WlanOpenHandle, WlanQueryInterface, WlanScan,
    WLAN_AVAILABLE_NETWORK_LIST, WLAN_CONNECTION_ATTRIBUTES, WLAN_CONNECTION_PARAMETERS, WLAN_INTERFACE_INFO_LIST,
};
use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_IN};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, FindClose, FindFirstFileW, FindNextFileW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW,
    FILE_ATTRIBUTE_DIRECTORY, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, WIN32_FIND_DATAW,
};
use windows::Win32::System::Ioctl::{
    FSCTL_DISMOUNT_VOLUME, FSCTL_LOCK_VOLUME, IOCTL_STORAGE_GET_DEVICE_NUMBER, IOCTL_STORAGE_QUERY_PROPERTY,
    STORAGE_DEVICE_DESCRIPTOR, STORAGE_DEVICE_NUMBER, STORAGE_PROPERTY_QUERY,
};
use windows::Win32::System::RestartManager::{
    RmEndSession, RmGetList, RmRegisterResources, RmStartSession, CCH_RM_SESSION_KEY, RM_PROCESS_INFO,
};
use windows::Win32::System::IO::DeviceIoControl;

use super::{from_wide, pcwstr, wide};
use crate::common::{Fail, Step};
use crate::connectivity::{is_label, ConnBackend};
use crate::netlogic::{
    mac_text, prefix_to_mask, profile_safe, rssi_from_quality, security_label, wifi_profile_xml, Auth,
};

const NO_WIFI: &str = "this machine has no Wi-Fi adapter";
const NO_BLUETOOTH: &str = "this machine has no Bluetooth adapter";
const BT_CONNECT: &str = "Windows has no public API to connect or disconnect a paired Bluetooth device";
const BT_BATTERY: &str = "Windows does not expose a Bluetooth device's battery to this helper";
const NO_REMOUNT: &str = "Windows cannot remount an ejected volume; unplug and reinsert the drive";

#[derive(Default)]
pub struct WinConn;

// ---------------------------------------------------------------- radios

fn radio(kind: RadioKind) -> Option<Radio> {
    super::com();
    let radios = Radio::GetRadiosAsync().ok()?.join().ok()?;
    radios.into_iter().find(|radio| radio.Kind().is_ok_and(|k| k == kind))
}

fn radio_on(kind: RadioKind) -> Option<bool> {
    radio(kind)?.State().ok().map(|state| state == RadioState::On)
}

fn set_radio(kind: RadioKind, on: bool, missing: &str) -> Step<()> {
    let radio = radio(kind).ok_or_else(|| Fail::unsupported(missing))?;
    let access = Radio::RequestAccessAsync().ok().and_then(|op| op.join().ok());
    if access != Some(RadioAccessStatus::Allowed) {
        return Err(Fail::denied("Windows denied access to the radio (Settings > Privacy > Radios)"));
    }
    let wanted = if on { RadioState::On } else { RadioState::Off };
    match radio.SetStateAsync(wanted).ok().and_then(|op| op.join().ok()) {
        Some(RadioAccessStatus::Allowed) => Ok(()),
        Some(_) => Err(Fail::denied("the radio change was refused")),
        None => Err(Fail::unsupported("the radio change could not be made")),
    }
}

fn power_text(on: bool) -> &'static str {
    if on {
        "on"
    } else {
        "off"
    }
}

// ---------------------------------------------------------------- Native Wifi

struct Wlan(HANDLE);

impl Wlan {
    fn open() -> Option<Wlan> {
        let (mut negotiated, mut handle) = (0u32, HANDLE::default());
        // SAFETY: both out pointers are valid; the handle is closed in Drop.
        (unsafe { WlanOpenHandle(2, None, &mut negotiated, &mut handle) } == ERROR_SUCCESS.0).then_some(Wlan(handle))
    }

    /// The first Wi-Fi interface, preferring a connected one.
    fn interface(&self) -> Option<GUID> {
        let mut list: *mut WLAN_INTERFACE_INFO_LIST = std::ptr::null_mut();
        // SAFETY: on success `list` is a system buffer freed below.
        if unsafe { WlanEnumInterfaces(self.0, None, &mut list) } != ERROR_SUCCESS.0 || list.is_null() {
            return None;
        }
        // SAFETY: the list holds `dwNumberOfItems` entries.
        let chosen = unsafe {
            let items = std::slice::from_raw_parts((*list).InterfaceInfo.as_ptr(), (*list).dwNumberOfItems as usize);
            let connected = items.iter().find(|i| i.isState == wlan_interface_state_connected);
            let guid = connected.or_else(|| items.first()).map(|i| i.InterfaceGuid);
            WlanFreeMemory(list.cast());
            guid
        };
        chosen
    }

    /// The SSID this interface is connected to.
    fn connected_ssid(&self, guid: &GUID) -> Option<String> {
        let mut size = 0u32;
        let mut data: *mut std::ffi::c_void = std::ptr::null_mut();
        // SAFETY: on success `data` is a WLAN_CONNECTION_ATTRIBUTES in a system buffer freed below.
        if unsafe {
            WlanQueryInterface(self.0, guid, wlan_intf_opcode_current_connection, None, &mut size, &mut data, None)
        } != ERROR_SUCCESS.0
            || data.is_null()
        {
            return None;
        }
        // SAFETY: the buffer is a WLAN_CONNECTION_ATTRIBUTES.
        let ssid = unsafe {
            let attributes = &*(data as *const WLAN_CONNECTION_ATTRIBUTES);
            let ssid = (attributes.isState == wlan_interface_state_connected).then(|| {
                let found = &attributes.wlanAssociationAttributes.dot11Ssid;
                String::from_utf8_lossy(&found.ucSSID[..(found.uSSIDLength as usize).min(32)]).into_owned()
            });
            WlanFreeMemory(data);
            ssid
        };
        ssid
    }

    /// (ssid, signal quality, auth algorithm, cipher algorithm), strongest first, one per SSID.
    fn networks(&self, guid: &GUID) -> Vec<(String, u32, u32, u32)> {
        let mut list: *mut WLAN_AVAILABLE_NETWORK_LIST = std::ptr::null_mut();
        // SAFETY: on success `list` is a system buffer freed below.
        if unsafe { WlanGetAvailableNetworkList(self.0, guid, 0, None, &mut list) } != ERROR_SUCCESS.0 || list.is_null()
        {
            return Vec::new();
        }
        // SAFETY: the list holds `dwNumberOfItems` entries.
        let mut found: Vec<(String, u32, u32, u32)> = unsafe {
            let items = std::slice::from_raw_parts((*list).Network.as_ptr(), (*list).dwNumberOfItems as usize);
            let rows = items
                .iter()
                .map(|n| {
                    let length = (n.dot11Ssid.uSSIDLength as usize).min(32);
                    (
                        String::from_utf8_lossy(&n.dot11Ssid.ucSSID[..length]).into_owned(),
                        n.wlanSignalQuality,
                        n.dot11DefaultAuthAlgorithm.0 as u32,
                        n.dot11DefaultCipherAlgorithm.0 as u32,
                    )
                })
                .collect();
            WlanFreeMemory(list.cast());
            rows
        };
        found.retain(|(ssid, ..)| !ssid.is_empty());
        found.sort_by(|a, b| b.1.cmp(&a.1));
        let mut seen = std::collections::HashSet::new();
        found.retain(|(ssid, ..)| seen.insert(ssid.clone()));
        found
    }
}

impl Drop for Wlan {
    fn drop(&mut self) {
        // SAFETY: the handle came from WlanOpenHandle.
        unsafe {
            let _ = WlanCloseHandle(self.0, None);
        }
    }
}

fn guid_text(g: &GUID) -> String {
    format!(
        "{{{:08X}-{:04X}-{:04X}-{:02X}{:02X}-{:02X}{:02X}{:02X}{:02X}{:02X}{:02X}}}",
        g.data1,
        g.data2,
        g.data3,
        g.data4[0],
        g.data4[1],
        g.data4[2],
        g.data4[3],
        g.data4[4],
        g.data4[5],
        g.data4[6],
        g.data4[7]
    )
}

/// (ip, gateway, subnet mask) of the adapter whose name is `{guid}`.
fn ip_info(guid: &GUID) -> (Option<String>, Option<String>, Option<String>) {
    let mut size = 0u32;
    // SAFETY: the first call only asks for the size.
    unsafe { GetAdaptersAddresses(AF_INET.0 as u32, GAA_FLAG_INCLUDE_GATEWAYS, None, None, &mut size) };
    if size == 0 {
        return (None, None, None);
    }
    let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
    let head = buffer.as_mut_ptr() as *mut IP_ADAPTER_ADDRESSES_LH;
    // SAFETY: `buffer` has at least `size` bytes and is 8-byte aligned.
    if unsafe { GetAdaptersAddresses(AF_INET.0 as u32, GAA_FLAG_INCLUDE_GATEWAYS, None, Some(head), &mut size) }
        != ERROR_SUCCESS.0
    {
        return (None, None, None);
    }
    let wanted = guid_text(guid);
    let v4 = |address: &windows::Win32::Networking::WinSock::SOCKET_ADDRESS| -> Option<Ipv4Addr> {
        if address.lpSockaddr.is_null() {
            return None;
        }
        // SAFETY: an AF_INET query returns IPv4 socket addresses.
        let sin = unsafe { &*(address.lpSockaddr as *const SOCKADDR_IN) };
        // SAFETY: reading the byte view of the address union.
        Some(Ipv4Addr::from(unsafe { sin.sin_addr.S_un.S_addr }.to_ne_bytes()))
    };
    // SAFETY: the list is a linked list inside `buffer`, valid until it is dropped.
    unsafe {
        let mut adapter = head;
        while !adapter.is_null() {
            let name = (*adapter).AdapterName.to_string().unwrap_or_default();
            if name.eq_ignore_ascii_case(&wanted) {
                let unicast = (*adapter).FirstUnicastAddress;
                let ip = (!unicast.is_null()).then(|| v4(&(*unicast).Address)).flatten();
                let mask =
                    (!unicast.is_null()).then(|| prefix_to_mask(u32::from((*unicast).OnLinkPrefixLength))).flatten();
                let gateway = (*adapter).FirstGatewayAddress;
                let gateway = (!gateway.is_null()).then(|| v4(&(*gateway).Address)).flatten();
                return (ip.map(|a| a.to_string()), gateway.map(|a| a.to_string()), mask);
            }
            adapter = (*adapter).Next;
        }
    }
    (None, None, None)
}

/// Best-effort overwrite of the profile text, which holds the pass phrase.
fn wipe(buffer: &mut [u16]) {
    for unit in buffer.iter_mut() {
        // SAFETY: volatile write so the compiler cannot drop the overwrite of a dying buffer.
        unsafe { std::ptr::write_volatile(unit, 0) };
    }
}

// ---------------------------------------------------------------- storage

fn open_device(path: &str, write: bool) -> Option<HANDLE> {
    let name = wide(path);
    let access = if write { GENERIC_READ.0 | GENERIC_WRITE.0 } else { 0 };
    // SAFETY: `name` is zero-terminated.
    unsafe {
        CreateFileW(
            pcwstr(&name),
            access,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            None,
            OPEN_EXISTING,
            Default::default(),
            None,
        )
    }
    .ok()
}

fn close(handle: HANDLE) {
    // SAFETY: closes a handle opened by this module.
    unsafe {
        let _ = CloseHandle(handle);
    }
}

/// Bus type `7` is USB; `RemovableMedia` marks sticks and card readers.
fn removable(handle: HANDLE) -> bool {
    let query = STORAGE_PROPERTY_QUERY::default(); // PropertyId 0 is StorageDeviceProperty, query type 0 is standard
    let mut buffer = vec![0u64; 128];
    let mut returned = 0u32;
    // SAFETY: input and output buffers are valid for their stated sizes.
    let ok = unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_QUERY_PROPERTY,
            Some((&query as *const STORAGE_PROPERTY_QUERY).cast()),
            std::mem::size_of::<STORAGE_PROPERTY_QUERY>() as u32,
            Some(buffer.as_mut_ptr().cast()),
            (buffer.len() * 8) as u32,
            Some(&mut returned),
            None,
        )
    }
    .is_ok();
    if !ok || (returned as usize) < std::mem::size_of::<STORAGE_DEVICE_DESCRIPTOR>() {
        return false;
    }
    // SAFETY: the output starts with a STORAGE_DEVICE_DESCRIPTOR.
    let descriptor = unsafe { &*(buffer.as_ptr() as *const STORAGE_DEVICE_DESCRIPTOR) };
    descriptor.RemovableMedia || descriptor.BusType.0 == 7
}

/// (drive letter, label) of every removable or USB volume. A volume with no valid label is named
/// `Drive X`, so every volume can be addressed by a label that passes the wire rule.
fn removable_volumes() -> Vec<(char, String)> {
    // SAFETY: no arguments.
    let drives = unsafe { GetLogicalDrives() };
    let mut found = Vec::new();
    for index in 0..26u32 {
        if drives & (1 << index) == 0 {
            continue;
        }
        let letter = char::from(b'A' + index as u8);
        let root = wide(&format!("{letter}:\\"));
        // SAFETY: `root` is zero-terminated. 2 is DRIVE_REMOVABLE, 3 is DRIVE_FIXED.
        let kind = unsafe { GetDriveTypeW(pcwstr(&root)) };
        if kind != 2 && kind != 3 {
            continue;
        }
        let Some(device) = open_device(&format!("\\\\.\\{letter}:"), false) else { continue };
        let is_removable = kind == 2 || removable(device);
        close(device);
        if !is_removable {
            continue;
        }
        let mut label = [0u16; 261];
        // SAFETY: `label` is the output buffer for the volume name.
        let named = unsafe { GetVolumeInformationW(pcwstr(&root), Some(&mut label), None, None, None, None) }.is_ok();
        let text = if named { from_wide(&label) } else { String::new() };
        let label = if is_label(&text) { text } else { format!("Drive {letter}") };
        found.push((letter, label));
    }
    found
}

fn letter_of(label: &str) -> Option<char> {
    removable_volumes().into_iter().find(|(_, name)| name == label).map(|(letter, _)| letter)
}

/// Up to `limit` file paths under `root`, breadth first, for the Restart Manager.
fn some_files(root: &str, limit: usize) -> Vec<String> {
    let mut files = Vec::new();
    let mut queue = std::collections::VecDeque::from([root.trim_end_matches('\\').to_string()]);
    while let Some(directory) = queue.pop_front() {
        if files.len() >= limit {
            break;
        }
        let pattern = wide(&format!("{directory}\\*"));
        let mut data = WIN32_FIND_DATAW::default();
        // SAFETY: `pattern` is zero-terminated and `data` is a valid out pointer.
        let Ok(find) = (unsafe { FindFirstFileW(pcwstr(&pattern), &mut data) }) else { continue };
        loop {
            let name = from_wide(&data.cFileName);
            if name != "." && name != ".." {
                let path = format!("{directory}\\{name}");
                if data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0 {
                    if queue.len() < 256 {
                        queue.push_back(path);
                    }
                } else if files.len() < limit {
                    files.push(path);
                }
            }
            // SAFETY: `find` is a valid search handle.
            if unsafe { FindNextFileW(find, &mut data) }.is_err() {
                break;
            }
        }
        // SAFETY: closes the search handle.
        unsafe {
            let _ = FindClose(find);
        }
    }
    files
}

fn restart_manager_blockers(letter: char) -> Vec<(u32, String)> {
    let files = some_files(&format!("{letter}:\\"), 400);
    if files.is_empty() {
        return Vec::new();
    }
    let mut session = 0u32;
    let mut key = [0u16; CCH_RM_SESSION_KEY as usize + 1];
    // SAFETY: `key` has room for the session key.
    if unsafe { RmStartSession(&mut session, None, PWSTR(key.as_mut_ptr())) } != ERROR_SUCCESS {
        return Vec::new();
    }
    let wides: Vec<Vec<u16>> = files.iter().map(|f| wide(f)).collect();
    let pointers: Vec<PCWSTR> = wides.iter().map(|w| pcwstr(w)).collect();
    // SAFETY: every pointer refers into `wides`, which outlives the call.
    let registered = unsafe { RmRegisterResources(session, Some(&pointers), None, None) };
    let mut found = Vec::new();
    if registered == ERROR_SUCCESS {
        let (mut needed, mut count, mut reasons) = (0u32, 0u32, 0u32);
        // SAFETY: the first call only asks for the count.
        let _ = unsafe { RmGetList(session, &mut needed, &mut count, None, &mut reasons) };
        if needed > 0 {
            let mut rows = vec![RM_PROCESS_INFO::default(); needed as usize];
            count = needed;
            // SAFETY: `rows` holds `count` entries.
            if unsafe { RmGetList(session, &mut needed, &mut count, Some(rows.as_mut_ptr()), &mut reasons) }
                == ERROR_SUCCESS
            {
                for row in &rows[..count as usize] {
                    found.push((row.Process.dwProcessId, from_wide(&row.strAppName)));
                }
            }
        }
    }
    // SAFETY: ends the session started above.
    let _ = unsafe { RmEndSession(session) };
    found
}

/// The disk number of a volume, from the volume handle.
fn device_number(handle: HANDLE) -> Option<STORAGE_DEVICE_NUMBER> {
    let mut number = STORAGE_DEVICE_NUMBER::default();
    let mut returned = 0u32;
    // SAFETY: the output buffer is a STORAGE_DEVICE_NUMBER.
    unsafe {
        DeviceIoControl(
            handle,
            IOCTL_STORAGE_GET_DEVICE_NUMBER,
            None,
            0,
            Some((&mut number as *mut STORAGE_DEVICE_NUMBER).cast()),
            std::mem::size_of::<STORAGE_DEVICE_NUMBER>() as u32,
            Some(&mut returned),
            None,
        )
    }
    .ok()?;
    Some(number)
}

/// `GUID_DEVINTERFACE_DISK`.
const DISK_INTERFACE: GUID = GUID::from_u128(0x53f56307_b6bf_11d0_94f2_00a0c91efb8b);

/// The device instance of the disk with this number: the enumeration walks every disk interface and
/// matches `IOCTL_STORAGE_GET_DEVICE_NUMBER`.
fn disk_devinst(number: &STORAGE_DEVICE_NUMBER) -> Option<u32> {
    // SAFETY: the device information set is destroyed below.
    let set: HDEVINFO = unsafe {
        SetupDiGetClassDevsW(Some(&DISK_INTERFACE), PCWSTR::null(), None, DIGCF_PRESENT | DIGCF_DEVICEINTERFACE)
    }
    .ok()?;
    let mut found = None;
    for index in 0..256u32 {
        let mut interface = SP_DEVICE_INTERFACE_DATA {
            cbSize: std::mem::size_of::<SP_DEVICE_INTERFACE_DATA>() as u32,
            ..Default::default()
        };
        // SAFETY: `interface.cbSize` is set.
        if unsafe { SetupDiEnumDeviceInterfaces(set, None, &DISK_INTERFACE, index, &mut interface) }.is_err() {
            break;
        }
        let mut needed = 0u32;
        // SAFETY: the first call only asks for the size.
        let _ = unsafe { SetupDiGetDeviceInterfaceDetailW(set, &interface, None, 0, Some(&mut needed), None) };
        if needed == 0 {
            continue;
        }
        let mut detail = vec![0u64; (needed as usize).div_ceil(8)];
        let header = detail.as_mut_ptr() as *mut SP_DEVICE_INTERFACE_DETAIL_DATA_W;
        // cbSize is the size of the fixed part of the structure, not of the buffer.
        // SAFETY: `detail` is large enough and 8-byte aligned.
        unsafe { (*header).cbSize = std::mem::size_of::<SP_DEVICE_INTERFACE_DETAIL_DATA_W>() as u32 };
        let mut info = SP_DEVINFO_DATA { cbSize: std::mem::size_of::<SP_DEVINFO_DATA>() as u32, ..Default::default() };
        // SAFETY: `header` points at a buffer of `needed` bytes.
        if unsafe { SetupDiGetDeviceInterfaceDetailW(set, &interface, Some(header), needed, None, Some(&mut info)) }
            .is_err()
        {
            continue;
        }
        // SAFETY: the path is a zero-terminated string inside `detail`.
        let path = unsafe {
            from_wide(std::slice::from_raw_parts((*header).DevicePath.as_ptr(), 1024.min(needed as usize / 2)))
        };
        let Some(disk) = open_device(&path, false) else { continue };
        let same = device_number(disk)
            .is_some_and(|n| n.DeviceNumber == number.DeviceNumber && n.DeviceType == number.DeviceType);
        close(disk);
        if same {
            found = Some(info.DevInst);
            break;
        }
    }
    // SAFETY: destroys the set created above.
    unsafe {
        let _ = SetupDiDestroyDeviceInfoList(set);
    }
    found
}

fn ioctl(handle: HANDLE, code: u32) -> bool {
    let mut returned = 0u32;
    // SAFETY: control codes with no buffers.
    unsafe { DeviceIoControl(handle, code, None, 0, None, 0, Some(&mut returned), None) }.is_ok()
}

// ---------------------------------------------------------------- backend

impl ConnBackend for WinConn {
    fn wifi_status(&mut self) -> Step<Value> {
        let wlan = Wlan::open().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        let guid = wlan.interface().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        let on = radio_on(RadioKind::WiFi).unwrap_or(true);
        if !on {
            return Ok(json!({"power": "off", "ssid": null, "ip": null, "gateway": null, "subnet": null}));
        }
        let ssid = wlan.connected_ssid(&guid);
        let (ip, gateway, subnet) = if ssid.is_some() { ip_info(&guid) } else { (None, None, None) };
        Ok(json!({"power": "on", "ssid": ssid, "ip": ip, "gateway": gateway, "subnet": subnet}))
    }

    fn wifi_scan(&mut self) -> Step<Value> {
        let wlan = Wlan::open().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        let guid = wlan.interface().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        if radio_on(RadioKind::WiFi) == Some(false) {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        // SAFETY: a scan request with no SSID filter; results arrive asynchronously.
        unsafe { WlanScan(wlan.0, &guid, None, None, None) };
        std::thread::sleep(std::time::Duration::from_millis(2500));
        let networks: Vec<Value> = wlan
            .networks(&guid)
            .into_iter()
            .map(|(ssid, quality, auth, cipher)| {
                json!({"ssid": ssid, "rssi": rssi_from_quality(quality), "security": security_label(auth, cipher)})
            })
            .collect();
        Ok(json!({"networks": networks}))
    }

    fn wifi_set_power(&mut self, on: bool) -> Step<()> {
        set_radio(RadioKind::WiFi, on, NO_WIFI)
    }

    fn wifi_connect(&mut self, ssid: &str, password: &str) -> Step<()> {
        if !profile_safe(ssid) || !profile_safe(password) {
            return Err(Fail::unsupported("the network name or key has characters a Windows profile cannot hold"));
        }
        let wlan = Wlan::open().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        let guid = wlan.interface().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        if radio_on(RadioKind::WiFi) == Some(false) {
            return Err(Fail::denied("Wi-Fi radio is off"));
        }
        let Some((_, _, auth, cipher)) = wlan.networks(&guid).into_iter().find(|(name, ..)| name == ssid) else {
            return Err(Fail::unsupported("the network was not found"));
        };
        let Some(kind) = Auth::from_label(security_label(auth, cipher)) else {
            return Err(Fail::unsupported("this network's security type (WEP or enterprise) is not supported"));
        };
        // The pass phrase lives only in this buffer, which is handed to the API and then overwritten.
        let mut profile = wide(&wifi_profile_xml(ssid, password, kind));
        let parameters = WLAN_CONNECTION_PARAMETERS {
            wlanConnectionMode: wlan_connection_mode_temporary_profile,
            strProfile: pcwstr(&profile),
            pDot11Ssid: std::ptr::null_mut(),
            pDesiredBssidList: std::ptr::null_mut(),
            dot11BssType: dot11_BSS_type_infrastructure,
            dwFlags: 0,
        };
        // SAFETY: `parameters` and the profile buffer outlive the call.
        let status = unsafe { WlanConnect(wlan.0, &guid, &parameters, None) };
        wipe(&mut profile);
        if status != ERROR_SUCCESS.0 {
            return Err(Fail::denied("Windows refused to start the connection"));
        }
        // The connection completes asynchronously; wait for the association before the read-back.
        for _ in 0..60 {
            if wlan.connected_ssid(&guid).as_deref() == Some(ssid) {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        Err(Fail::denied("the network did not accept the connection"))
    }

    fn wifi_disconnect(&mut self) -> Step<()> {
        let wlan = Wlan::open().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        let guid = wlan.interface().ok_or_else(|| Fail::unsupported(NO_WIFI))?;
        // SAFETY: valid handle and interface guid.
        if unsafe { WlanDisconnect(wlan.0, &guid, None) } == ERROR_SUCCESS.0 {
            Ok(())
        } else {
            Err(Fail::denied("the disconnect was refused"))
        }
    }

    fn bt_status(&mut self) -> Step<Value> {
        let on = radio_on(RadioKind::Bluetooth).ok_or_else(|| Fail::unsupported(NO_BLUETOOTH))?;
        let mut devices = Vec::new();
        if on {
            for (name, address, connected) in paired_devices() {
                let name =
                    if name.is_empty() || name.chars().any(char::is_control) { "unknown".to_string() } else { name };
                devices.push(json!({"name": name, "address": address, "paired": true, "connected": connected, "battery_percent": null}));
            }
        }
        Ok(json!({"power": power_text(on), "devices": devices}))
    }

    fn bt_set_power(&mut self, on: bool) -> Step<()> {
        set_radio(RadioKind::Bluetooth, on, NO_BLUETOOTH)
    }

    fn bt_connect(&mut self, _address: &str, _connect: bool) -> Step<()> {
        Err(Fail::unsupported(BT_CONNECT))
    }

    fn bt_battery(&mut self, _address: &str) -> Step<Value> {
        Err(Fail::unsupported(BT_BATTERY))
    }

    fn radios(&mut self) -> Step<Value> {
        let wifi = radio_on(RadioKind::WiFi);
        let bluetooth = radio_on(RadioKind::Bluetooth);
        if wifi.is_none() && bluetooth.is_none() {
            return Err(Fail::unsupported("this machine has no radios Windows can control"));
        }
        Ok(json!({"wifi": power_text(wifi.unwrap_or(false)), "bluetooth": power_text(bluetooth.unwrap_or(false))}))
    }

    fn volumes(&mut self) -> Step<Value> {
        let rows: Vec<Value> = removable_volumes().into_iter().map(|(_, label)| json!({"label": label})).collect();
        Ok(json!({"volumes": rows}))
    }

    fn blockers(&mut self, label: &str) -> Step<Value> {
        let letter = letter_of(label).ok_or_else(|| Fail::unsupported("no such volume"))?;
        let me = std::process::id();
        let mut seen = std::collections::HashSet::new();
        let held: Vec<Value> = restart_manager_blockers(letter)
            .into_iter()
            .filter(|(pid, _)| *pid != me && seen.insert(*pid))
            .map(|(pid, name)| {
                let name = if name.is_empty() { "unknown".to_string() } else { name };
                json!({"pid": pid, "name": name})
            })
            .collect();
        Ok(json!({"blockers": held}))
    }

    fn eject(&mut self, label: &str) -> Step<()> {
        let letter = letter_of(label).ok_or_else(|| Fail::unsupported("no such volume"))?;
        let volume = open_device(&format!("\\\\.\\{letter}:"), true)
            .ok_or_else(|| Fail::denied("the volume could not be opened"))?;
        let number = device_number(volume);
        // A locked volume has no open files; the dismount flushes the filesystem.
        if !ioctl(volume, FSCTL_LOCK_VOLUME) {
            close(volume);
            return Err(Fail::denied("the volume has open files"));
        }
        let dismounted = ioctl(volume, FSCTL_DISMOUNT_VOLUME);
        close(volume);
        if !dismounted {
            return Err(Fail::denied("the volume could not be dismounted"));
        }
        let number = number.ok_or_else(|| Fail::unsupported("the volume's disk could not be identified"))?;
        let disk = disk_devinst(&number).ok_or_else(|| Fail::unsupported("the volume's device could not be found"))?;
        let mut parent = 0u32;
        // SAFETY: `parent` is a valid out pointer.
        if unsafe { CM_Get_Parent(&mut parent, disk, 0) } != CR_SUCCESS {
            return Err(Fail::unsupported("the volume's device has no parent to eject"));
        }
        let (mut veto, mut veto_name) = (Default::default(), [0u16; 260]);
        // SAFETY: the veto name buffer is `MAX_PATH` wide characters, as the API requires.
        let status = unsafe { CM_Request_Device_EjectW(parent, Some(&mut veto), Some(&mut veto_name), 0) };
        if status != CR_SUCCESS {
            return Err(Fail::denied("Windows refused to eject the drive because it is in use"));
        }
        Ok(())
    }

    fn mount(&mut self, _label: &str) -> Step<()> {
        Err(Fail::unsupported(NO_REMOUNT))
    }
}

/// (name, address, connected) of every paired Bluetooth device, through `Windows.Devices.Bluetooth`.
fn paired_devices() -> Vec<(String, String, bool)> {
    super::com();
    let mut found = Vec::new();
    let Ok(selector) = BluetoothDevice::GetDeviceSelectorFromPairingState(true) else { return found };
    let Some(infos) = DeviceInformation::FindAllAsyncAqsFilter(&selector).ok().and_then(|op| op.join().ok()) else {
        return found;
    };
    for info in infos {
        let Ok(id) = info.Id() else { continue };
        let Some(device) = BluetoothDevice::FromIdAsync(&id).ok().and_then(|op| op.join().ok()) else { continue };
        let name = device.Name().map(|n| n.to_string()).unwrap_or_default();
        let Ok(address) = device.BluetoothAddress() else { continue };
        let connected = device.ConnectionStatus().is_ok_and(|s| s == BluetoothConnectionStatus::Connected);
        found.push((name, mac_text(address), connected));
    }
    found
}

#[allow(dead_code)]
fn unused(_: WIN32_ERROR) {}
