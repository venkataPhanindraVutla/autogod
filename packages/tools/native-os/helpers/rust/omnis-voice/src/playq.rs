//! The one ordered playback queue. A device callback (cpal) or the fake driver pulls samples from it;
//! `flush` empties it under the same lock, so audio stops within one device buffer.

use crate::pcm::PcmBlock;
use crate::proto::Output;
use serde_json::json;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Native TTS (about 22 kHz) and sidecar audio (24 kHz) share one mono stream at this rate when no
/// device dictates another.
pub const SINK_RATE: u32 = 24000;

pub type PlayedFn = Arc<dyn Fn(u64) + Send + Sync>;

/// Everything the speaker needs from a playback device.
pub trait AudioSink: Send + Sync {
    /// Queues a block; `token` comes back through the played callback when its last sample was handed
    /// to the device. A flush drops queued blocks without reporting them.
    fn enqueue(&self, block: PcmBlock, tag: String, token: u64);
    /// Drops everything queued and playing, immediately.
    fn flush(&self);
    fn set_volume(&self, volume: f32);
}

struct Item {
    samples: Vec<f32>,
    position: usize,
    original: usize,
    token: u64,
    tag: String,
}

pub struct Finished {
    pub token: u64,
    pub tag: String,
    pub samples: usize,
}

struct State {
    items: VecDeque<Item>,
    volume: f32,
}

pub struct PlayQueue {
    state: Mutex<State>,
    rate: AtomicU32,
    played: PlayedFn,
}

impl PlayQueue {
    pub fn new(rate: u32, played: PlayedFn) -> Arc<PlayQueue> {
        Arc::new(PlayQueue {
            state: Mutex::new(State { items: VecDeque::new(), volume: 1.0 }),
            rate: AtomicU32::new(rate),
            played,
        })
    }

    pub fn set_rate(&self, rate: u32) {
        self.rate.store(rate, Ordering::SeqCst);
    }

    pub fn rate(&self) -> u32 {
        self.rate.load(Ordering::SeqCst)
    }

    /// Fills `out` with mono samples (silence when empty) and returns the blocks that finished.
    pub fn pull(&self, out: &mut [f32]) -> Vec<Finished> {
        let mut finished = Vec::new();
        let Ok(mut state) = self.state.lock() else {
            out.fill(0.0);
            return finished;
        };
        let volume = state.volume;
        let mut filled = 0;
        while filled < out.len() {
            let Some(item) = state.items.front_mut() else { break };
            let take = (item.samples.len() - item.position).min(out.len() - filled);
            for (dst, src) in
                out[filled..filled + take].iter_mut().zip(&item.samples[item.position..item.position + take])
            {
                *dst = src * volume;
            }
            item.position += take;
            filled += take;
            if item.position >= item.samples.len() {
                if let Some(done) = state.items.pop_front() {
                    finished.push(Finished { token: done.token, tag: done.tag, samples: done.original });
                }
            }
        }
        out[filled..].fill(0.0);
        finished
    }

    pub fn notify_played(&self, token: u64) {
        (self.played)(token);
    }

    pub fn pending(&self) -> usize {
        self.state.lock().map(|s| s.items.len()).unwrap_or(0)
    }
}

/// A sink over a `PlayQueue`. The device side (cpal or the fake driver) is started separately.
pub struct QueueSink {
    pub queue: Arc<PlayQueue>,
}

impl AudioSink for QueueSink {
    fn enqueue(&self, block: PcmBlock, tag: String, token: u64) {
        let original = block.samples.len();
        let target = self.queue.rate() as f64;
        let samples =
            if (block.rate - target).abs() < f64::EPSILON { block.samples } else { block.resampled(target).samples };
        if samples.is_empty() {
            (self.queue.played)(token);
            return;
        }
        if let Ok(mut state) = self.queue.state.lock() {
            state.items.push_back(Item { samples, position: 0, original, token, tag });
        }
    }

    fn flush(&self) {
        if let Ok(mut state) = self.queue.state.lock() {
            state.items.clear();
        }
    }

    fn set_volume(&self, volume: f32) {
        if let Ok(mut state) = self.queue.state.lock() {
            state.volume = volume;
        }
    }
}

/// The fake device (`OMNIS_VOICE_FAKE=1`): a thread that consumes the queue in real time and reports
/// each finished block as `fake.audio {tag, samples}`, so ordering and `stop` timing are observable
/// without speakers. Returns a flag that stops it.
pub fn start_fake_driver(queue: Arc<PlayQueue>, output: Arc<Output>) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    std::thread::spawn(move || {
        let mut last = Instant::now();
        let mut carry = 0.0f64;
        while !flag.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(2));
            let now = Instant::now();
            carry += now.duration_since(last).as_secs_f64() * queue.rate() as f64;
            last = now;
            let n = carry as usize;
            if n == 0 {
                continue;
            }
            carry -= n as f64;
            if queue.pending() == 0 {
                continue;
            }
            let mut scratch = vec![0.0f32; n];
            for done in queue.pull(&mut scratch) {
                output.event("fake.audio", None, json!({"tag": done.tag, "samples": done.samples}));
                (queue.played)(done.token);
            }
        }
    });
    stop
}
