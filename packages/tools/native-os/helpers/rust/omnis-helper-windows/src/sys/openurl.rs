//! `ShellExecuteExW` on a validated URL: the default handler for zoommtg, msteams and https.

use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

use super::{pcwstr, wide};
use crate::openurl::UrlOpener;

pub struct ShellUrls;

impl UrlOpener for ShellUrls {
    fn open(&self, url: &str) -> Result<(), String> {
        let target = wide(url);
        let verb = wide("open");
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: pcwstr(&verb),
            lpFile: pcwstr(&target),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        // SAFETY: `target` and `verb` are zero-terminated and outlive the call.
        unsafe { ShellExecuteExW(&mut info) }.map_err(|_| "shell".to_string())
    }
}
