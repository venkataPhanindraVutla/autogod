//! The shell: the Start menu's apps folder (`shell:AppsFolder`, which lists desktop and Store apps),
//! `ShellExecuteExW`, `EnumWindows`, `SetWindowPos`, `SetForegroundWindow`, `PostMessageW(WM_CLOSE)`.
//!
//! A window's frame is the visible frame (`DWMWA_EXTENDED_FRAME_BOUNDS`); `SetWindowPos` takes the
//! outer rectangle that includes Windows 10 and 11's invisible resize borders, so the difference is
//! added when writing.

use std::ffi::c_void;
use std::sync::Arc;

use windows::core::{BOOL, PCWSTR};
use windows::Win32::Foundation::{HWND, LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::Com::{CoTaskMemFree, IBindCtx};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Shell::{
    BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, SHGetKnownFolderItem, ShellExecuteExW,
    KF_FLAG_DEFAULT, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, SIGDN_NORMALDISPLAY,
    SIGDN_PARENTRELATIVEPARSING,
};
use windows::Win32::UI::WindowsAndMessaging::{
    BringWindowToTop, EnumWindows, GetForegroundWindow, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextLengthW,
    GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, IsZoomed, PostMessageW, SetForegroundWindow,
    SetWindowPos, ShowWindow, GWL_EXSTYLE, GW_OWNER, SWP_NOACTIVATE, SWP_NOZORDER, SW_MAXIMIZE, SW_MINIMIZE,
    SW_RESTORE, SW_SHOWNORMAL, WM_CLOSE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

use super::{from_pwstr, pcwstr, wide};
use crate::apps::WinChange;
use crate::common::Fail;
use crate::host::ProcessApi;
use crate::winapps::{expand_frame, RawWindow, Shell, StartEntry};

pub struct Win32Shell {
    #[allow(dead_code)]
    procs: Arc<dyn ProcessApi>,
}

impl Win32Shell {
    pub fn new(procs: Arc<dyn ProcessApi>) -> Win32Shell {
        Win32Shell { procs }
    }
}

fn hwnd_of(id: u64) -> HWND {
    HWND(id as usize as *mut c_void)
}

fn id_of(hwnd: HWND) -> u64 {
    hwnd.0 as usize as u64
}

fn rect_of(rect: &RECT) -> (i64, i64, i64, i64) {
    (i64::from(rect.left), i64::from(rect.top), i64::from(rect.right - rect.left), i64::from(rect.bottom - rect.top))
}

/// The visible frame of a window, falling back to its outer rectangle.
fn visible_frame(hwnd: HWND) -> Option<RECT> {
    let mut frame = RECT::default();
    // SAFETY: the attribute is a RECT of the stated size.
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut frame as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .is_ok();
    if ok {
        return Some(frame);
    }
    let mut outer = RECT::default();
    // SAFETY: `outer` is a valid out pointer.
    unsafe { GetWindowRect(hwnd, &mut outer) }.ok().map(|_| outer)
}

/// (left, top, right, bottom) by which the outer rectangle extends past the visible frame.
fn border_delta(hwnd: HWND) -> (i32, i32, i32, i32) {
    let mut outer = RECT::default();
    // SAFETY: `outer` is a valid out pointer.
    if unsafe { GetWindowRect(hwnd, &mut outer) }.is_err() {
        return (0, 0, 0, 0);
    }
    match visible_frame(hwnd) {
        Some(frame) => {
            (frame.left - outer.left, frame.top - outer.top, outer.right - frame.right, outer.bottom - frame.bottom)
        }
        None => (0, 0, 0, 0),
    }
}

fn covers_monitor(hwnd: HWND, frame: &RECT) -> bool {
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    // SAFETY: `cbSize` is set.
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    // SAFETY: as above.
    if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
        return false;
    }
    let m = info.rcMonitor;
    frame.left <= m.left && frame.top <= m.top && frame.right >= m.right && frame.bottom >= m.bottom
}

unsafe extern "system" fn collect_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: `lparam` is the address of the Vec passed to EnumWindows below.
    let found = unsafe { &mut *(lparam.0 as *mut Vec<RawWindow>) };
    // SAFETY: plain window queries on a handle the system just gave us.
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() || GetWindowTextLengthW(hwnd) == 0 {
            return BOOL(1);
        }
        // Cloaked windows (other virtual desktops, suspended Store apps) are visible to Win32 but not to the user.
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4);
        if cloaked != 0 {
            return BOOL(1);
        }
        let style = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        let owned = GetWindow(hwnd, GW_OWNER).is_ok_and(|owner| !owner.is_invalid());
        if (style & WS_EX_TOOLWINDOW.0 != 0 && style & WS_EX_APPWINDOW.0 == 0) || owned {
            return BOOL(1);
        }
        let Some(frame) = visible_frame(hwnd) else { return BOOL(1) };
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        let (x, y, width, height) = rect_of(&frame);
        found.push(RawWindow {
            id: id_of(hwnd),
            pid,
            x,
            y,
            width,
            height,
            minimized: IsIconic(hwnd).as_bool(),
            maximized: IsZoomed(hwnd).as_bool(),
            fullscreen: covers_monitor(hwnd, &frame),
        });
    }
    BOOL(1)
}

