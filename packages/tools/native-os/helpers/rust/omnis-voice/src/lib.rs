//! `omnis-voice-helper` for Windows and Linux (T-420): the ADR-0009 appendix A protocol over stdio with
//! cpal for capture and playback, the system voice for neutral segments, and the speech sidecar for
//! listening and persona voices. The macOS helper (Swift) speaks the same protocol; see `README.md`.

pub mod core;
pub mod device;
pub mod echo;
pub mod fake_sidecar;
pub mod input;
pub mod modes;
pub mod native;
#[cfg(target_os = "linux")]
pub mod native_linux;
#[cfg(windows)]
pub mod native_windows;
pub mod pcm;
pub mod playq;
pub mod proto;
pub mod sidecar;
