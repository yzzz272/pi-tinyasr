//! pi-tinyasr-runner: newline-delimited JSON front end for on-device ASR.
//!
//! Loads a `.tzf` recognizer (plain or gzipped) with the embedded Silero VAD, then
//! records from the default input device on demand. With `--pcm PATH` it transcribes
//! a mono i16LE 16 kHz file instead and never opens the microphone.
//!
//! One JSON object per line on stdout:
//!
//! - `{"event":"ready"}`: model loaded, awaiting commands (interactive mode only)
//! - stdin `{"cmd":"start"}` -> `{"event":"recording","meter":true}`
//! - stdin `{"cmd":"meter"}` -> optional `{"event":"preview","text":"..."}`, then
//!   `{"event":"meter","ms":500,"peak":0.1}` as the poll acknowledgement
//! - stdin `{"cmd":"stop"}` -> `{"event":"result","text":"..."}`
//! - stop with `"ack":true` also emits `{"event":"stopped"}` after closing capture
//! - stdin `{"cmd":"cancel"}` -> `{"event":"cancelled"}`
//! - any failure -> `{"event":"error","message":"..."}`; the process stays alive
//!
//! EOF on stdin exits. Capture is capped at `MAX_RECORD_SECS`, and no audio is ever
//! written to disk.

mod audio;
mod capture;
mod preview;

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
    mpsc::sync_channel,
};

use flate2::read::GzDecoder;
use serde_json::{Value, json};
use tinyasr::{Files, Models, Transcription};

use audio::Recorded;
use preview::Preview;

/// Silero VAD, gzipped to keep the binary small; inflated once at startup.
const SILERO_VAD_GZ: &[u8] = include_bytes!("../assets/silero_vad.onnx.gz");

const THREADS: usize = 4;

/// Audio handed to `Transcription::push` at a time; draining between pushes is what
/// keeps the library's sliding window small instead of holding the whole utterance.
const PUSH_CHUNK: usize = tinyasr::SAMPLE_RATE as usize;

const USAGE: &str = "usage: pi-tinyasr-runner MODEL_PATH LANG [--pcm PATH]";

struct Cli {
    model: PathBuf,
    lang: String,
    pcm: Option<PathBuf>,
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cli = match parse_args(&args) {
        Ok(cli) => cli,
        Err(message) => {
            emit_error(message);
            return ExitCode::from(2);
        }
    };

    match run(cli) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            emit_error(message);
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Result<(), String> {
    let models = load_models(&cli.model)?;
    check_lang(&models, &cli.lang)?;

    match cli.pcm.as_deref() {
        Some(path) => transcribe_file(&models, &cli.lang, path),
        None => {
            emit(json!({"event": "ready"}));
            serve(&models, &cli.lang)
        }
    }
}

fn load_models(path: &Path) -> Result<Models, String> {
    let vad = gunzip(SILERO_VAD_GZ).map_err(|e| format!("silero_vad.onnx.gz: {e}"))?;
    let asr = read_model(path)?;
    let mut models = Models::load(Files {
        asr: &asr,
        vad: &vad,
    })
    .map_err(|e| format!("load {}: {e}", path.display()))?;
    models.set_threads(THREADS);
    Ok(models)
}

/// Rejects a language this model does not have, using the library's own check so the
/// accepted spellings (`zh-Hans`, `zh_hans`, bare `zh`) are exactly the library's.
fn check_lang(models: &Models, lang: &str) -> Result<(), String> {
    Transcription::new(models, lang, tinyasr::DEFAULT_BEAM)
        .map(|_| ())
        .map_err(|e| format!("language {lang:?}: {e}"))
}

fn parse_args(args: &[String]) -> Result<Cli, String> {
    let mut positional: Vec<&String> = Vec::new();
    let mut pcm = None;
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match arg.as_str() {
            "--pcm" => {
                let path = rest.next().ok_or("--pcm needs a path")?;
                pcm = Some(PathBuf::from(path));
            }
            flag if flag.starts_with("--") => return Err(format!("unknown flag {flag}")),
            _ => positional.push(arg),
        }
    }
    if positional.len() != 2 {
        return Err(USAGE.to_string());
    }
    Ok(Cli {
        model: PathBuf::from(positional[0]),
        lang: positional[1].clone(),
        pcm,
    })
}

/// Reads the recognizer, inflating it when the file carries the gzip magic.
fn read_model(path: &Path) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut reader = BufReader::new(file);
    if reader
        .fill_buf()
        .map_err(|e| e.to_string())?
        .starts_with(&[0x1f, 0x8b])
    {
        gunzip(reader)
    } else {
        read_bounded(reader)
    }
}

fn gunzip(bytes: impl Read) -> Result<Vec<u8>, String> {
    read_bounded(GzDecoder::new(bytes))
}

fn read_bounded(reader: impl Read) -> Result<Vec<u8>, String> {
    const LIMIT: usize = 96 * 1024 * 1024;
    let mut out = Vec::new();
    reader
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut out)
        .map_err(|e| e.to_string())?;
    if out.len() > LIMIT {
        return Err("model too large".into());
    }
    Ok(out)
}

