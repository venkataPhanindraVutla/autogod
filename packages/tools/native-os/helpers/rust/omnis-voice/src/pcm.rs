//! PCM blocks, resampling, base64 (the allowed dependencies have none) and WAV files.

#[derive(Clone, Debug, PartialEq)]
pub struct PcmBlock {
    pub samples: Vec<f32>,
    pub rate: f64,
}

impl PcmBlock {
    pub fn seconds(&self) -> f64 {
        if self.rate > 0.0 {
            self.samples.len() as f64 / self.rate
        } else {
            0.0
        }
    }

    /// Linear resampling: adequate for speech and dependency-free.
    pub fn resampled(&self, target: f64) -> PcmBlock {
        if (self.rate - target).abs() < f64::EPSILON || self.samples.is_empty() || self.rate <= 0.0 {
            return PcmBlock { samples: self.samples.clone(), rate: target };
        }
        let out_count = ((self.samples.len() as f64 * target / self.rate).round() as usize).max(1);
        let step = self.rate / target;
        let last = self.samples.len() - 1;
        let out = (0..out_count)
            .map(|i| {
                let position = i as f64 * step;
                let index = position as usize;
                let fraction = (position - index as f64) as f32;
                let a = self.samples[index.min(last)];
                let b = self.samples[(index + 1).min(last)];
                a + (b - a) * fraction
            })
            .collect();
        PcmBlock { samples: out, rate: target }
    }

    pub fn from_i16le(bytes: &[u8], rate: f64) -> PcmBlock {
        let samples = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect();
        PcmBlock { samples, rate }
    }
}

pub fn to_i16le(samples: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for s in samples {
        out.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
    }
    out
}

pub fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

pub const STT_RATE: f64 = 16000.0;

/// Streaming mono 16 kHz conversion for any device format: channels are averaged, then resampled
/// linearly with the phase carried across calls.
pub struct ToMono16k {
    rate: f64,
    channels: usize,
    position: f64,
    carry: Option<f32>,
}

impl ToMono16k {
    pub fn new(rate: f64, channels: usize) -> Self {
        ToMono16k { rate: rate.max(1.0), channels: channels.max(1), position: 0.0, carry: None }
    }

    pub fn push(&mut self, interleaved: &[f32]) -> Vec<f32> {
        let mut mono: Vec<f32> = interleaved
            .chunks_exact(self.channels)
            .map(|frame| frame.iter().sum::<f32>() / self.channels as f32)
            .collect();
        if (self.rate - STT_RATE).abs() < f64::EPSILON {
            return mono;
        }
        if let Some(c) = self.carry.take() {
            mono.insert(0, c);
        }
        let step = self.rate / STT_RATE;
        let mut out = Vec::new();
        while self.position + 1.0 < mono.len() as f64 {
            let index = self.position as usize;
            let fraction = (self.position - index as f64) as f32;
            out.push(mono[index] + (mono[index + 1] - mono[index]) * fraction);
            self.position += step;
        }
        if let Some(&last) = mono.last() {
            // Keep the last sample so the next call can interpolate across the seam.
            self.carry = Some(last);
            self.position -= (mono.len() - 1) as f64;
        }
        out
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n =
            (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
}

pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let mut acc = 0u32;
    let mut bits = 0;
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' => continue,
            _ => return None,
        };
        acc = (acc << 6) | value as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// A decoded WAV: interleaved samples as f32.
pub struct Wav {
    pub rate: u32,
    pub channels: usize,
    pub samples: Vec<f32>,
}

/// Reads 16-bit PCM, 32-bit float PCM and 8/24/32-bit integer PCM WAV data (what the OS voices and
/// the fixtures produce). Anything else is an error.
pub fn parse_wav(bytes: &[u8]) -> Result<Wav, &'static str> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err("not a WAV file");
    }
    let (mut rate, mut channels, mut bits, mut format) = (0u32, 0usize, 0u16, 0u16);
    let mut data: Option<&[u8]> = None;
    let mut at = 12;
    while at + 8 <= bytes.len() {
        let id = &bytes[at..at + 4];
        let size = u32::from_le_bytes([bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]]) as usize;
        let body = at + 8;
        let end = body.saturating_add(size).min(bytes.len());
        if id == b"fmt " && end - body >= 16 {
            format = u16::from_le_bytes([bytes[body], bytes[body + 1]]);
            channels = u16::from_le_bytes([bytes[body + 2], bytes[body + 3]]) as usize;
            rate = u32::from_le_bytes([bytes[body + 4], bytes[body + 5], bytes[body + 6], bytes[body + 7]]);
            bits = u16::from_le_bytes([bytes[body + 14], bytes[body + 15]]);
            if format == 0xFFFE && end - body >= 26 {
                format = u16::from_le_bytes([bytes[body + 24], bytes[body + 25]]);
            }
        } else if id == b"data" {
            data = Some(&bytes[body..end]);
            break;
        }
        at = body.saturating_add(size).saturating_add(size & 1);
    }
    let data = data.ok_or("no data chunk")?;
    if channels == 0 || rate == 0 {
        return Err("no fmt chunk");
    }
    let samples: Vec<f32> = match (format, bits) {
        (1, 16) => data.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0).collect(),
        (1, 8) => data.iter().map(|b| (*b as f32 - 128.0) / 128.0).collect(),
        (1, 24) => data
            .chunks_exact(3)
            .map(|b| (i32::from_le_bytes([0, b[0], b[1], b[2]]) >> 8) as f32 / 8_388_608.0)
            .collect(),
        (1, 32) => data
            .chunks_exact(4)
            .map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]) as f32 / 2_147_483_648.0)
            .collect(),
        (3, 32) => data.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect(),
        _ => return Err("unsupported WAV encoding"),
    };
    Ok(Wav { rate, channels, samples })
}

