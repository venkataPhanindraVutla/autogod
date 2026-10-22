//! Screen capture with GDI: `BitBlt` from the screen device context for the desktop and for a
//! region (`CAPTUREBLT` includes layered windows), `PrintWindow` with `PW_RENDERFULLCONTENT` for one
//! window (it works while the window is covered, not while it is minimised). The process is made
//! per-monitor DPI aware first, so pixels are real pixels. PNG comes from the WinRT
//! `BitmapEncoder`. The clipboard gets a `CF_DIB` copy in `GlobalAlloc` memory, which outlives this
//! process. Windows.Graphics.Capture would add a yellow capture border and needs a D3D device; GDI
//! is the simpler path and is noted as a limit in the helper README (protected video is black).

use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapEncoder, BitmapPixelFormat};
use windows::Storage::Streams::{DataReader, InMemoryRandomAccessStream};
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, IsClipboardFormatAvailable, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, GetWindowRect, IsIconic, IsWindow, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

use super::com;
use crate::screen::{Area, Frame, ScreenBackend, ScreenError};

pub struct GdiScreen;

const PW_RENDERFULLCONTENT: u32 = 2;
const CF_DIB: u32 = 8;
/// A capture larger than this (about 400 megapixels of RGBA) is refused before memory is allocated.
const MAX_PIXELS: u64 = 100_000_000;

struct Screen(HDC);

impl Drop for Screen {
    fn drop(&mut self) {
        // SAFETY: the DC came from GetDC(None).
        unsafe {
            ReleaseDC(None, self.0);
        }
    }
}

struct Memory(HDC);

impl Drop for Memory {
    fn drop(&mut self) {
        // SAFETY: the DC came from CreateCompatibleDC.
        unsafe {
            let _ = DeleteDC(self.0);
        }
    }
}

struct Bitmap(HBITMAP);

impl Drop for Bitmap {
    fn drop(&mut self) {
        // SAFETY: the bitmap came from CreateCompatibleBitmap and is no longer selected.
        unsafe {
            let _ = DeleteObject(HGDIOBJ(self.0 .0));
        }
    }
}

fn unavailable(text: &str) -> ScreenError {
    ScreenError::Unavailable(text.to_string())
}

/// Copies the pixels of `bitmap` (selected out of any DC) as top-down BGRA.
fn read_pixels(dc: HDC, bitmap: &Bitmap, width: u32, height: u32) -> Result<Frame, ScreenError> {
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width as i32,
            biHeight: -(height as i32), // negative: rows run top to bottom
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bgra = vec![0u8; width as usize * height as usize * 4];
    // SAFETY: `bgra` holds `height` rows of `width` 4-byte pixels, as the header says.
    let rows = unsafe { GetDIBits(dc, bitmap.0, 0, height, Some(bgra.as_mut_ptr().cast()), &mut info, DIB_RGB_COLORS) };
    if rows == 0 {
        return Err(unavailable("the screen pixels could not be read"));
    }
    Ok(Frame { width, height, bgra })
}

fn check_size(width: u32, height: u32) -> Result<(), ScreenError> {
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(ScreenError::Rejected("the capture area is empty or too large".to_string()));
    }
    Ok(())
}

fn blit(source_x: i32, source_y: i32, width: u32, height: u32) -> Result<Frame, ScreenError> {
    check_size(width, height)?;
    // SAFETY: standard GDI sequence; every object is released by its guard, in reverse order of creation.
    unsafe {
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err(unavailable("the screen could not be opened"));
        }
        let screen = Screen(screen);
        let memory = CreateCompatibleDC(Some(screen.0));
        if memory.is_invalid() {
            return Err(unavailable("a drawing surface could not be created"));
        }
        let memory = Memory(memory);
        let bitmap = Bitmap(CreateCompatibleBitmap(screen.0, width as i32, height as i32));
        if bitmap.0.is_invalid() {
            return Err(unavailable("a drawing surface could not be created"));
        }
        let previous = SelectObject(memory.0, HGDIOBJ(bitmap.0 .0));
        let copied = BitBlt(
            memory.0,
            0,
            0,
            width as i32,
            height as i32,
            Some(screen.0),
            source_x,
            source_y,
            SRCCOPY | CAPTUREBLT,
        );
        SelectObject(memory.0, previous);
        copied.map_err(|_| unavailable("the screen could not be copied"))?;
        read_pixels(memory.0, &bitmap, width, height)
    }
}

