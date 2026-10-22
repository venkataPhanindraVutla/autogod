//! Process table (Toolhelp snapshot), TCP listeners (`GetExtendedTcpTable`) and `TerminateProcess`.

use std::net::{Ipv4Addr, Ipv6Addr};

use windows::core::PWSTR;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_INSUFFICIENT_BUFFER, ERROR_INVALID_PARAMETER, FILETIME, HANDLE,
    WAIT_TIMEOUT,
};
use windows::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCP6TABLE_OWNER_PID, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
};
use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};
use windows::Win32::Security::{EqualSid, GetTokenInformation, TokenUser, PSID, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, GetProcessTimes, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    TerminateProcess, WaitForSingleObject, PROCESS_NAME_WIN32, PROCESS_QUERY_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};

use super::from_wide;
use crate::host::{Listener, ProcRow, ProcessApi, TerminateError};

pub struct Procs;

/// Closes the handle when dropped.
pub struct Owned(pub HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: the handle was returned by an open call and is closed once.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn filetime(time: &FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

/// The `TOKEN_USER` buffer of a process, as `u64` words so the SID inside is aligned.
fn token_user(process: HANDLE) -> Option<Vec<u64>> {
    let mut token = HANDLE::default();
    // SAFETY: `token` receives a handle that `Owned` closes.
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    let token = Owned(token);
    let mut needed = 0u32;
    // SAFETY: the first call only asks for the size.
    let _ = unsafe { GetTokenInformation(token.0, TokenUser, None, 0, &mut needed) };
    if needed == 0 {
        return None;
    }
    let mut buffer = vec![0u64; (needed as usize).div_ceil(8)];
    // SAFETY: `buffer` has at least `needed` bytes.
    unsafe { GetTokenInformation(token.0, TokenUser, Some(buffer.as_mut_ptr().cast()), needed, &mut needed) }.ok()?;
    Some(buffer)
}

fn sid_of(buffer: &[u64]) -> PSID {
    // SAFETY: the buffer holds a TOKEN_USER written by GetTokenInformation.
    unsafe { (*(buffer.as_ptr() as *const TOKEN_USER)).User.Sid }
}

fn owned_by(mine: &[u64], handle: HANDLE) -> bool {
    let Some(theirs) = token_user(handle) else { return false };
    // SAFETY: both SIDs point into live buffers.
    unsafe { EqualSid(sid_of(mine), sid_of(&theirs)) }.is_ok()
}

impl ProcessApi for Procs {
    fn list(&self) -> Result<Vec<ProcRow>, String> {
        // SAFETY: plain snapshot call; the handle is closed by `Owned`.
        let snapshot =
            Owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.map_err(|_| "snapshot".to_string())?);
        // SAFETY: GetCurrentProcess returns a pseudo handle that needs no closing.
        let mine = token_user(unsafe { GetCurrentProcess() });
        let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut rows = Vec::new();
        // SAFETY: `entry.dwSize` is set; the snapshot handle is valid.
        let mut more = unsafe { Process32FirstW(snapshot.0, &mut entry) }.is_ok();
        while more {
            let pid = entry.th32ProcessID;
            let mut row = ProcRow {
                pid,
                ppid: entry.th32ParentProcessID,
                name: from_wide(&entry.szExeFile),
                ..ProcRow::default()
            };
            if pid != 0 {
                // SAFETY: opens a handle that `Owned` closes; failure is normal for protected processes.
                let opened = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION, false, pid) }
                    .or_else(|_| unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) });
                if let Ok(handle) = opened {
                    let process = Owned(handle);
                    let (mut created, mut exited, mut kernel, mut user) =
                        (FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
                    // SAFETY: all four out parameters are valid.
                    if unsafe { GetProcessTimes(process.0, &mut created, &mut exited, &mut kernel, &mut user) }.is_ok()
                    {
                        row.cpu_100ns = filetime(&kernel) + filetime(&user);
                    }
                    let mut counters = PROCESS_MEMORY_COUNTERS::default();
                    // SAFETY: `counters` is sized by the cb argument.
                    if unsafe {
                        K32GetProcessMemoryInfo(
                            process.0,
                            &mut counters,
                            std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
                        )
                    }
                    .as_bool()
                    {
                        row.rss_bytes = counters.WorkingSetSize as u64;
                    }
                    let mut path = [0u16; 1024];
                    let mut size = path.len() as u32;
                    // SAFETY: `path` and `size` describe the buffer.
                    if unsafe {
                        QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut size)
                    }
                    .is_ok()
                    {
                        row.path = from_wide(&path);
                    }
                    row.owned = mine.as_ref().is_some_and(|mine| owned_by(mine, process.0));
                }
            }
            rows.push(row);
            // SAFETY: same entry and snapshot as above.
            more = unsafe { Process32NextW(snapshot.0, &mut entry) }.is_ok();
        }
        Ok(rows)
    }

    fn listeners(&self) -> Result<Vec<Listener>, String> {
        let mut found = Vec::new();
        for family in [AF_INET, AF_INET6] {
            let mut size = 0u32;
            // SAFETY: the first call only asks for the size.
            let first = unsafe {
                GetExtendedTcpTable(None, &mut size, false, family.0 as u32, TCP_TABLE_OWNER_PID_LISTENER, 0)
            };
            if first != ERROR_INSUFFICIENT_BUFFER.0 || size == 0 {
                continue;
            }
            let mut buffer = vec![0u32; (size as usize).div_ceil(4)];
            // SAFETY: `buffer` has at least `size` bytes and is 4-byte aligned.
            let status = unsafe {
                GetExtendedTcpTable(
                    Some(buffer.as_mut_ptr().cast()),
                    &mut size,
                    false,
                    family.0 as u32,
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if status != 0 {
                return Err("tcp table".to_string());
            }
            if family == AF_INET {
                // SAFETY: a successful call wrote a MIB_TCPTABLE_OWNER_PID with `dwNumEntries` rows.
                let table = unsafe { &*(buffer.as_ptr() as *const MIB_TCPTABLE_OWNER_PID) };
                let rows = unsafe { std::slice::from_raw_parts(table.table.as_ptr(), table.dwNumEntries as usize) };
                for row in rows {
                    found.push(Listener {
                        address: Ipv4Addr::from(u32::from_be(row.dwLocalAddr)).to_string(),
                        port: u16::from_be(row.dwLocalPort as u16),
                        pid: row.dwOwningPid,
                    });
                }
            } else {
                // SAFETY: as above for the IPv6 table.
                let table = unsafe { &*(buffer.as_ptr() as *const MIB_TCP6TABLE_OWNER_PID) };
                let rows = unsafe { std::slice::from_raw_parts(table.table.as_ptr(), table.dwNumEntries as usize) };
                for row in rows {
                    found.push(Listener {
                        address: Ipv6Addr::from(row.ucLocalAddr).to_string(),
                        port: u16::from_be(row.dwLocalPort as u16),
                        pid: row.dwOwningPid,
                    });
                }
            }
        }
        Ok(found)
    }

    fn terminate(&self, pid: u32) -> Result<(), TerminateError> {
        // SAFETY: opens a handle that `Owned` closes.
        let process = match unsafe { OpenProcess(PROCESS_TERMINATE, false, pid) } {
            Ok(handle) => Owned(handle),
            Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => return Err(TerminateError::Gone),
            Err(error) if error.code() == ERROR_ACCESS_DENIED.to_hresult() => return Err(TerminateError::Denied),
            Err(_) => return Err(TerminateError::Failed),
        };
        // SAFETY: the handle has PROCESS_TERMINATE access.
        match unsafe { TerminateProcess(process.0, 1) } {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ERROR_ACCESS_DENIED.to_hresult() => Err(TerminateError::Denied),
            Err(_) => Err(TerminateError::Failed),
        }
    }

    fn alive(&self, pid: u32) -> bool {
        // SAFETY: opens a handle that `Owned` closes.
        match unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
            Ok(handle) => {
                let process = Owned(handle);
                // SAFETY: the handle has SYNCHRONIZE access; a zero timeout only polls.
                let waited = unsafe { WaitForSingleObject(process.0, 0) };
                waited == WAIT_TIMEOUT
            }
            Err(error) => error.code() != ERROR_INVALID_PARAMETER.to_hresult(),
        }
    }

    fn self_pid(&self) -> u32 {
        // SAFETY: no arguments.
        unsafe { GetCurrentProcessId() }
    }
}
