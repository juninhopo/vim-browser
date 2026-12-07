use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::{Duration, Instant};

use cpal::SampleFormat;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use tao::event_loop::EventLoopProxy;
use transcribe_cpp::{Model, RunOptions, SessionOptions};

use crate::UserEvent;

const MODEL_FILE: &str = "parakeet-tdt-0.6b-v3-Q8_0.gguf";
const MODEL_URL: &str = "https://huggingface.co/handy-computer/parakeet-tdt-0.6b-v3-gguf/resolve/main/parakeet-tdt-0.6b-v3-Q8_0.gguf";
const MODEL_BYTES_ESTIMATE: u64 = 685_000_000;
const TARGET_RATE: u32 = 16_000;

static DOWNLOADING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone)]
pub enum VoiceUpdate {
    Status { status: String, level: f32, secs: u64 },
    Done(String),
    Error(String),
    Cancelled,
}

pub struct VoiceSession {
    stop_flag: Arc<AtomicBool>,
    cancel_flag: Arc<AtomicBool>,
}

impl VoiceSession {
    pub fn start(proxy: EventLoopProxy<UserEvent>) -> Self {
        let stop_flag = Arc::new(AtomicBool::new(false));
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop_flag);
        let cancel_bg = Arc::clone(&cancel_flag);

        thread::spawn(move || {
            match run_dictation(stop_bg, cancel_bg, &proxy) {
                Ok(Some(text)) => {
                    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Done(text)));
                }
                Ok(None) => {
                    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Cancelled));
                }
                Err(err) => {
                    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Error(err)));
                }
            }
        });

        Self {
            stop_flag,
            cancel_flag,
        }
    }

    pub fn stop_and_transcribe(&self) {
        self.stop_flag.store(true, Ordering::SeqCst);
    }

    pub fn cancel(&self) {
        self.cancel_flag.store(true, Ordering::SeqCst);
        self.stop_flag.store(true, Ordering::SeqCst);
    }
}

impl Drop for VoiceSession {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn config_base() -> PathBuf {
    env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn model_path() -> PathBuf {
    let base = config_base();
    let own = base.join("vim-browser").join("models").join(MODEL_FILE);
    if own.is_file() {
        return own;
    }
    // Reuse shared local Parakeet v3 model if already downloaded on this machine.
    let shared = base.join("paty").join("models").join(MODEL_FILE);
    if shared.is_file() {
        return shared;
    }
    own
}

fn ensure_model(
    stop: &AtomicBool,
    cancel: &AtomicBool,
    proxy: &EventLoopProxy<UserEvent>,
) -> Result<PathBuf, String> {
    let dst = model_path();
    if dst.is_file() {
        return Ok(dst);
    }

    if !DOWNLOADING.swap(true, Ordering::SeqCst) {
        let dl_dst = dst.clone();
        thread::spawn(move || {
            let _ = download_model_file(&dl_dst);
            DOWNLOADING.store(false, Ordering::SeqCst);
        });
    }

    let tmp = dst.with_extension("gguf.part");
    while DOWNLOADING.load(Ordering::SeqCst) {
        if cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        let downloaded = fs::metadata(&tmp).map(|m| m.len()).unwrap_or(0);
        let pct = ((downloaded as f64 / MODEL_BYTES_ESTIMATE as f64) * 100.0).clamp(0.0, 99.0) as u8;
        let mb = downloaded / (1024 * 1024);
        let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Status {
            status: format!("Downloading local PT/EN speech model... {pct}% ({mb} MB)"),
            level: 0.0,
            secs: 0,
        }));
        thread::sleep(Duration::from_millis(250));
    }

    if dst.is_file() {
        Ok(dst)
    } else {
        Err("failed to download speech model from Hugging Face".into())
    }
}

fn download_model_file(dst: &PathBuf) -> Result<(), String> {
    if dst.is_file() {
        return Ok(());
    }
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = dst.with_extension("gguf.part");
    let status = Command::new("curl")
        .args(["-fSL", "-o"])
        .arg(&tmp)
        .arg(MODEL_URL)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("curl failed: {e}"))?;

    if !status.success() {
        let _ = fs::remove_file(&tmp);
        return Err("failed to download speech model".into());
    }
    fs::rename(&tmp, dst).map_err(|e| e.to_string())?;
    Ok(())
}

