//! Real audio devices through cpal: one output stream pulling from the `PlayQueue`, and a microphone
//! stream per listen session. A cpal `Stream` is not `Send` on every platform, so each lives on its own
//! thread for as long as it is open.

use crate::pcm::{rms, ToMono16k};
use crate::playq::{PlayQueue, PlayedFn};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use std::sync::mpsc;
use std::sync::Arc;

/// What the capture side found out about echo cancellation. `None` means it is on.
pub struct EchoNote {
    pub reason: &'static str,
}

/// Opens the default output device and starts pulling `queue` through it. Sets the queue's rate to the
/// device's. The thread owning the stream lives until the process exits.
pub fn open_output(queue: Arc<PlayQueue>) -> Result<(), String> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<u32, String>>();
    std::thread::Builder::new()
        .name("audio-out".into())
        .spawn(move || {
            let stream = build_output(&queue);
            match stream {
                Ok((stream, rate)) => {
                    queue.set_rate(rate);
                    let _ = ready_tx.send(Ok(rate));
                    let _keep = stream;
                    loop {
                        std::thread::park();
                    }
                }
                Err(message) => {
                    let _ = ready_tx.send(Err(message));
                }
            }
        })
        .map_err(|e| e.to_string())?;
    ready_rx.recv().map_err(|_| "the audio thread stopped".to_string())?.map(|_| ())
}

fn build_output(queue: &Arc<PlayQueue>) -> Result<(cpal::Stream, u32), String> {
    let host = cpal::default_host();
    let device = host.default_output_device().ok_or("no output device")?;
    let config = device.default_output_config().map_err(|e| e.to_string())?;
    let rate = config.sample_rate().0;
    let channels = config.channels() as usize;
    let format = config.sample_format();
    let config: cpal::StreamConfig = config.into();
    // The queue is resampled to the device rate on enqueue, so set it before the first callback.
    queue.set_rate(rate);
    let stream = match format {
        SampleFormat::F32 => output_stream::<f32>(&device, &config, queue.clone(), channels),
        SampleFormat::I16 => output_stream::<i16>(&device, &config, queue.clone(), channels),
        SampleFormat::U16 => output_stream::<u16>(&device, &config, queue.clone(), channels),
        SampleFormat::I32 => output_stream::<i32>(&device, &config, queue.clone(), channels),
        other => Err(format!("unsupported output format {other:?}")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    Ok((stream, rate))
}

fn output_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    queue: Arc<PlayQueue>,
    channels: usize,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let mut scratch: Vec<f32> = Vec::new();
    let played: PlayedFn = queue_played(&queue);
    device
        .build_output_stream(
            config,
            move |data: &mut [T], _| {
                let frames = data.len() / channels;
                scratch.resize(frames, 0.0);
                let finished = queue.pull(&mut scratch);
                for (frame, sample) in data.chunks_exact_mut(channels).zip(&scratch) {
                    for slot in frame {
                        *slot = T::from_sample(*sample);
                    }
                }
                for done in finished {
                    played(done.token);
                }
            },
            |_| {},
            None,
        )
        .map_err(|e| e.to_string())
}

fn queue_played(queue: &Arc<PlayQueue>) -> PlayedFn {
    let queue = queue.clone();
    Arc::new(move |token| queue.notify_played(token))
}

/// A running microphone. Dropping it (or `stop`) closes the stream.
pub struct MicHandle {
    stop: mpsc::Sender<()>,
}

impl MicHandle {
    pub fn stop(self) {
        let _ = self.stop.send(());
    }
}

/// Opens the microphone and calls `handler` with mono 16 kHz samples and their RMS level.
pub fn open_input(handler: Box<dyn FnMut(&[f32], f32) + Send>) -> Result<(MicHandle, Option<EchoNote>), String> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<Option<EchoNote>, String>>();
    let (stop_tx, stop_rx) = mpsc::channel::<()>();
    std::thread::Builder::new()
        .name("audio-in".into())
        .spawn(move || match build_input(handler) {
            Ok((stream, note)) => {
                let _ = ready_tx.send(Ok(note));
                let _ = stop_rx.recv();
                drop(stream);
            }
            Err(message) => {
                let _ = ready_tx.send(Err(message));
            }
        })
        .map_err(|e| e.to_string())?;
    let note = ready_rx.recv().map_err(|_| "the audio thread stopped".to_string())??;
    Ok((MicHandle { stop: stop_tx }, note))
}

fn build_input(handler: Box<dyn FnMut(&[f32], f32) + Send>) -> Result<(cpal::Stream, Option<EchoNote>), String> {
    let host = cpal::default_host();
    let (device, note) = crate::echo::pick_input(&host);
    let device = device.ok_or("no input device")?;
    let config = device.default_input_config().map_err(|e| e.to_string())?;
    let rate = config.sample_rate().0 as f64;
    let channels = config.channels() as usize;
    let format = config.sample_format();
    let config: cpal::StreamConfig = config.into();
    let stream = match format {
        SampleFormat::F32 => input_stream::<f32>(&device, &config, handler, rate, channels),
        SampleFormat::I16 => input_stream::<i16>(&device, &config, handler, rate, channels),
        SampleFormat::U16 => input_stream::<u16>(&device, &config, handler, rate, channels),
        SampleFormat::I32 => input_stream::<i32>(&device, &config, handler, rate, channels),
        other => Err(format!("unsupported input format {other:?}")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    Ok((stream, note))
}

fn input_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    mut handler: Box<dyn FnMut(&[f32], f32) + Send>,
    rate: f64,
    channels: usize,
) -> Result<cpal::Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let mut convert = ToMono16k::new(rate, channels);
    let mut floats: Vec<f32> = Vec::new();
    device
        .build_input_stream(
            config,
            move |data: &[T], _| {
                floats.clear();
                floats.extend(data.iter().map(|s| s.to_sample::<f32>()));
                let mono = convert.push(&floats);
                if !mono.is_empty() {
                    let level = rms(&mono);
                    handler(&mono, level);
                }
            },
            |_| {},
            None,
        )
        .map_err(|e| e.to_string())
}
