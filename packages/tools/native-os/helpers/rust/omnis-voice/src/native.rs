//! The system voice, behind one trait so the speaker does not care which OS it is on.
//!
//! - Windows: `Windows.Media.SpeechSynthesis` (OneCore voices); PCM comes back and goes through the queue.
//! - Linux: speech-dispatcher over its SSIP socket; the daemon plays the audio, we get begin and end events.
//! - Fake (`OMNIS_VOICE_FAKE=1`): a tone whose length follows the text.
//!
//! Neutral segments always end up here and never in the sidecar.

use crate::pcm::PcmBlock;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub enum NativeEvent {
    /// The voice began playing by itself (speech-dispatcher). PCM voices never send this; their first block does.
    Started,
    Block(PcmBlock),
    Done,
    /// The system voice could not speak. The code is reported in an `error` event.
    Failed(&'static str),
}

pub type Report = Arc<dyn Fn(NativeEvent) + Send + Sync>;

pub struct NativeJob {
    pub text: String,
    pub voice: String,
    pub speed: f64,
    pub report: Report,
}

pub trait NativeSynth: Send + Sync {
    fn speak(&self, job: NativeJob);
    /// Stops what is being said and silences every job in flight (their events are dropped).
    fn cancel_all(&self);
    fn voices(&self) -> Vec<Value>;
}

/// The locale as a BCP-47 tag: `OMNIS_VOICE_LOCALE`, else `LC_ALL`/`LANG` (`en_US.UTF-8` is `en-US`).
pub fn preferred_locale() -> String {
    for key in ["OMNIS_VOICE_LOCALE", "LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(value) = std::env::var(key) {
            let tag = value.split(['.', '@']).next().unwrap_or("").replace('_', "-");
            if !tag.is_empty() && tag != "C" && tag != "POSIX" {
                return tag;
            }
        }
    }
    "en-US".into()
}

/// A system with no voice: every neutral segment reports `native_tts_unavailable`.
pub struct UnavailableSynth;

impl NativeSynth for UnavailableSynth {
    fn speak(&self, job: NativeJob) {
        (job.report)(NativeEvent::Failed("native_tts_unavailable"));
    }
    fn cancel_all(&self) {}
    fn voices(&self) -> Vec<Value> {
        Vec::new()
    }
}

/// Fake native voice: a tone whose length follows the text, in 100 ms blocks, first block after `first_ms`.
/// Faster than real time, like the real ones.
pub struct FakeSynth {
    first_ms: u64,
    generation: Arc<AtomicU64>,
}

impl FakeSynth {
    pub fn new(first_ms: u64) -> Self {
        FakeSynth { first_ms, generation: Arc::new(AtomicU64::new(0)) }
    }
}

impl NativeSynth for FakeSynth {
    fn speak(&self, job: NativeJob) {
        let mine = self.generation.load(Ordering::SeqCst);
        let generation = self.generation.clone();
        let first = self.first_ms;
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(first));
            if generation.load(Ordering::SeqCst) != mine {
                return;
            }
            let rate = 22050.0;
            let seconds = (0.04 * job.text.chars().count() as f64).max(0.2) / job.speed;
            let total = (seconds * rate) as usize;
            let block = (rate / 10.0) as usize;
            let mut offset = 0;
            while offset < total {
                let n = block.min(total - offset);
                let samples = (0..n).map(|i| 0.1 * ((offset + i) as f32 * 0.05).sin()).collect();
                (job.report)(NativeEvent::Block(PcmBlock { samples, rate }));
                offset += n;
            }
            (job.report)(NativeEvent::Done);
        });
    }

    fn cancel_all(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn voices(&self) -> Vec<Value> {
        vec![
            json!({"id": "fake.voice.alpha", "name": "Alpha", "language": "en-US", "quality": "enhanced"}),
            json!({"id": "fake.voice.beta", "name": "Beta", "language": "en-GB", "quality": "default"}),
        ]
    }
}

/// The real system voice of this OS.
pub fn system_synth() -> Arc<dyn NativeSynth> {
    #[cfg(target_os = "linux")]
    return Arc::new(crate::native_linux::SpeechDispatcher::new());
    #[cfg(windows)]
    return Arc::new(crate::native_windows::OneCoreSynth::new());
    #[cfg(not(any(target_os = "linux", windows)))]
    return Arc::new(UnavailableSynth);
}
