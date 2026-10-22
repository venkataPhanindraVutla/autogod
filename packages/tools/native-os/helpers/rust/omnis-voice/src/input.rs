//! Where microphone samples come from: the real device through cpal, or a fixture WAV in fake mode.
//! Both deliver mono 16 kHz `f32` blocks and their RMS level to `handler`, on a thread of their own.

use crate::device::{self, MicHandle};
use crate::pcm::{parse_wav, rms, PcmBlock, STT_RATE};
use crate::proto::CommandError;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub type Handler = Box<dyn FnMut(&[f32], f32) + Send>;

pub trait AudioInput: Send {
    /// Starts delivering samples. `Ok(Some(code))` means it runs but with a limitation to report
    /// (for example `voice_processing_unavailable`: no echo cancellation).
    fn start(&mut self, handler: Handler) -> Result<Option<&'static str>, CommandError>;
    fn stop(&mut self);
}

pub struct MicInput {
    handle: Option<MicHandle>,
}

impl MicInput {
    pub fn new() -> Self {
        MicInput { handle: None }
    }
}

impl Default for MicInput {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioInput for MicInput {
    fn start(&mut self, handler: Handler) -> Result<Option<&'static str>, CommandError> {
        self.stop();
        let (handle, note) = device::open_input(handler)
            .map_err(|_| CommandError { code: "no_input_device", message: "no audio input is available" })?;
        self.handle = Some(handle);
        Ok(note.map(|n| n.reason))
    }

    fn stop(&mut self) {
        if let Some(handle) = self.handle.take() {
            handle.stop();
        }
    }
}

/// Fixture input: the WAV named by `OMNIS_VOICE_FAKE_INPUT`, delivered in 100 ms slices as fast as it
/// is consumed (like the macOS helper's).
pub struct FileInput {
    path: String,
    cancelled: Arc<AtomicBool>,
}

impl FileInput {
    pub fn new(path: String) -> Self {
        FileInput { path, cancelled: Arc::new(AtomicBool::new(false)) }
    }
}

pub fn read_fixture(path: &str) -> Result<PcmBlock, CommandError> {
    let err = CommandError { code: "no_input_device", message: "the fixture input could not be opened" };
    let bytes = std::fs::read(path).map_err(|_| err.clone())?;
    let wav = parse_wav(&bytes).map_err(|_| err)?;
    Ok(wav.mono().resampled(STT_RATE))
}

impl AudioInput for FileInput {
    fn start(&mut self, mut handler: Handler) -> Result<Option<&'static str>, CommandError> {
        let block = read_fixture(&self.path)?;
        self.cancelled.store(true, Ordering::SeqCst);
        let cancelled = Arc::new(AtomicBool::new(false));
        self.cancelled = cancelled.clone();
        std::thread::spawn(move || {
            for slice in block.samples.chunks(1600) {
                if cancelled.load(Ordering::SeqCst) {
                    return;
                }
                handler(slice, rms(slice));
            }
        });
        Ok(None)
    }

    fn stop(&mut self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }
}
