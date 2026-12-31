//! Serve microphone controls independently of preview and final decoding.
use crate::audio::{Recorded, Recorder};
use serde_json::Value;
use std::io::BufRead;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::SyncSender;

pub enum Event {
    Started(u32),
    Meter(usize, Vec<f32>),
    Stopped(Recorded),
    Cancelled,
    Error(String),
    CaptureFailed(String),
}

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Start,
    Meter,
    Stop { ack: bool },
    Cancel,
}

impl Command {
    fn parse(line: &str) -> Result<Self, String> {
        if line.trim().is_empty() {
            return Err("empty command".into());
        }
        let value: Value = serde_json::from_str(line).map_err(|err| format!("bad json: {err}"))?;
        match value.get("cmd").and_then(Value::as_str) {
            Some("start") => Ok(Self::Start),
            Some("meter") => Ok(Self::Meter),
            Some("stop") => Ok(Self::Stop {
                ack: value.get("ack").and_then(Value::as_bool) == Some(true),
            }),
            Some("cancel") => Ok(Self::Cancel),
            Some(other) => Err(format!("unknown command {other:?}")),
            None => Err("missing \"cmd\"".into()),
        }
    }
}

trait Capture {
    fn rate(&self) -> u32;
    fn poll(&mut self) -> Result<(usize, Vec<f32>), String>;
    fn stop(self) -> Recorded;
}

impl Capture for Recorder {
    fn rate(&self) -> u32 {
        self.rate()
    }

    fn poll(&mut self) -> Result<(usize, Vec<f32>), String> {
        self.poll()
    }

    fn stop(self) -> Recorded {
        self.stop()
    }
}

pub fn run(events: SyncSender<Event>, finalizing: &AtomicBool, stopped: impl Fn()) {
    commands(
        std::io::stdin().lock(),
        events,
        finalizing,
        Recorder::start,
        stopped,
    );
}

// The input lane owns the stream from open through drop. CPAL callbacks never
// use the channel, and Pi issues at most one meter query before a stop.
fn commands<C: Capture>(
    input: impl BufRead,
    events: SyncSender<Event>,
    finalizing: &AtomicBool,
    open: impl Fn() -> Result<C, String>,
    stopped: impl Fn(),
) {
    let mut capture: Option<C> = None;
    for line in input.lines() {
        let command = match line {
            Ok(line) => Command::parse(&line),
            Err(err) => {
                drop(capture.take());
                let _ = events.send(Event::CaptureFailed(format!("stdin: {err}")));
                return;
            }
        };
        let event = match command {
            Ok(Command::Start) if capture.is_some() || finalizing.load(Ordering::Acquire) => {
                Event::Error("already recording or transcribing".into())
            }
            Ok(Command::Start) => match open() {
                Ok(opened) => {
                    let rate = opened.rate();
                    capture = Some(opened);
                    Event::Started(rate)
                }
                Err(err) => Event::Error(err),
            },
            Ok(Command::Meter) => match capture.as_mut().map(Capture::poll) {
                Some(Ok((ms, samples))) => Event::Meter(ms, samples),
                Some(Err(err)) => {
                    drop(capture.take());
                    Event::CaptureFailed(format!("capture: {err}"))
                }
                None => continue,
            },
            Ok(Command::Stop { ack }) => match capture.take() {
                Some(opened) => {
                    finalizing.store(true, Ordering::Release);
                    let clip = opened.stop();
                    // A decoder may still be working on the previous meter sample.
                    // The device has been closed before we notify or queue the final clip.
                    if ack {
                        stopped();
                    }
                    Event::Stopped(clip)
                }
                None => Event::Error("not recording".into()),
            },
            Ok(Command::Cancel) => {
                drop(capture.take());
                Event::Cancelled
            }
            Err(err) => Event::Error(err),
        };
        if events.send(event).is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::mpsc::{channel, sync_channel};
    use std::time::Duration;

    #[test]
    fn stop_ack_is_opt_in() {
        assert_eq!(Command::parse("{\"cmd\":\"start\"}\n"), Ok(Command::Start));
        assert_eq!(
            Command::parse("{\"cmd\":\"stop\"}"),
            Ok(Command::Stop { ack: false })
        );
        assert_eq!(
            Command::parse("{\"cmd\":\"stop\",\"ack\":true}"),
            Ok(Command::Stop { ack: true })
        );
        for line in ["   ", "not json", "{\"cmd\":1}", "{}"] {
            assert!(Command::parse(line).is_err());
        }
    }

    #[test]
    fn stop_freezes_capture_while_the_decoder_is_still_busy() {
        struct Stub<'a>(&'a AtomicBool);
        impl Capture for Stub<'_> {
            fn rate(&self) -> u32 {
                16_000
            }
            fn poll(&mut self) -> Result<(usize, Vec<f32>), String> {
                Ok((500, vec![0.1]))
            }
            fn stop(self) -> Recorded {
                self.0.store(true, Ordering::Release);
                Recorded {
                    samples: vec![0.1, 0.2],
                    rate: 16_000,
                    error: None,
                }
            }
        }

        let closed = AtomicBool::default();
        let finalizing = AtomicBool::default();
        let (tx, rx) = sync_channel(1);
        let (ack, acknowledgments) = channel();
        let limit = Duration::from_secs(2);
        std::thread::scope(|scope| {
            let closed = &closed;
            let finalizing = &finalizing;
            scope.spawn(move || {
                commands(
                    Cursor::new(b"{\"cmd\":\"start\"}\n{\"cmd\":\"meter\"}\n{\"cmd\":\"stop\",\"ack\":true}\n"),
                    tx,
                    finalizing,
                    || Ok(Stub(closed)),
                    || ack.send(closed.load(Ordering::Acquire)).unwrap(),
                );
            });
            // Do not receive another event until the capture-closed ack arrives.
            let started = rx.recv_timeout(limit);
            let meter = rx.recv_timeout(limit);
            let acknowledged = acknowledgments.recv_timeout(limit);
            let result = rx.recv_timeout(limit);
            // Unblock the producer before asserting, even on regression.
            drop(rx);
            assert!(matches!(started.unwrap(), Event::Started(16_000)));
            assert!(matches!(meter.unwrap(), Event::Meter(500, _)));
            assert!(acknowledged.unwrap());
            let Event::Stopped(clip) = result.unwrap() else {
                panic!("missing final clip")
            };
            assert_eq!(clip.samples, [0.1, 0.2]);
        });
    }
}
