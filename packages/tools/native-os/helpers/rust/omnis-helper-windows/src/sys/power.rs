//! Power: battery (`GetSystemPowerStatus`), power schemes (`PowerGetActiveScheme`,
//! `PowerSetActiveScheme`), `SetSuspendState`, `InitiateShutdownW`, and the cumulative counters for
//! `power.resources` (`NtQuerySystemInformation` for per-core times, `GlobalMemoryStatusEx` and
//! `GetPerformanceInfo` for memory, `IOCTL_DISK_PERFORMANCE` per fixed volume for disk bytes).

use windows::core::GUID;
use windows::Wdk::System::SystemInformation::{NtQuerySystemInformation, SystemProcessorPerformanceInformation};
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL, LUID};
use windows::Win32::Security::{
    AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES,
    TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetDriveTypeW, GetLogicalDrives, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::System::Ioctl::{DISK_PERFORMANCE, IOCTL_DISK_PERFORMANCE};
use windows::Win32::System::Power::{
    GetSystemPowerStatus, IsPwrHibernateAllowed, IsPwrSuspendAllowed, PowerGetActiveScheme, PowerSetActiveScheme,
    SetSuspendState, SYSTEM_POWER_STATUS,
};
use windows::Win32::System::ProcessStatus::{GetPerformanceInfo, PERFORMANCE_INFORMATION};
use windows::Win32::System::Shutdown::{
    InitiateShutdownW, SHTDN_REASON_FLAG_PLANNED, SHTDN_REASON_MAJOR_OTHER, SHUTDOWN_FORCE_OTHERS, SHUTDOWN_FORCE_SELF,
    SHUTDOWN_POWEROFF, SHUTDOWN_RESTART,
};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::System::WindowsProgramming::SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION;
use windows::Win32::System::IO::DeviceIoControl;

use super::{pcwstr, wide};
use crate::host::{BatteryReading, MemoryReading, PowerApi, Scheme};

pub struct WinPower;

const POWER_SAVER: GUID = GUID::from_u128(0xa1841308_3541_4fab_bc81_f71556f20b4a);
const BALANCED: GUID = GUID::from_u128(0x381b4222_f694_41f0_9685_ff5bb260df2e);
const HIGH_PERFORMANCE: GUID = GUID::from_u128(0x8c5e7fda_e8bf_4a96_9a85_a6e23a8c635c);

fn guid_of(scheme: Scheme) -> GUID {
    match scheme {
        Scheme::PowerSaver => POWER_SAVER,
        Scheme::Balanced => BALANCED,
        Scheme::HighPerformance => HIGH_PERFORMANCE,
    }
}

/// `SeShutdownPrivilege` is held but disabled in a normal token; sleep and shutdown need it enabled.
fn enable_shutdown_privilege() -> bool {
    let mut token = HANDLE::default();
    // SAFETY: the token handle is closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token) }.is_err() {
        return false;
    }
    let mut luid = LUID::default();
    let name = wide("SeShutdownPrivilege");
    // SAFETY: `name` is zero-terminated and `luid` is a valid out pointer.
    let found = unsafe { LookupPrivilegeValueW(None, pcwstr(&name), &mut luid) }.is_ok();
    let adjusted = found && {
        let privileges = TOKEN_PRIVILEGES {
            PrivilegeCount: 1,
            Privileges: [LUID_AND_ATTRIBUTES { Luid: luid, Attributes: SE_PRIVILEGE_ENABLED }],
        };
        // SAFETY: `privileges` outlives the call; the previous state is not requested.
        unsafe { AdjustTokenPrivileges(token, false, Some(&privileges), 0, None, None) }.is_ok()
    };
    // SAFETY: closes the handle opened above.
    unsafe {
        let _ = CloseHandle(token);
    }
    adjusted
}

impl PowerApi for WinPower {
    fn battery(&self) -> Result<Option<BatteryReading>, String> {
        let mut status = SYSTEM_POWER_STATUS::default();
        // SAFETY: `status` is a valid out pointer.
        unsafe { GetSystemPowerStatus(&mut status) }.map_err(|_| "power status".to_string())?;
        // BatteryFlag: 128 no system battery, 255 unknown.
        if status.BatteryFlag & 128 != 0 || status.BatteryFlag == 255 {
            return Ok(None);
        }
        Ok(Some(BatteryReading {
            percent: if status.BatteryLifePercent == 255 { 0.0 } else { f64::from(status.BatteryLifePercent) },
            on_ac: status.ACLineStatus == 1,
            charging: status.BatteryFlag & 8 != 0,
            seconds_remaining: (status.BatteryLifeTime != u32::MAX).then_some(i64::from(status.BatteryLifeTime)),
        }))
    }

    fn scheme(&self) -> Result<Option<Scheme>, String> {
        let mut active: *mut GUID = std::ptr::null_mut();
        // SAFETY: on success `active` points at a GUID allocated by the system, freed with LocalFree below.
        let status = unsafe { PowerGetActiveScheme(None, &mut active) };
        if status.0 != 0 || active.is_null() {
            return Err("active scheme".to_string());
        }
        // SAFETY: `active` is a valid GUID pointer until freed.
        let guid = unsafe { *active };
        // SAFETY: the buffer came from PowerGetActiveScheme.
        unsafe {
            let _ = LocalFree(Some(HLOCAL(active.cast())));
        }
        Ok([Scheme::PowerSaver, Scheme::Balanced, Scheme::HighPerformance].into_iter().find(|s| guid_of(*s) == guid))
    }

