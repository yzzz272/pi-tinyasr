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
    capture: Arc<Mutex<Recorded>>,
}

impl Recorder {
    pub fn start() -> Result<Self, String> {
        let device = cpal::default_host()
            .default_input_device()
            .ok_or("未找到麦克风")?;
        let supported = device.default_input_config().map_err(|e| e.to_string())?;
        let cfg = supported.config();
        let rate = cfg.sample_rate.0;
        if cfg.channels == 0 || !(8000..=192000).contains(&rate) {
            return Err("不支持的麦克风采样配置".into());
        }
        // Reserve up front so the audio callback doesn't grow the buffer.
        let capture = Arc::new(Mutex::new(Recorded {
            samples: Vec::with_capacity(rate as usize * MAX_RECORD_SECS),
            rate,
            error: None,
        }));
        let stream = match supported.sample_format() {
            SampleFormat::F32 => open::<f32>(&device, &cfg, &capture),
            SampleFormat::I16 => open::<i16>(&device, &cfg, &capture),
            SampleFormat::I32 => open::<i32>(&device, &cfg, &capture),
            SampleFormat::U16 => open::<u16>(&device, &cfg, &capture),
            format => return Err(format!("不支持的麦克风格式: {format}")),
        }?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(Self { stream, capture })
    }

    pub fn stop(self) -> Recorded {
        drop(self.stream);
        let mut capture = self.capture.lock().unwrap();
        Recorded {
            samples: std::mem::take(&mut capture.samples),
            rate: capture.rate,
            error: capture.error.take(),
        }
    }
}

fn open<T: SizedSample>(
    device: &cpal::Device,
    cfg: &cpal::StreamConfig,
    capture: &Arc<Mutex<Recorded>>,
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
            move |samples: &[T], _| data.lock().unwrap().append(samples, channels),
            move |err| errors.lock().unwrap().error = Some(err.to_string()),
            None,
        )
        .map_err(|e| e.to_string())
}

pub fn resample_to_16k(samples: &[f32], rate: u32) -> Result<Vec<f32>, String> {
    if rate as usize == TARGET_RATE {
        return Ok(samples.to_vec());
    }
    let mut resampler = FftFixedInOut::<f32>::new(rate as usize, TARGET_RATE, 1024, 1)
        .map_err(|e| e.to_string())?;
    let target = samples.len() * TARGET_RATE / rate as usize;
    let mut output = Vec::with_capacity(target + resampler.output_frames_next() * 2);
    let mut block = vec![0.0; resampler.input_frames_next()];
    // Zero-pad the final block, then flush the FFT overlap and remove its group delay.
    for chunk in samples.chunks(block.len()).chain(std::iter::once(&[][..])) {
        block[..chunk.len()].copy_from_slice(chunk);
        block[chunk.len()..].fill(0.0);
        let mono = resampler
            .process(&[&block], None)
            .map_err(|e| e.to_string())?;
        output.extend_from_slice(&mono[0]);
    }
    output.drain(..resampler.output_delay());
    output.truncate(target);
    Ok(output)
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
    fn resampling_preserves_duration_and_tail() {
        for rate in [16000, 44100, 48000] {
            let mut samples = vec![0.0; rate + 347];
            samples[rate + 300] = 1.0;
            let out = resample_to_16k(&samples, rate as u32).unwrap();
            assert_eq!(out.len(), samples.len() * TARGET_RATE / rate);
            assert!(out[TARGET_RATE..].iter().any(|x| x.abs() > 0.1));
        }
    }
}
