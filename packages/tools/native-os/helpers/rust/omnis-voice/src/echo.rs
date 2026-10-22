//! Echo cancellation is the platform's, not ours. We only choose the capture source that has it.
//!
//! - Windows: the default *communications* capture endpoint (the role Windows applies its
//!   communications processing to). cpal cannot set the WASAPI stream category, so this is best effort.
//! - Linux: the PulseAudio or PipeWire `echo-cancel` source when the module is loaded (found with
//!   `pactl list short sources`), selected through `PULSE_SOURCE`. Without it echo cancellation is off and
//!   push-to-talk is what keeps the helper from hearing itself; the helper reports
//!   `voice_processing_unavailable` once.

use crate::device::EchoNote;

pub const OFF: EchoNote = EchoNote { reason: "voice_processing_unavailable" };

/// The name of a source that is an echo-cancel source, from `pactl list short sources` output.
pub fn echo_cancel_source(pactl_short_sources: &str) -> Option<String> {
    pactl_short_sources
        .lines()
        .filter_map(|line| line.split_whitespace().nth(1))
        .find(|name| {
            let lower = name.to_ascii_lowercase();
            lower.contains("echo-cancel") || lower.contains("echocancel") || lower.contains("echo_cancel")
        })
        .map(str::to_string)
}

#[cfg(target_os = "linux")]
pub fn pick_input(host: &cpal::Host) -> (Option<cpal::Device>, Option<EchoNote>) {
    use cpal::traits::HostTrait;
    let listing = std::process::Command::new("pactl")
        .args(["list", "short", "sources"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    match echo_cancel_source(&listing) {
        Some(source) => {
            // Read by libpulse (through the ALSA pulse plugin) when the capture stream is opened.
            std::env::set_var("PULSE_SOURCE", source);
            (host.default_input_device(), None)
        }
        None => (host.default_input_device(), Some(OFF)),
    }
}

#[cfg(windows)]
pub fn pick_input(host: &cpal::Host) -> (Option<cpal::Device>, Option<EchoNote>) {
    use cpal::traits::{DeviceTrait, HostTrait};
    if let Some(name) = crate::native_windows::communications_capture_name() {
        if let Ok(mut devices) = host.input_devices() {
            if let Some(found) = devices.find(|d| d.name().map(|n| n == name).unwrap_or(false)) {
                return (Some(found), None);
            }
        }
    }
    (host.default_input_device(), Some(OFF))
}

#[cfg(not(any(target_os = "linux", windows)))]
pub fn pick_input(host: &cpal::Host) -> (Option<cpal::Device>, Option<EchoNote>) {
    use cpal::traits::HostTrait;
    (host.default_input_device(), Some(OFF))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_echo_cancel_source() {
        let listing = "0\talsa_input.pci\tmodule-alsa-card.c\ts16le 2ch 44100Hz\tRUNNING\n\
                       7\techo-cancel-source\tmodule-echo-cancel.c\ts16le 1ch 32000Hz\tIDLE\n";
        assert_eq!(echo_cancel_source(listing).as_deref(), Some("echo-cancel-source"));
        assert_eq!(echo_cancel_source("0\talsa_input.pci\tx\ty\tz\n"), None);
    }
}
