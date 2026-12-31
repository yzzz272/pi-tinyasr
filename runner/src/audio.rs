//! Default-device microphone capture and offline conversion to mono 16 kHz.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use rubato::{FftFixedInOut, Resampler};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};

const TARGET_RATE: usize = tinyasr::SAMPLE_RATE as usize;
const MAX_RECORD_SECS: usize = 120;

pub fn max_samples() -> usize {
    MAX_RECORD_SECS * TARGET_RATE
}

pub struct Recorded {
    pub samples: Vec<f32>,
    pub rate: u32,
    pub error: Option<String>,
}

impl Recorded {
    fn append<T: SizedSample>(&mut self, input: &[T], channels: usize)
    where
        f32: FromSample<T>,
    {
        let remaining = self.rate as usize * MAX_RECORD_SECS - self.samples.len();
        for frame in input.chunks_exact(channels).take(remaining) {
            let sum = frame.iter().map(|&x| x.to_sample::<f32>()).sum::<f32>();
            self.samples.push(sum / channels as f32);
        }
    }
}

pub struct Recorder {
    stream: cpal::Stream,
    capture: Arc<Mutex<Option<Recorded>>>,
    preview_pos: usize,
}

impl Recorder {
    pub fn start() -> Result<Self, String> {
        let device = cpal::default_host()
            .default_input_device()
            .ok_or("No microphone found.")?;
        let supported = device.default_input_config().map_err(|e| e.to_string())?;
        let cfg = supported.config();
        let rate = cfg.sample_rate.0;
        if cfg.channels == 0 || !(8000..=192000).contains(&rate) {
            return Err("Unsupported microphone sample configuration.".into());
        }
        // Reserve up front so the audio callback doesn't grow the buffer.
        let capture = Arc::new(Mutex::new(Some(Recorded {
            samples: Vec::with_capacity(rate as usize * MAX_RECORD_SECS),
            rate,
            error: None,
        })));
        let stream = match supported.sample_format() {
            SampleFormat::F32 => open::<f32>(&device, &cfg, &capture),
            SampleFormat::I16 => open::<i16>(&device, &cfg, &capture),
            SampleFormat::I32 => open::<i32>(&device, &cfg, &capture),
            SampleFormat::U16 => open::<u16>(&device, &cfg, &capture),
            format => return Err(format!("Unsupported microphone sample format: {format}")),
        }?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(Self {
            stream,
            capture,
            preview_pos: 0,
        })
    }

    pub fn rate(&self) -> u32 {
        self.capture.lock().unwrap().as_ref().unwrap().rate
    }

    // Copy only unseen audio. Release the callback lock before doing any inference.
    pub fn poll(&mut self) -> Result<(usize, Vec<f32>), String> {
        let capture = self.capture.lock().unwrap();
        let audio = capture.as_ref().ok_or("capture stopped")?;
        if let Some(err) = &audio.error {
            return Err(err.clone());
        }
        let count = audio.samples.len();
        let rate = audio.rate as usize;
        let fresh = audio.samples[self.preview_pos..].to_vec();
        self.preview_pos = count;
        Ok((count * 1000 / rate, fresh))
    }

    pub fn stop(self) -> Recorded {
        // Freeze the clip at stop, not after backend teardown. Late callbacks see
        // None; releasing the lock before drop also lets in-flight callbacks exit.
        let clip = self.capture.lock().unwrap().take().unwrap();
        drop(self.stream);
        clip
    }
}

fn open<T: SizedSample>(
    device: &cpal::Device,
    cfg: &cpal::StreamConfig,
    capture: &Arc<Mutex<Option<Recorded>>>,
) -> Result<cpal::Stream, String>
where
    f32: FromSample<T>,
{
    let channels = cfg.channels as usize;
    let data = capture.clone();
    let errors = capture.clone();
    device
        .build_input_stream(
            cfg,
            move |samples: &[T], _| {
                if let Some(capture) = data.lock().unwrap().as_mut() {
                    capture.append(samples, channels);
                }
            },
            move |err| {
                if let Some(capture) = errors.lock().unwrap().as_mut() {
                    capture.error = Some(err.to_string());
                }
            },
            None,
        )
        .map_err(|e| e.to_string())
}

pub fn mono_resampler(rate: u32) -> Result<Option<FftFixedInOut<f32>>, String> {
    if rate as usize == TARGET_RATE {
        return Ok(None);
    }
    FftFixedInOut::new(rate as usize, TARGET_RATE, 1024, 1)
        .map(Some)
        .map_err(|e| e.to_string())
}