fn serve(models: &Models, lang: &str) -> Result<(), String> {
    let (commands, events) = sync_channel(1);
    let finalizing = Arc::new(AtomicBool::new(false));
    let capture_finalizing = finalizing.clone();
    std::thread::Builder::new()
        .name("tinyasr-capture".into())
        .spawn(move || {
            capture::run(commands, &capture_finalizing, || {
                emit(json!({"event": "stopped"}))
            })
        })
        .map_err(|err| format!("start capture thread: {err}"))?;

    let mut preview = None;
    for event in events {
        let reply = match event {
            capture::Event::Started(rate) => {
                // Treat preview initialization/inference failures as fatal so an
                // independent capture lane cannot be left holding the device.
                preview = Some(Preview::new(models, lang, rate)?);
                Ok(json!({"event": "recording", "meter": true}))
            }
            capture::Event::Meter(ms, fresh) => {
                let Some(preview) = &mut preview else {
                    continue;
                };
                Ok(poll_recording(ms, fresh, preview)?)
            }
            capture::Event::Stopped(clip) => {
                drop(preview.take());
                let reply = finish_recording(models, lang, clip);
                finalizing.store(false, Ordering::Release);
                reply
            }
            capture::Event::Cancelled => {
                preview = None;
                Ok(json!({"event": "cancelled"}))
            }
            capture::Event::CaptureFailed(message) => {
                preview = None;
                Err(message)
            }
            capture::Event::Error(message) => Err(message),
        };
        match reply {
            Ok(value) => emit(value),
            Err(message) => emit_error(message),
        }
    }
    Ok(())
}

fn poll_recording(ms: usize, fresh: Vec<f32>, preview: &mut Preview<'_>) -> Result<Value, String> {
    let peak = audio::peak(&fresh);
    if let Some(text) = preview
        .push(fresh)
        .map_err(|err| format!("preview: {err}"))?
    {
        emit(json!({"event": "preview", "text": text}));
    }
    Ok(json!({"event": "meter", "ms": ms, "peak": peak}))
}

fn finish_recording(models: &Models, lang: &str, clip: Recorded) -> Result<Value, String> {
    if let Some(message) = clip.error {
        return Err(format!("capture: {message}"));
    }
    if clip.samples.is_empty() {
        return Err("No audio captured. Check microphone permissions.".into());
    }
    transcribe(
        models,
        lang,
        audio::resample_to_16k(clip.samples, clip.rate)?,
    )
}

fn transcribe_file(models: &Models, lang: &str, path: &Path) -> Result<(), String> {
    let audio = audio::read_pcm16le(path)?;
    if audio.is_empty() {
        return Err(format!("{}: no audio", path.display()));
    }
    emit(transcribe(models, lang, audio)?);
    Ok(())
}

fn transcribe(models: &Models, lang: &str, mut audio: Vec<f32>) -> Result<Value, String> {
    let gain = audio::boost_quiet_audio(&mut audio);
    let mut transcription = Transcription::new(models, lang, tinyasr::DEFAULT_BEAM)?;
    let mut words = Vec::new();

    for chunk in audio.chunks(PUSH_CHUNK) {
        transcription.push(chunk);
        words.extend(transcription.by_ref().flatten());
    }
    transcription.finish();
    words.extend(transcription.flatten());

    let text = join_words(words.iter().map(|word| (&word.text, word.join)));
    let end = words.last().map_or(0.0, |word| word.end);
    Ok(json!({
        "event": "result", "text": text, "gain": gain,
        "audioMs": audio.len() * 1000 / tinyasr::SAMPLE_RATE as usize,
        "wordEndMs": (end * 1000.0).round() as usize,
    }))
}

/// `join` marks a word written without a space before it (Chinese: one per character).
fn join_words<I, S>(words: I) -> String
where
    I: IntoIterator<Item = (S, bool)>,
    S: AsRef<str>,
{
    let mut out = String::new();
    for (text, join) in words {
        if !out.is_empty() && !join {
            out.push(' ');
        }
        out.push_str(text.as_ref());
    }
    out.trim().to_string()
}

fn emit(value: Value) {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn emit_error(message: impl AsRef<str>) {
    emit(json!({"event": "error", "message": message.as_ref()}));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_model_language_and_pcm_flag() {
        let args = [
            "model.tzf".to_string(),
            "zh-Hans".to_string(),
            "--pcm".to_string(),
            "test.pcm".to_string(),
        ];
        let cli = parse_args(&args).expect("valid args");
        assert_eq!(cli.model, PathBuf::from("model.tzf"));
        assert_eq!(cli.lang, "zh-Hans");
        assert_eq!(cli.pcm, Some(PathBuf::from("test.pcm")));
    }

    #[test]
    fn rejects_missing_language_and_unknown_flags() {
        assert!(parse_args(&["model.tzf".to_string()]).is_err());
        assert!(
            parse_args(&[
                "model.tzf".to_string(),
                "en".to_string(),
                "--loud".to_string()
            ])
            .is_err()
        );
        assert!(
            parse_args(&[
                "model.tzf".to_string(),
                "en".to_string(),
                "--pcm".to_string()
            ])
            .is_err()
        );
    }

    #[test]
    fn joins_words_honouring_the_join_flag() {
        assert_eq!(
            join_words([("hello", false), ("world", false)]),
            "hello world"
        );
        assert_eq!(
            join_words([("\u{4f60}", true), ("\u{597d}", true)]),
            "\u{4f60}\u{597d}"
        );
        assert_eq!(join_words([("a", true), ("b", false), ("c", true)]), "a bc");
        assert_eq!(join_words::<_, &str>([]), "");
    }

    #[test]
    fn gzip_magic_is_detected_and_inflated() {
        use flate2::Compression;
        use flate2::write::GzEncoder;

        let raw = b"tinyasr recognizer bytes";
        let mut compressed = Vec::new();
        {
            let mut encoder = GzEncoder::new(&mut compressed, Compression::fast());
            encoder.write_all(raw).expect("write");
            encoder.finish().expect("finish");
        }
        assert!(compressed.starts_with(&[0x1f, 0x8b]));
        assert_eq!(gunzip(&compressed[..]).expect("gunzip"), raw);
        assert!(gunzip(&b"not gzip"[..]).is_err());
    }
}
