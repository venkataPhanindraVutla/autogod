//! Windows syscalls for the watchdog: the Toolhelp32 process table and the named halt event.
//! Compile-checked from macOS (`cargo check --target x86_64-pc-windows-msvc`); the logic above them is
//! tested through `ProcessTable`.
use crate::{ProcEntry, ProcessTable};
use std::io;
use std::os::windows::ffi::OsStrExt;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_TERMINATE,
};

pub struct SystemProcessTable;

impl ProcessTable for SystemProcessTable {
    fn snapshot(&self) -> io::Result<Vec<ProcEntry>> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            let mut rows = Vec::new();
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snap, &mut entry) != 0;
            while more {
                rows.push(ProcEntry {
                    pid: entry.th32ProcessID,
                    parent: entry.th32ParentProcessID,
                });
                more = Process32NextW(snap, &mut entry) != 0;
            }
            CloseHandle(snap);
            Ok(rows)
        }
    }

    fn terminate(&self, pid: u32) -> io::Result<()> {
        unsafe {
            let process = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                return Err(io::Error::last_os_error());
            }
            let ok = TerminateProcess(process, 1) != 0;
            let error = io::Error::last_os_error();
            CloseHandle(process);
            if ok {
                Ok(())
            } else {
                Err(error)
            }
        }
    }
}

/// The shell sets this event; the watchdog waits on it. Both sides create-or-open it by name, so the
/// order they start in does not matter. Auto-reset: one `SetEvent` wakes one wait.
pub struct HaltEvent(HANDLE);

unsafe impl Send for HaltEvent {}
unsafe impl Sync for HaltEvent {}

impl HaltEvent {
    pub fn open(name: &str) -> io::Result<HaltEvent> {
        let wide: Vec<u16> = std::ffi::OsStr::new(name)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, wide.as_ptr()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(HaltEvent(handle))
    }

    /// True when the event was set within `millis`.
    pub fn wait(&self, millis: u32) -> bool {
        unsafe { WaitForSingleObject(self.0, millis) == WAIT_OBJECT_0 }
    }
}

impl Drop for HaltEvent {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