impl Shell for Win32Shell {
    fn start_entries(&self) -> Vec<StartEntry> {
        super::com();
        let mut entries = Vec::new();
        // SAFETY: COM calls on live objects; every returned string is freed after copying.
        unsafe {
            let Ok(folder) = SHGetKnownFolderItem::<IShellItem>(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None) else {
                return entries;
            };
            let Ok(list) = folder.BindToHandler::<Option<&IBindCtx>, IEnumShellItems>(None, &BHID_EnumItems) else {
                return entries;
            };
            loop {
                let mut slot: [Option<IShellItem>; 1] = [None];
                let mut fetched = 0u32;
                if list.Next(&mut slot, Some(&mut fetched)).is_err() || fetched == 0 {
                    break;
                }
                let Some(item) = slot[0].take() else { break };
                let text = |kind| {
                    item.GetDisplayName(kind).ok().map(|name| {
                        let copy = from_pwstr(name);
                        CoTaskMemFree(Some(name.0 as *const c_void));
                        copy
                    })
                };
                if let (Some(name), Some(parsing)) = (text(SIGDN_NORMALDISPLAY), text(SIGDN_PARENTRELATIVEPARSING)) {
                    entries.push(StartEntry { name, parsing });
                }
            }
        }
        entries
    }

    fn launch(&self, parsing: &str) -> Result<(), Fail> {
        let target = wide(&format!("shell:AppsFolder\\{parsing}"));
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpFile: pcwstr(&target),
            lpVerb: PCWSTR::null(),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        // SAFETY: `target` is zero-terminated and outlives the call.
        unsafe { ShellExecuteExW(&mut info) }.map_err(|_| Fail::denied("the shell refused to start the application"))
    }

    fn windows(&self) -> Vec<RawWindow> {
        let mut found: Vec<RawWindow> = Vec::new();
        // SAFETY: the callback only touches the Vec behind `lparam`, which outlives the call.
        unsafe {
            let _ = EnumWindows(Some(collect_window), LPARAM(&mut found as *mut _ as isize));
        }
        found
    }

    fn foreground(&self) -> Option<u64> {
        // SAFETY: no arguments.
        let hwnd = unsafe { GetForegroundWindow() };
        (!hwnd.is_invalid()).then(|| id_of(hwnd))
    }

    fn close_window(&self, id: u64) -> bool {
        // SAFETY: posting WM_CLOSE to a window handle is harmless if the window is gone.
        unsafe { PostMessageW(Some(hwnd_of(id)), WM_CLOSE, WPARAM(0), LPARAM(0)) }.is_ok()
    }

    fn apply(&self, id: u64, change: &WinChange) -> bool {
        let hwnd = hwnd_of(id);
        // SAFETY: window calls on a handle that is checked first.
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return false;
            }
            let mut ok = true;
            if change.minimized == Some(true) {
                let _ = ShowWindow(hwnd, SW_MINIMIZE);
                return true;
            }
            if IsIconic(hwnd).as_bool() {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            }
            if change.maximized == Some(true) {
                if !IsZoomed(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_MAXIMIZE);
                }
            } else {
                if IsZoomed(hwnd).as_bool() {
                    let _ = ShowWindow(hwnd, SW_RESTORE);
                }
                if let Some((x, y, width, height)) = change.frame {
                    let (left, top, right, bottom) = expand_frame((x, y, width, height), border_delta(hwnd));
                    ok &= SetWindowPos(hwnd, None, left, top, right, bottom, SWP_NOZORDER | SWP_NOACTIVATE).is_ok();
                }
            }
            if change.focus {
                // Windows only lets the foreground thread hand focus on, so borrow its input queue briefly.
                let foreground = GetForegroundWindow();
                let their_thread = GetWindowThreadProcessId(foreground, None);
                let my_thread = GetCurrentThreadId();
                let attached = their_thread != 0
                    && their_thread != my_thread
                    && AttachThreadInput(my_thread, their_thread, true).as_bool();
                let _ = BringWindowToTop(hwnd);
                ok &= SetForegroundWindow(hwnd).as_bool();
                if attached {
                    let _ = AttachThreadInput(my_thread, their_thread, false);
                }
            }
            ok
        }
    }
}
