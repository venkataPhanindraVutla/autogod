//! Utilities: the Win32 clipboard (`CF_UNICODETEXT`) and WinRT toast notifications. Do Not Disturb
//! (Focus Assist) and the calendar have no public API, so they are not here.
//!
//! The clipboard text moves through `GlobalAlloc` memory and the reply JSON only, never argv or a
//! log. A copy that carries `ExcludeClipboardContentFromMonitorProcessing` (what password managers
//! set) is reported as concealed and its text is not read out.

use windows::core::HSTRING;
use windows::Data::Xml::Dom::XmlDocument;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardFormatNameW, GetClipboardOwner,
    IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
};
use windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

use super::{com, from_wide, pcwstr, wide};
use crate::apps::bundle_ok;
use crate::common::{Fail, Step};
use crate::utilities::{toast_xml, Clip, UtilBackend, CONCEALED_TYPES, TOAST_APP_ID, TOAST_APP_NAME};

const CF_TEXT: u32 = 1;
const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;
const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;

pub struct WinUtil;

/// Opens the clipboard, retrying briefly: another process may hold it for a few milliseconds.
fn open_clipboard() -> bool {
    for _ in 0..10 {
        // SAFETY: opens the clipboard for this thread; closed by `Clipboard::drop`.
        if unsafe { OpenClipboard(None) }.is_ok() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    false
}

struct Clipboard;

impl Clipboard {
    fn open() -> Option<Clipboard> {
        open_clipboard().then_some(Clipboard)
    }
}

impl Drop for Clipboard {
    fn drop(&mut self) {
        // SAFETY: the clipboard was opened by this thread.
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

fn format_name(format: u32) -> String {
    match format {
        CF_TEXT | CF_UNICODETEXT => "text/plain".to_string(),
        CF_HDROP => "files".to_string(),
        CF_DIB | CF_DIBV5 => "image/bmp".to_string(),
        f if f >= 0xC000 => {
            let mut name = [0u16; 128];
            // SAFETY: `name` is the output buffer.
            let length = unsafe { GetClipboardFormatNameW(f, &mut name) };
            if length > 0 {
                from_wide(&name)
            } else {
                format!("format-{f}")
            }
        }
        f => format!("format-{f}"),
    }
}

fn owner_name() -> String {
    // SAFETY: plain queries; the owner window may be gone, in which case the pid is 0.
    unsafe {
        let owner: HWND = GetClipboardOwner().unwrap_or_default();
        let mut pid = 0u32;
        GetWindowThreadProcessId(owner, Some(&mut pid));
        if pid == 0 {
            return String::new();
        }
        let name = super::process_name(pid).unwrap_or_default();
        if bundle_ok(&name) {
            name
        } else {
            String::new()
        }
    }
}

impl UtilBackend for WinUtil {
    fn read_clip(&mut self) -> Step<Clip> {
        let _clipboard = Clipboard::open().ok_or_else(|| Fail::denied("the clipboard is busy"))?;
        let mut types: Vec<String> = Vec::new();
        let mut format = 0u32;
        loop {
            // SAFETY: the clipboard is open.
            format = unsafe { EnumClipboardFormats(format) };
            if format == 0 {
                break;
            }
            let name = format_name(format);
            if !types.contains(&name) {
                types.push(name);
            }
        }
        let concealed = types.iter().any(|t| CONCEALED_TYPES.contains(&t.as_str()));
        let mut text = String::new();
        // SAFETY: the clipboard is open; the global memory is locked only while it is copied.
        if !concealed && unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) }.is_ok() {
            unsafe {
                if let Ok(data) = GetClipboardData(CF_UNICODETEXT) {
                    let memory = HGLOBAL(data.0);
                    let pointer = GlobalLock(memory) as *const u16;
                    if !pointer.is_null() {
                        let mut length = 0usize;
                        while *pointer.add(length) != 0 {
                            length += 1;
                        }
                        text = String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length));
                        let _ = GlobalUnlock(memory);
                    }
                }
            }
        }
        Ok(Clip { types, concealed, source: owner_name(), text })
    }

    fn write_clip(&mut self, text: &str) -> Step<()> {
        let units: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = units.len() * 2;
        let _clipboard = Clipboard::open().ok_or_else(|| Fail::denied("the clipboard is busy"))?;
        // SAFETY: allocates movable global memory, fills it, and hands ownership to the clipboard on success.
        unsafe {
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes).map_err(|_| Fail::unsupported("out of memory"))?;
            let pointer = GlobalLock(memory) as *mut u16;
            if pointer.is_null() {
                let _ = GlobalFree(Some(memory));
                return Err(Fail::unsupported("the clipboard text could not be prepared"));
            }
            std::ptr::copy_nonoverlapping(units.as_ptr(), pointer, units.len());
            let _ = GlobalUnlock(memory);
            if EmptyClipboard().is_err() {
                let _ = GlobalFree(Some(memory));
                return Err(Fail::denied("the clipboard refused the change"));
            }
            if SetClipboardData(CF_UNICODETEXT, Some(HANDLE(memory.0))).is_err() {
                let _ = GlobalFree(Some(memory));
                return Err(Fail::denied("the clipboard refused the change"));
            }
        }
        Ok(())
    }

    fn notify(&mut self, title: &str, body: &str) -> Step<()> {
        com();
        register_app_id();
        let post = || -> windows::core::Result<()> {
            let document = XmlDocument::new()?;
            document.LoadXml(&HSTRING::from(toast_xml(title, body)))?;
            let toast = ToastNotification::CreateToastNotification(&document)?;
            ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(TOAST_APP_ID))?.Show(&toast)
        };
        post().map_err(|_| Fail::unsupported("the notification could not be posted"))
    }

    fn focus_installed(&mut self) -> bool {
        false
    }

    fn focus_write(&mut self, _enabled: bool) -> Step<()> {
        Err(Fail::unsupported("Do Not Disturb (Focus Assist) has no public Windows API"))
    }

    fn focus_read(&mut self) -> Option<bool> {
        None
    }
}

/// An unpackaged app needs an AppUserModelID registered under `HKCU\Software\Classes\AppUserModelId`
/// before Windows shows its toasts. The key is per user and holds a display name only.
fn register_app_id() {
    let path = wide(&format!("Software\\Classes\\AppUserModelId\\{TOAST_APP_ID}"));
    let mut key = HKEY::default();
    // SAFETY: `path` is zero-terminated; `key` receives a handle closed below.
    let created = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            pcwstr(&path),
            None,
            None,
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut key,
            None,
        )
    };
    if created.0 != 0 {
        return;
    }
    let value = wide(TOAST_APP_NAME);
    // SAFETY: the byte view covers exactly the UTF-16 buffer including its terminator.
    unsafe {
        let bytes = std::slice::from_raw_parts(value.as_ptr().cast::<u8>(), value.len() * 2);
        let _ = RegSetValueExW(key, pcwstr(&wide("DisplayName")), None, REG_SZ, Some(bytes));
        let _ = RegCloseKey(key);
    }
}
