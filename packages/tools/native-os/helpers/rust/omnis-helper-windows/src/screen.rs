//! `screen.capture` (T-401): the desktop, one window or a region, to a PNG file or the clipboard,
//! for `media.screen.capture`. This module validates the request, builds the DIB for the clipboard
//! and writes the file; grabbing pixels and PNG encoding sit behind `ScreenBackend`
//! (`sys/screen.rs`: GDI `BitBlt` for the desktop and a region, `PrintWindow` for one window,
//! WinRT `BitmapEncoder` for PNG). Windows has no screen-recording permission, so there is nothing to
//! probe first. Region coordinates are pixels from the top-left corner of the virtual screen (all
//! monitors together); `window_id` is a window handle from `windows.list`.
//!
//! The file path is written by this process and nowhere else: it must be absolute, end in `.png`,
//! and sit in a folder that already exists. The caller has confined it to its granted roots.

use std::io::Write;
use std::path::Path;

use omnis_helper_proto::{Call, ErrorCode, ToolResult};
use serde_json::json;

use crate::common::{schema, PLAN_REASON};
use crate::search::is_windows_absolute;

pub const METHODS: &[&str] = &["screen.capture"];

const MAX_SIDE: i64 = 20_000;
const FILE_REASON: &str = "the caller journals the output file";
const CLIPBOARD_REASON: &str = "the previous clipboard contents are not kept";

/// Pixels as the screen holds them: 4 bytes per pixel, blue first, rows top to bottom.
#[derive(Clone, Debug, PartialEq)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Area {
    Full,
    Region { x: i32, y: i32, width: u32, height: u32 },
    Window(u64),
}

#[derive(Debug, PartialEq)]
pub enum ScreenError {
    Unavailable(String),
    Denied(String),
    /// The window or region cannot be captured (gone, minimised, off screen).
    Rejected(String),
}

pub trait ScreenBackend: Send + Sync {
    fn grab(&self, area: Area) -> Result<Frame, ScreenError>;
    fn encode_png(&self, frame: &Frame) -> Result<Vec<u8>, ScreenError>;
    /// Replaces the clipboard with a `CF_DIB` image.
    fn set_clipboard_dib(&self, dib: &[u8]) -> Result<(), ScreenError>;
    fn clipboard_has_image(&self) -> bool;
}

/// `BITMAPINFOHEADER` plus bottom-up 32-bit rows: what `CF_DIB` holds. The alpha byte is forced to
/// opaque: GDI leaves it zero, and some clipboard readers then paste a transparent picture.
pub fn build_dib(frame: &Frame) -> Vec<u8> {
    let (w, h) = (frame.width as usize, frame.height as usize);
    let stride = w * 4;
    let mut out = Vec::with_capacity(40 + stride * h);
    out.extend_from_slice(&40u32.to_le_bytes()); // biSize
    out.extend_from_slice(&(frame.width as i32).to_le_bytes());
    out.extend_from_slice(&(frame.height as i32).to_le_bytes()); // positive: bottom-up
    out.extend_from_slice(&1u16.to_le_bytes()); // planes
    out.extend_from_slice(&32u16.to_le_bytes()); // bit count
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    out.extend_from_slice(&((stride * h) as u32).to_le_bytes());
    out.extend_from_slice(&[0u8; 16]); // pixels per metre, colours used, important
    for row in (0..h).rev() {
        let start = row * stride;
        for pixel in frame.bgra[start..start + stride].chunks_exact(4) {
            out.extend_from_slice(&[pixel[0], pixel[1], pixel[2], 0xFF]);
        }
    }
    out
}

fn fail(error: ScreenError, dry: bool) -> ToolResult {
    match error {
        ScreenError::Denied(why) => ToolResult::denied(dry, why),
        ScreenError::Unavailable(why) | ScreenError::Rejected(why) => ToolResult::unsupported(dry, why),
    }
}

struct Request {
    area: Area,
    dest: Option<String>,
}

/// A drive or UNC path on Windows. Other hosts only ever run this in tests, where a temp dir is the destination.
fn absolute(path: &str) -> bool {
    if cfg!(windows) {
        is_windows_absolute(path)
    } else {
        Path::new(path).is_absolute() || is_windows_absolute(path)
    }
}

fn side(call: &Call, key: &str) -> Option<i64> {
    call.params.int(key).filter(|n| (1..=MAX_SIDE).contains(n))
}