impl Wav {
    pub fn mono(&self) -> PcmBlock {
        let samples =
            self.samples.chunks_exact(self.channels).map(|f| f.iter().sum::<f32>() / self.channels as f32).collect();
        PcmBlock { samples, rate: self.rate as f64 }
    }
}

/// A 16-bit mono WAV.
pub fn wav_bytes(samples: &[f32], rate: u32) -> Vec<u8> {
    let data = to_i16le(samples);
    let mut out = Vec::with_capacity(44 + data.len());
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data.len() as u32).to_le_bytes());
    out.extend_from_slice(&data);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips_every_length() {
        for n in 0..40u8 {
            let data: Vec<u8> = (0..n).map(|i| i.wrapping_mul(37)).collect();
            assert_eq!(base64_decode(&base64_encode(&data)).unwrap(), data);
        }
        assert_eq!(base64_encode(b"Man"), "TWFu");
        assert_eq!(base64_encode(b"Ma"), "TWE=");
        assert!(base64_decode("a$b").is_none());
    }

    #[test]
    fn resampling_changes_length_by_the_rate_ratio() {
        let block = PcmBlock { samples: vec![0.5; 2205], rate: 22050.0 };
        let out = block.resampled(24000.0);
        assert_eq!(out.rate, 24000.0);
        assert_eq!(out.samples.len(), 2400);
        assert!(out.samples.iter().all(|s| (*s - 0.5).abs() < 1e-6));
    }

    #[test]
    fn streaming_mono_16k_keeps_the_duration_across_calls() {
        let mut conv = ToMono16k::new(48000.0, 2);
        let mut total = 0;
        for _ in 0..50 {
            total += conv.push(&vec![0.25; 960 * 2]).len();
        }
        // 50 x 20 ms at 48 kHz is one second: 16000 samples, minus the seam sample.
        assert!((15990..=16000).contains(&total), "{total}");
    }

    #[test]
    fn wav_round_trips() {
        let samples: Vec<f32> = (0..1600).map(|i| (i as f32 / 8.0).sin() * 0.5).collect();
        let parsed = parse_wav(&wav_bytes(&samples, 16000)).unwrap();
        assert_eq!((parsed.rate, parsed.channels, parsed.samples.len()), (16000, 1, 1600));
        assert!((parsed.samples[100] - samples[100]).abs() < 1e-3);
        assert!(parse_wav(b"nope").is_err());
    }
}
