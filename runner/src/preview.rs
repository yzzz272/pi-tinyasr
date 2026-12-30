use crate::audio;
use rubato::{FftFixedInOut, Resampler};
use tinyasr::{Event, Models, Session, Word};

// Preserve filter history and incomplete FFT blocks across microphone polls.
// Only the full-recording pass at stop needs to flush the final fraction of a block.
struct LiveAudio {
    fft: Option<FftFixedInOut<f32>>,
    pending: Vec<f32>,
    peak: f32,
}

impl LiveAudio {
    fn new(rate: u32) -> Result<Self, String> {
        Ok(Self {
            fft: audio::mono_resampler(rate)?,
            pending: Vec::new(),
            peak: 0.0,
        })
    }

    fn convert(&mut self, mut mono: Vec<f32>) -> Result<Vec<f32>, String> {
        if let Some(fft) = &mut self.fft {
            self.pending.append(&mut mono);
            let blocks = self.pending.chunks_exact(fft.input_frames_next());
            let consumed = self.pending.len() - blocks.remainder().len();
            mono.reserve(blocks.len() * fft.output_frames_next());
            for block in blocks {
                audio::append_fft(fft, block, &mut mono)?;
            }
            self.pending.drain(..consumed);
        }
        self.peak = self.peak.max(audio::peak(&mono));
        audio::apply_gain(&mut mono, self.peak);
        Ok(mono)
    }
}

/// Incremental live snapshot state: stable prefix plus the unstable suffix.
#[derive(Default)]
struct Hypothesis {
    committed: Vec<Word>,
    partial: Vec<Word>,
    emitted: String,
}

impl Hypothesis {
    fn apply(&mut self, events: Vec<Event>) -> Option<&str> {
        if events.is_empty() {
            return None;
        }
        for event in events {
            match event {
                Event::Commit(words) => {
                    self.committed.extend(words);
                    self.partial.clear();
                }
                Event::Replace(words) => {
                    self.committed = words;
                    self.partial.clear();
                }
                Event::Partial { open, tail } => {
                    self.partial = open.into_iter().chain(tail).collect();
                }
                Event::Eou { .. } => {}
            }
        }
        let snapshot = self.text();
        if snapshot == self.emitted {
            return None;
        }
        self.emitted = snapshot;
        Some(&self.emitted)
    }

    fn text(&self) -> String {
        crate::join_words(
            self.committed
                .iter()
                .chain(self.partial.iter())
                .map(|word| (word.text.as_str(), word.join)),
        )
    }
}

pub struct Preview<'m> {
    session: Session<'m>,
    audio: LiveAudio,
    hypothesis: Hypothesis,
}

impl<'m> Preview<'m> {
    pub fn new(models: &'m Models, lang: &str, rate: u32) -> Result<Self, String> {
        let session = Session::new(models, lang, Default::default())?;
        Ok(Self {
            session,
            audio: LiveAudio::new(rate)?,
            hypothesis: Hypothesis::default(),
        })
    }

    /// Consume only new microphone samples, never re-decode the entire recording here.
    pub fn push(&mut self, fresh: Vec<f32>) -> Result<Option<&str>, String> {
        if fresh.is_empty() {
            return Ok(None);
        }
        let mono = self.audio.convert(fresh)?;
        Ok(self.hypothesis.apply(self.session.push(&mono)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uneven_polls_preserve_resampler_history() {
        for rate in [16_000, 44_100, 48_000] {
            let input: Vec<f32> = (0..rate).map(|i| (i as f32 * 0.07).sin()).collect();
            let expected = LiveAudio::new(rate)
                .unwrap()
                .convert(input.clone())
                .unwrap();
            let mut live = LiveAudio::new(rate).unwrap();
            let output: Vec<_> = input
                .chunks(757)
                .flat_map(|c| live.convert(c.to_vec()).unwrap())
                .collect();
            assert!(output.len() > 15000);
            assert_eq!(output, expected);
        }
    }

    #[test]
    #[ignore = "requires a local zh.tzf.gz and a 16 kHz PCM speech fixture"]
    fn live_preview_from_pcm() {
        let model = std::env::var_os("TINYASR_SMOKE_MODEL").expect("TINYASR_SMOKE_MODEL");
        let pcm = std::env::var_os("TINYASR_SMOKE_PCM").expect("TINYASR_SMOKE_PCM");
        let models = crate::load_models(model.as_ref()).unwrap();

        let samples = audio::read_pcm16le(pcm.as_ref()).unwrap();
        let rate = tinyasr::SAMPLE_RATE;
        let block = rate as usize / 2;
        let mut preview = Preview::new(&models, "zh-Hans", rate).unwrap();
        let mut latest = String::new();
        let mut updates = 0;
        let mut first_ms = None;
        let mut slowest = std::time::Duration::ZERO;
        for (i, chunk) in samples.chunks(block).enumerate() {
            let start = std::time::Instant::now();
            let next = preview.push(chunk.to_vec()).unwrap();
            slowest = slowest.max(start.elapsed());
            if let Some(text) = next {
                assert_ne!(text, latest);
                if !text.is_empty() {
                    first_ms.get_or_insert((i * block + chunk.len()) * 1000 / rate as usize);
                }
                latest.clear();
                latest.push_str(text);
                updates += 1;
            }
        }
        let first_ms = first_ms.expect("no non-empty preview during recognition");
        assert!(first_ms < samples.len() * 1000 / rate as usize);
        assert!(updates > 1 && !latest.is_empty());
        eprintln!(
            "{updates} live updates; first seen at {first_ms} ms of audio; slowest poll {slowest:?}"
        );
    }

    fn word(text: &str, join: bool) -> Word {
        Word {
            text: text.to_owned(),
            join,
            start: 0.0,
            end: 0.0,
        }
    }

    #[test]
    fn partials_are_replaced_and_commits_do_not_duplicate() {
        let mut hypothesis = Hypothesis::default();
        let open = vec![word("hel", false)];
        assert_eq!(
            hypothesis.apply(vec![Event::Partial {
                open,
                tail: Vec::new()
            }]),
            Some("hel")
        );

        let open = vec![word("hello", false)];
        let tail = vec![word("wor", false)];
        assert_eq!(
            hypothesis.apply(vec![Event::Partial { open, tail }]),
            Some("hello wor")
        );

        assert_eq!(
            hypothesis.apply(vec![Event::Commit(vec![word("hello", false)])]),
            Some("hello")
        );
        assert_eq!(
            hypothesis.apply(vec![Event::Replace(vec![word("hello", false)])]),
            None
        );
        assert_eq!(hypothesis.apply(vec![Event::Replace(Vec::new())]), Some(""));
    }

    #[test]
    fn join_flag_glues_words_to_the_previous_one() {
        let mut hypothesis = Hypothesis::default();
        let open = vec![word("don", false), word("'t", true), word("stop", false)];
        assert_eq!(
            hypothesis.apply(vec![Event::Partial {
                open,
                tail: Vec::new()
            }]),
            Some("don't stop")
        );
    }
}