fn parse(call: &Call) -> Option<Request> {
    let area = match call.params.str("mode")? {
        "full" => {
            if ["window_id", "x", "y", "width", "height"].iter().any(|k| call.params.has(k)) {
                return None;
            }
            Area::Full
        }
        "window" => {
            if ["x", "y", "width", "height"].iter().any(|k| call.params.has(k)) {
                return None;
            }
            Area::Window(call.params.int("window_id").filter(|n| (1..=i64::from(i32::MAX)).contains(n))? as u64)
        }
        "region" => {
            if call.params.has("window_id") {
                return None;
            }
            let x = call.params.int("x").filter(|n| (0..=MAX_SIDE).contains(n))?;
            let y = call.params.int("y").filter(|n| (0..=MAX_SIDE).contains(n))?;
            Area::Region {
                x: x as i32,
                y: y as i32,
                width: side(call, "width")? as u32,
                height: side(call, "height")? as u32,
            }
        }
        _ => return None,
    };
    let dest = match call.params.str("target")? {
        "clipboard" => {
            if call.params.has("dest") {
                return None;
            }
            None
        }
        "file" => {
            let dest = call.params.str("dest")?;
            let path = Path::new(dest);
            let png = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("png"));
            if !absolute(dest) || !png || dest.len() > 1024 || dest.chars().any(char::is_control) {
                return None;
            }
            Some(dest.to_string())
        }
        _ => return None,
    };
    Some(Request { area, dest })
}

pub fn handle(backend: &dyn ScreenBackend, call: &Call) -> ToolResult {
    let dry = call.dry_run;
    if call.method != "screen.capture" {
        return ToolResult::unsupported(dry, "the helper does not implement that method");
    }
    let Some(request) = parse(call) else { return schema(dry) };
    if let Some(dest) = &request.dest {
        // The folder must exist: this method never creates directories.
        let parent_exists = Path::new(dest).parent().is_some_and(Path::is_dir);
        if !parent_exists {
            return ToolResult::unsupported(dry, "the folder for the capture does not exist");
        }
    }
    let target = if request.dest.is_some() { "file" } else { "clipboard" };
    if dry {
        return ToolResult::ok(
            true,
            json!({"target": target}),
            json!({"target": target, "planned": "capture"}),
            PLAN_REASON,
        );
    }
    let frame = match backend.grab(request.area) {
        Ok(frame)
            if frame.width > 0
                && frame.height > 0
                && frame.bgra.len() == frame.width as usize * frame.height as usize * 4 =>
        {
            frame
        }
        Ok(_) => return ToolResult::unsupported(false, "the capture returned no usable image"),
        Err(error) => return fail(error, false),
    };
    let size = json!({"width": frame.width, "height": frame.height});
    let Some(dest) = request.dest else {
        if let Err(error) = backend.set_clipboard_dib(&build_dib(&frame)) {
            return fail(error, false);
        }
        if !backend.clipboard_has_image() {
            return ToolResult::fail(false, ErrorCode::Partial, "the clipboard did not take the image");
        }
        return ToolResult::ok(
            false,
            json!({"target": "clipboard"}),
            json!({"target": "clipboard", "width": frame.width, "height": frame.height, "clipboard_has_image": true}),
            CLIPBOARD_REASON,
        );
    };
    let png = match backend.encode_png(&frame) {
        Ok(png) if png.starts_with(&[0x89, b'P', b'N', b'G']) => png,
        Ok(_) => return ToolResult::unsupported(false, "the image encoder did not produce a PNG"),
        Err(error) => return fail(error, false),
    };
    let existed = Path::new(&dest).exists();
    let written = std::fs::File::create(&dest).and_then(|mut file| file.write_all(&png).and_then(|()| file.flush()));
    if let Err(error) = written {
        let denied = error.kind() == std::io::ErrorKind::PermissionDenied;
        return if denied {
            ToolResult::denied(false, "the file could not be written")
        } else {
            ToolResult::unsupported(false, "the file could not be written")
        };
    }
    let on_disk = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    if on_disk != png.len() as u64 {
        return ToolResult::fail(false, ErrorCode::Partial, "the file on disk does not match the image")
            .with_before(json!({"target": "file", "output_exists": existed}));
    }
    let mut after = size;
    after["target"] = json!("file");
    after["bytes"] = json!(on_disk);
    ToolResult::ok(false, json!({"target": "file", "output_exists": existed}), after, FILE_REASON)
}