fn print_window(id: u64) -> Result<Frame, ScreenError> {
    let hwnd = HWND(id as usize as *mut std::ffi::c_void);
    // SAFETY: plain window queries on a handle that may have gone away.
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err(ScreenError::Rejected("the window does not exist".to_string()));
        }
        if IsIconic(hwnd).as_bool() {
            return Err(ScreenError::Rejected("the window is minimised: restore it first".to_string()));
        }
        let mut rect = RECT::default();
        GetWindowRect(hwnd, &mut rect)
            .map_err(|_| ScreenError::Rejected("the window size could not be read".to_string()))?;
        let (width, height) = ((rect.right - rect.left).max(0) as u32, (rect.bottom - rect.top).max(0) as u32);
        check_size(width, height)?;
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err(unavailable("the screen could not be opened"));
        }
        let screen = Screen(screen);
        let memory = CreateCompatibleDC(Some(screen.0));
        if memory.is_invalid() {
            return Err(unavailable("a drawing surface could not be created"));
        }
        let memory = Memory(memory);
        let bitmap = Bitmap(CreateCompatibleBitmap(screen.0, width as i32, height as i32));
        if bitmap.0.is_invalid() {
            return Err(unavailable("a drawing surface could not be created"));
        }
        let previous = SelectObject(memory.0, HGDIOBJ(bitmap.0 .0));
        let drawn = PrintWindow(hwnd, memory.0, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT));
        SelectObject(memory.0, previous);
        if !drawn.as_bool() {
            return Err(ScreenError::Rejected("the window did not draw itself for the capture".to_string()));
        }
        read_pixels(memory.0, &bitmap, width, height)
    }
}

impl ScreenBackend for GdiScreen {
    fn grab(&self, area: Area) -> Result<Frame, ScreenError> {
        com();
        // SAFETY: process-wide setting; it may already be set, which is fine.
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        // SAFETY: plain metric queries.
        let (left, top, width, height) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        match area {
            Area::Full => blit(left, top, width.max(0) as u32, height.max(0) as u32),
            Area::Region { x, y, width: w, height: h } => {
                if i64::from(x) + i64::from(w) > i64::from(width) || i64::from(y) + i64::from(h) > i64::from(height) {
                    return Err(ScreenError::Rejected("the region is outside the screen".to_string()));
                }
                blit(left + x, top + y, w, h)
            }
            Area::Window(id) => print_window(id),
        }
    }

    fn encode_png(&self, frame: &Frame) -> Result<Vec<u8>, ScreenError> {
        com();
        let encode = || -> windows::core::Result<Vec<u8>> {
            let stream = InMemoryRandomAccessStream::new()?;
            let encoder = BitmapEncoder::CreateAsync(BitmapEncoder::PngEncoderId()?, &stream)?.join()?;
            encoder.SetPixelData(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Ignore,
                frame.width,
                frame.height,
                96.0,
                96.0,
                &frame.bgra,
            )?;
            encoder.FlushAsync()?.join()?;
            let size = stream.Size()? as u32;
            let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
            reader.LoadAsync(size)?.join()?;
            let mut png = vec![0u8; size as usize];
            reader.ReadBytes(&mut png)?;
            Ok(png)
        };
        encode().map_err(|_| unavailable("the image could not be encoded as a PNG"))
    }

    fn set_clipboard_dib(&self, dib: &[u8]) -> Result<(), ScreenError> {
        let mut opened = false;
        for _ in 0..10 {
            // SAFETY: opens the clipboard for this thread; closed below.
            if unsafe { OpenClipboard(None) }.is_ok() {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !opened {
            return Err(ScreenError::Denied("the clipboard is busy".to_string()));
        }
        // SAFETY: allocates movable global memory, fills it, and hands ownership to the clipboard on success.
        let result = unsafe {
            (|| {
                let memory = GlobalAlloc(GMEM_MOVEABLE, dib.len()).map_err(|_| unavailable("out of memory"))?;
                let pointer = GlobalLock(memory) as *mut u8;
                if pointer.is_null() {
                    let _ = GlobalFree(Some(memory));
                    return Err(unavailable("the image could not be prepared for the clipboard"));
                }
                std::ptr::copy_nonoverlapping(dib.as_ptr(), pointer, dib.len());
                let _ = GlobalUnlock(memory);
                if EmptyClipboard().is_err() {
                    let _ = GlobalFree(Some(memory));
                    return Err(ScreenError::Denied("the clipboard refused the change".to_string()));
                }
                if SetClipboardData(CF_DIB, Some(HANDLE(HGLOBAL(memory.0).0))).is_err() {
                    let _ = GlobalFree(Some(memory));
                    return Err(ScreenError::Denied("the clipboard refused the change".to_string()));
                }
                Ok(())
            })()
        };
        // SAFETY: the clipboard was opened above.
        unsafe {
            let _ = CloseClipboard();
        }
        result
    }

    fn clipboard_has_image(&self) -> bool {
        // SAFETY: a plain format query.
        unsafe { IsClipboardFormatAvailable(CF_DIB) }.is_ok()
    }
}
