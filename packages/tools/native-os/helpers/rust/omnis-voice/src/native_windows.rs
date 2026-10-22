//! Windows: the system voice through `Windows.Media.SpeechSynthesis` (OneCore voices) and the default
//! communications capture endpoint. Compile-checked on other hosts; the manual Windows steps are in
//! `tasks/TODO.md`. The WAV the synthesizer returns goes through the same playback queue as everything else.

use crate::native::{NativeEvent, NativeJob, NativeSynth};
use crate::pcm::{parse_wav, PcmBlock};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use windows::core::HSTRING;
use windows::Media::SpeechSynthesis::{SpeechSynthesizer, VoiceInformation};
use windows::Storage::Streams::DataReader;
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Media::Audio::{eCapture, eCommunications, IMMDeviceEnumerator, MMDeviceEnumerator};
use windows::Win32::System::Com::StructuredStorage::PropVariantToStringAlloc;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED, STGM_READ};

pub struct OneCoreSynth {
    generation: Arc<AtomicU64>,
}

impl OneCoreSynth {
    pub fn new() -> Self {
        OneCoreSynth { generation: Arc::new(AtomicU64::new(0)) }
    }
}

impl Default for OneCoreSynth {
    fn default() -> Self {
        Self::new()
    }
}

fn init_com() {
    // Already initialised on this thread is fine; so is a different apartment model.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
}

fn synthesize(text: &str, voice: &str, speed: f64) -> windows::core::Result<PcmBlock> {
    let synth = SpeechSynthesizer::new()?;
    if !voice.is_empty() {
        for candidate in SpeechSynthesizer::AllVoices()? {
            if candidate.Id()? == voice {
                synth.SetVoice(&candidate)?;
                break;
            }
        }
    }
    synth.Options()?.SetSpeakingRate(speed.clamp(0.5, 2.0))?;
    let stream = synth.SynthesizeTextToStreamAsync(&HSTRING::from(text))?.join()?;
    let size = stream.Size()? as u32;
    let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
    reader.LoadAsync(size)?.join()?;
    let mut bytes = vec![0u8; size as usize];
    reader.ReadBytes(&mut bytes)?;
    let wav = parse_wav(&bytes).map_err(|_| windows::core::Error::from_hresult(windows::core::HRESULT(-2147467259)))?;
    Ok(wav.mono())
}

impl NativeSynth for OneCoreSynth {
    fn speak(&self, job: NativeJob) {
        let mine = self.generation.load(Ordering::SeqCst);
        let generation = self.generation.clone();
        std::thread::spawn(move || {
            init_com();
            let block = match synthesize(&job.text, &job.voice, job.speed) {
                Ok(block) => block,
                Err(_) => return (job.report)(NativeEvent::Failed("native_tts_unavailable")),
            };
            // 100 ms blocks keep `stop` granular and let the first block start playing at once.
            let size = (block.rate / 10.0) as usize;
            for chunk in block.samples.chunks(size.max(1)) {
                if generation.load(Ordering::SeqCst) != mine {
                    return;
                }
                (job.report)(NativeEvent::Block(PcmBlock { samples: chunk.to_vec(), rate: block.rate }));
            }
            if generation.load(Ordering::SeqCst) == mine {
                (job.report)(NativeEvent::Done);
            }
        });
    }

    fn cancel_all(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    fn voices(&self) -> Vec<Value> {
        init_com();
        let Ok(all) = SpeechSynthesizer::AllVoices() else { return Vec::new() };
        all.into_iter().filter_map(|voice| describe(&voice).ok()).collect()
    }
}

fn describe(voice: &VoiceInformation) -> windows::core::Result<Value> {
    let name = voice.DisplayName()?.to_string();
    // The OneCore "Natural" voices are the neural ones.
    let quality = if name.contains("Natural") { "premium" } else { "default" };
    Ok(
        json!({"id": voice.Id()?.to_string(), "name": name, "language": voice.Language()?.to_string(), "quality": quality}),
    )
}

/// The friendly name of the default communications capture endpoint, to match against cpal's device names.
pub fn communications_capture_name() -> Option<String> {
    init_com();
    unsafe {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok()?;
        let device = enumerator.GetDefaultAudioEndpoint(eCapture, eCommunications).ok()?;
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        let value = store.GetValue(&PKEY_Device_FriendlyName).ok()?;
        let text = PropVariantToStringAlloc(&value).ok()?;
        text.to_string().ok()
    }
}