    fn set_scheme(&self, scheme: Scheme) -> Result<(), String> {
        let guid = guid_of(scheme);
        // SAFETY: `guid` outlives the call.
        let status = unsafe { PowerSetActiveScheme(None, Some(&guid)) };
        if status.0 == 0 {
            Ok(())
        } else {
            Err("set scheme".to_string())
        }
    }

    fn can_suspend(&self, hibernate: bool) -> bool {
        // SAFETY: no arguments.
        unsafe {
            if hibernate {
                IsPwrHibernateAllowed()
            } else {
                IsPwrSuspendAllowed()
            }
        }
    }

    fn suspend(&self, hibernate: bool) -> Result<(), String> {
        if !enable_shutdown_privilege() {
            return Err("denied".to_string());
        }
        // SAFETY: no pointers; `force` is false so applications are asked first.
        if unsafe { SetSuspendState(hibernate, false, false) } {
            Ok(())
        } else {
            Err("suspend".to_string())
        }
    }

    fn shutdown(&self, restart: bool, force: bool) -> Result<(), String> {
        if !enable_shutdown_privilege() {
            return Err("denied".to_string());
        }
        let mut flags = if restart { SHUTDOWN_RESTART } else { SHUTDOWN_POWEROFF };
        if force {
            flags |= SHUTDOWN_FORCE_OTHERS | SHUTDOWN_FORCE_SELF;
        }
        // SAFETY: no string arguments; zero grace period, the caller already confirmed.
        let status =
            unsafe { InitiateShutdownW(None, None, 0, flags, SHTDN_REASON_MAJOR_OTHER | SHTDN_REASON_FLAG_PLANNED) };
        match status {
            0 => Ok(()),
            5 => Err("denied".to_string()),
            _ => Err("shutdown".to_string()),
        }
    }

    fn cpu_counters(&self) -> Option<Vec<(u64, u64)>> {
        let mut info = vec![SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION::default(); 256];
        let bytes = (info.len() * std::mem::size_of::<SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION>()) as u32;
        let mut returned = 0u32;
        // SAFETY: `info` has `bytes` writable bytes.
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessorPerformanceInformation,
                info.as_mut_ptr().cast(),
                bytes,
                &mut returned,
            )
        };
        if status.0 != 0 {
            return None;
        }
        let count = returned as usize / std::mem::size_of::<SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION>();
        // KernelTime includes IdleTime, so total is kernel plus user and busy is total minus idle.
        Some(
            info[..count]
                .iter()
                .map(|core| {
                    let total = (core.KernelTime + core.UserTime).max(0) as u64;
                    (total.saturating_sub(core.IdleTime.max(0) as u64), total)
                })
                .collect(),
        )
    }

    fn memory(&self) -> Option<MemoryReading> {
        let mut status =
            MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        // SAFETY: `dwLength` is set.
        unsafe { GlobalMemoryStatusEx(&mut status) }.ok()?;
        let mut performance = PERFORMANCE_INFORMATION::default();
        // SAFETY: `cb` matches the struct.
        let cached =
            if unsafe { GetPerformanceInfo(&mut performance, std::mem::size_of::<PERFORMANCE_INFORMATION>() as u32) }
                .is_ok()
            {
                (performance.SystemCache as u64) * (performance.PageSize as u64)
            } else {
                0
            };
        let available = status.ullAvailPhys;
        Some(MemoryReading {
            used: status.ullTotalPhys.saturating_sub(available),
            cached: cached.min(available),
            free: available.saturating_sub(cached),
        })
    }

    fn disk_counters(&self) -> Option<(u64, u64)> {
        // SAFETY: no arguments.
        let drives = unsafe { GetLogicalDrives() };
        let (mut read, mut written, mut seen) = (0u64, 0u64, false);
        for index in 0..26u32 {
            if drives & (1 << index) == 0 {
                continue;
            }
            let letter = char::from(b'A' + index as u8);
            let root = wide(&format!("{letter}:\\"));
            // SAFETY: `root` is zero-terminated. 3 is DRIVE_FIXED.
            if unsafe { GetDriveTypeW(pcwstr(&root)) } != 3 {
                continue;
            }
            let device = wide(&format!("\\\\.\\{letter}:"));
            // SAFETY: zero access rights are enough to query performance counters.
            let Ok(handle) = (unsafe {
                CreateFileW(
                    pcwstr(&device),
                    0,
                    FILE_SHARE_READ | FILE_SHARE_WRITE,
                    None,
                    OPEN_EXISTING,
                    Default::default(),
                    None,
                )
            }) else {
                continue;
            };
            let mut counters = DISK_PERFORMANCE::default();
            let mut returned = 0u32;
            // SAFETY: the output buffer is a DISK_PERFORMANCE of the stated size.
            let queried = unsafe {
                DeviceIoControl(
                    handle,
                    IOCTL_DISK_PERFORMANCE,
                    None,
                    0,
                    Some((&mut counters as *mut DISK_PERFORMANCE).cast()),
                    std::mem::size_of::<DISK_PERFORMANCE>() as u32,
                    Some(&mut returned),
                    None,
                )
            }
            .is_ok();
            // SAFETY: closes the handle opened above.
            unsafe {
                let _ = CloseHandle(handle);
            }
            if queried {
                read += counters.BytesRead.max(0) as u64;
                written += counters.BytesWritten.max(0) as u64;
                seen = true;
            }
        }
        seen.then_some((read, written))
    }
}
