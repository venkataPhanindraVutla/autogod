//! The live Windows backends. This tree compiles on Windows only (`#[cfg(windows)]` in `lib.rs`) and
//! is compile-checked from other hosts with `cargo check --target x86_64-pc-windows-msvc`. It is
//! deliberately thin: every decision (clamping, read-back, error mapping, shapes) is made in the
//! group modules above the traits, which are tested with fakes.
//!
//! Rules for code in here:
//! - COM is initialised multithreaded, once per thread, by `com()`; never hold a COM object across calls.
//! - An OS error code never reaches a result; the group module turns a failure into a fixed phrase.
//! - A secret is only ever a function argument; it is not formatted into a string that is logged.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use omnis_helper_proto::ProcessEnv;
use windows::core::{PCWSTR, PWSTR};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use crate::host::Host;

pub mod audio;
pub mod connectivity;
pub mod cred;
pub mod display;
pub mod envuser;
pub mod media;
pub mod openurl;
pub mod power;
pub mod privacy;
pub mod procs;
pub mod registry;
pub mod screen;
pub mod search;
pub mod shell;
pub mod util;

/// Multithreaded COM for the calling thread. `S_FALSE` (already initialised) and a mode conflict
/// are both fine: the thread already has a COM apartment, which is all the callers need.
pub fn com() {
    // SAFETY: plain FFI call with no pointers.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

/// UTF-16 with the terminating zero, for `PCWSTR` arguments. Keep the vector alive for the call.
pub fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn pcwstr(buffer: &[u16]) -> PCWSTR {
    PCWSTR(buffer.as_ptr())
}

/// A zero-terminated UTF-16 buffer to a `String` (lossy), stopping at the first zero.
pub fn from_wide(buffer: &[u16]) -> String {
    let end = buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len());
    String::from_utf16_lossy(&buffer[..end])
}

/// A `PWSTR` returned by an API (and freed by the caller) to a `String`.
///
/// # Safety
/// `text` must be null or point at a zero-terminated UTF-16 string.
pub unsafe fn from_pwstr(text: PWSTR) -> String {
    if text.is_null() {
        return String::new();
    }
    // SAFETY: the caller guarantees a zero-terminated string.
    unsafe { text.to_string().unwrap_or_default() }
}

/// The image name (without `.exe`) of a process, for labelling audio sessions and clipboard owners.
pub fn process_name(pid: u32) -> Option<String> {
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: opens and closes a handle; the path buffer and size describe each other.
    unsafe {
        let process = procs::Owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?);
        let mut path = [0u16; 1024];
        let mut size = path.len() as u32;
        QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut size).ok()?;
        Some(crate::winapps::stem(&from_wide(&path)))
    }
}

/// The live backends of the T-401 groups (search, user environment, screen capture, media sessions).
pub fn extras() -> crate::extras::Extras {
    crate::extras::Extras {
        search: Arc::new(search::WindowsSearch),
        env_user: Arc::new(envuser::UserEnvironment),
        screen: Arc::new(screen::GdiScreen),
        media: Arc::new(media::Smtc),
    }
}

pub fn system_host() -> Host {
    com();
    let procs = Arc::new(procs::Procs);
    let shell = Arc::new(shell::Win32Shell::new(procs.clone()));
    let wait = Duration::from_secs(5);
    Host {
        env: Arc::new(ProcessEnv),
        audio: Mutex::new(Box::new(audio::WinAudio)),
        display: Mutex::new(Box::new(display::WinDisplay::default())),
        conn: Mutex::new(Box::new(connectivity::WinConn::default())),
        apps: Mutex::new(Box::new(crate::winapps::LiveApps { shell, procs: procs.clone(), wait })),
        util: Mutex::new(Box::new(util::WinUtil)),
        secrets: Arc::new(cred::CredentialManager),
        privacy: Arc::new(privacy::ConsentStore),
        procs,
        power: Arc::new(power::WinPower),
        registry: Arc::new(registry::UserRegistry),
        urls: Arc::new(openurl::ShellUrls),
        settle: Duration::from_millis(150),
        sample: Duration::from_millis(250),
        wait,
    }
}