fn run_dictation(
    stop: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
    proxy: &EventLoopProxy<UserEvent>,
) -> Result<Option<String>, String> {
    let path = ensure_model(&stop, &cancel, proxy)?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(None);
    }

    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Status {
        status: "Loading Parakeet v3 (PT/EN)...".into(),
        level: 0.0,
        secs: 0,
    }));

    transcribe_cpp::disable_logging();
    let model = Model::load(&path)
        .map_err(|e| format!("failed to load model {}: {e}", path.display()))?;
    let threads = thread::available_parallelism().map_or(2, usize::from).min(4);
    let mut session = model
        .session_with(&SessionOptions {
            n_threads: threads as i32,
            ..SessionOptions::default()
        })
        .map_err(|e| format!("speech session failed: {e}"))?;

    let (audio_tx, audio_rx) = mpsc::channel::<Vec<f32>>();
    let mic = open_microphone(audio_tx)?;
    let started = Instant::now();
    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Status {
        status: "Listening (PT/EN) · Ctrl+Space or Enter to insert · Esc cancel".into(),
        level: 0.05,
        secs: 0,
    }));

    let mut all_samples: Vec<f32> = Vec::new();
    let mut last_tick = Instant::now();

    while !stop.load(Ordering::Relaxed) {
        match audio_rx.recv_timeout(Duration::from_millis(40)) {
            Ok(samples) => {
                let rms = rms_level(&samples);
                if last_tick.elapsed() >= Duration::from_millis(85) {
                    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Status {
                        status: "Listening (PT/EN) · Ctrl+Space or Enter to insert · Esc cancel"
                            .into(),
                        level: rms,
                        secs: started.elapsed().as_secs(),
                    }));
                    last_tick = Instant::now();
                }
                all_samples.extend(samples);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    drop(mic);
    if cancel.load(Ordering::Relaxed) {
        return Ok(None);
    }

    for samples in audio_rx.try_iter() {
        all_samples.extend(samples);
    }

    if all_samples.len() < 1_600 {
        return Err("recording too short".into());
    }

    let _ = proxy.send_event(UserEvent::Voice(VoiceUpdate::Status {
        status: "Transcribing (PT/EN)...".into(),
        level: 0.0,
        secs: started.elapsed().as_secs(),
    }));

    let result = session
        .run(&all_samples, &RunOptions::default())
        .map_err(|e| format!("transcription failed: {e}"))?;

    let text = result.text.trim().to_string();
    if text.is_empty() {
        return Err("no speech detected".into());
    }
    Ok(Some(text))
}

fn open_microphone(audio_tx: Sender<Vec<f32>>) -> Result<cpal::Stream, String> {
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| "no microphone input device found".to_string())?;
    let supported = device
        .default_input_config()
        .map_err(|e| format!("microphone config error: {e}"))?;

    let channels = supported.channels() as usize;
    let in_rate = supported.sample_rate();
    let config: cpal::StreamConfig = supported.clone().into();
    let err_fn = |_| {};

    let stream = match supported.sample_format() {
        SampleFormat::F32 => device.build_input_stream(
            config,
            move |data: &[f32], _| {
                let mono = downmix_and_resample(data, channels, in_rate);
                if !mono.is_empty() {
                    let _ = audio_tx.send(mono);
                }
            },
            err_fn,
            None,
        ),
        SampleFormat::I16 => device.build_input_stream(
            config,
            move |data: &[i16], _| {
                let floats: Vec<f32> = data.iter().map(|&s| s as f32 / 32768.0).collect();
                let mono = downmix_and_resample(&floats, channels, in_rate);
                if !mono.is_empty() {
                    let _ = audio_tx.send(mono);
                }
            },
            err_fn,
            None,
        ),
        other => return Err(format!("unsupported mic sample format: {other:?}")),
    }
    .map_err(|e| format!("microphone open failed: {e}"))?;

    stream
        .play()
        .map_err(|e| format!("microphone start failed: {e}"))?;
    Ok(stream)
}

fn downmix_and_resample(interleaved: &[f32], channels: usize, in_rate: u32) -> Vec<f32> {
    let channels = channels.max(1);
    let mono: Vec<f32> = interleaved
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / channels as f32)
        .collect();

    if in_rate == TARGET_RATE || mono.is_empty() {
        return mono;
    }

    let ratio = in_rate as f64 / TARGET_RATE as f64;
    let out_len = ((mono.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos as usize;
        let frac = (pos - idx as f64) as f32;
        let a = mono[idx];
        let b = mono.get(idx + 1).copied().unwrap_or(a);
        out.push(a + (b - a) * frac);
    }
    out
}

fn rms_level(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f32 = samples.iter().map(|s| s * s).sum();
    (sum / samples.len() as f32).sqrt().min(1.0)
}