pub fn append_fft(
    fft: &mut FftFixedInOut<f32>,
    block: &[f32],
    output: &mut Vec<f32>,
) -> Result<(), String> {
    let offset = output.len();
    output.resize(offset + fft.output_frames_next(), 0.0);
    fft.process_into_buffer(&[block], &mut [&mut output[offset..]], None)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn resample_to_16k(samples: Vec<f32>, rate: u32) -> Result<Vec<f32>, String> {
    let Some(mut resampler) = mono_resampler(rate)? else {
        return Ok(samples);
    };
    let target = samples.len() * TARGET_RATE / rate as usize;
    let mut output = Vec::with_capacity(target + resampler.output_frames_next() * 2);
    let mut block = vec![0.0; resampler.input_frames_next()];
    // Zero-pad the final block, then flush the FFT overlap and remove its group delay.
    for chunk in samples.chunks(block.len()).chain(std::iter::once(&[][..])) {
        block[..chunk.len()].copy_from_slice(chunk);
        block[chunk.len()..].fill(0.0);
        append_fft(&mut resampler, &block, &mut output)?;
    }
    output.drain(..resampler.output_delay());
    output.truncate(target);
    Ok(output)
}

/// Apply one gain to the whole clip before VAD. Never turn up pauses separately
/// or attenuate normal speech. Peaks below -60 dBFS are likely just noise.
pub fn boost_quiet_audio(samples: &mut [f32]) -> f32 {
    apply_gain(samples, peak(samples))
}

pub fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0_f32, |p, x| p.max(x.abs()))
}

pub fn apply_gain(samples: &mut [f32], peak: f32) -> f32 {
    if !(0.001..0.2).contains(&peak) {
        return 1.0;
    }
    let gain = (0.2 / peak).min(32.0);
    for sample in samples {
        *sample *= gain;
    }
    gain
}

pub fn read_pcm16le(path: &Path) -> Result<Vec<f32>, String> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| {
            file.take((max_samples() * 2 + 1) as u64)
                .read_to_end(&mut bytes)
        })
        .map_err(|e| e.to_string())?;
    if bytes.len() % 2 != 0 {
        return Err("PCM must contain complete i16 samples, at most 120s".into());
    }
    Ok(bytes
        .chunks_exact(2)
        .map(|pair| i16::from_le_bytes([pair[0], pair[1]]) as f32 / 32768.0)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_gain_is_bounded_and_preserves_pauses() {
        let mut quiet = [-0.004, 0.0, 0.002];
        assert_eq!(boost_quiet_audio(&mut quiet), 32.0);
        assert_eq!(quiet, [-0.128, 0.0, 0.064]);
        let mut soft = [0.05, -0.1];
        assert_eq!(boost_quiet_audio(&mut soft), 2.0);
        assert_eq!(soft, [0.1, -0.2]);
        for mut clip in [[0.0, 0.0], [0.0001, -0.0005], [0.01, -0.9]] {
            let before = clip;
            assert_eq!(boost_quiet_audio(&mut clip), 1.0);
            assert_eq!(clip, before);
        }
    }

    #[test]
    fn stereo_is_mixed_and_capture_is_bounded() {
        let mut capture = Recorded {
            samples: vec![],
            rate: 1,
            error: None,
        };
        capture.append(&[1.0f32, 0.0, -1.0, 1.0], 2);
        assert_eq!(capture.samples, [0.5, 0.0]);
        capture.append(&[0i16; 512], 2);
        assert_eq!(capture.samples.len(), MAX_RECORD_SECS);
    }

    #[test]
    fn long_capture_survives_callback_boundaries_and_a_silent_pause() {
        let mut capture = Recorded {
            samples: vec![],
            rate: 48000,
            error: None,
        };
        for second in 0..30 {
            let level = if second == 0 || second == 29 {
                0.5f32
            } else {
                0.0
            };
            for _ in 0..100 {
                capture.append(&[level; 480], 1);
            }
        }
        let audio = resample_to_16k(capture.samples, capture.rate).unwrap();
        assert_eq!(audio.len(), 30 * TARGET_RATE);
        assert!(audio[TARGET_RATE / 2] > 0.45);
        assert!(audio[15 * TARGET_RATE].abs() < 0.001);
        assert!(audio[29 * TARGET_RATE + TARGET_RATE / 2] > 0.45);
    }

    #[test]
    fn resampling_preserves_duration_and_tail() {
        for rate in [16000, 44100, 48000] {
            let mut samples = vec![0.0; rate + 347];
            samples[rate + 300] = 1.0;
            let expected = samples.len() * TARGET_RATE / rate;
            let out = resample_to_16k(samples, rate as u32).unwrap();
            assert_eq!(out.len(), expected);
            assert!(out[TARGET_RATE..].iter().any(|x| x.abs() > 0.1));
        }
    }
}
