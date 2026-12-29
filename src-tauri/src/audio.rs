use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Converts raw PCM RMS into a balanced, lively 0..1 loudness level using a dBFS curve
/// (-56 dBFS floor -> -20 dBFS full scale) so soft whispers animate the pill bars fluidly.
fn perceptual_db_level(rms: f32) -> f32 {
    if rms <= 1e-6 {
        return 0.0;
    }
    let db = 20.0 * rms.log10();
    let norm = ((db + 56.0) / 36.0).clamp(0.0, 1.0);
    norm.powf(0.70)
}

/// In-place studio speech conditioning before saving WAV (scales effortlessly to 60+ min recordings):
/// 1. Removes DC offset & runs 75 Hz 1-pole high-pass filter in-place (kills desk rumble & HVAC hum)
/// 2. Computes noise floor (10th percentile) + speech peak (99.2nd percentile) via strided sampling
/// 3. Applies SNR-safe soft-knee auto gain (up to 24x / +27.6 dB for whispers!) to target 0.80 peak
fn condition_and_gate_pcm_in_place(samples: &mut [f32], sample_rate: u32) -> bool {
    if samples.is_empty() {
        return false;
    }

    let mean: f32 = (samples.iter().map(|&v| v as f64).sum::<f64>() / samples.len() as f64) as f32;

    let dt = 1.0 / (sample_rate.max(8000) as f32);
    let rc = 1.0 / (2.0 * std::f32::consts::PI * 75.0);
    let alpha = rc / (rc + dt);

    let mut prev_x = samples[0] - mean;
    let mut prev_y = 0.0_f32;
    for s in samples.iter_mut() {
        let x = *s - mean;
        let y = alpha * (prev_y + x - prev_x);
        *s = y;
        prev_x = x;
        prev_y = y;
    }

    // Stride-sample up to ~64k points so even a 60-minute recording runs in <2 ms
    let stride = (samples.len() / 65_536).max(1);
    let mut abs_vals: Vec<f32> = samples
        .iter()
        .step_by(stride)
        .map(|v| v.abs())
        .collect();
    if abs_vals.is_empty() {
        return false;
    }
    let len = abs_vals.len();
    let p992_idx = (((len as f32) * 0.992) as usize).min(len.saturating_sub(1));
    let (_, nth, _) = abs_vals.select_nth_unstable_by(p992_idx, |a, b| a.total_cmp(b));
    let robust_peak = *nth;

    let p15_idx = (((len as f32) * 0.15) as usize).min(len.saturating_sub(1));
    let (_, floor_ref, _) = abs_vals.select_nth_unstable_by(p15_idx, |a, b| a.total_cmp(b));
    let noise_floor = (*floor_ref).max(1e-5);

    // Whisper-sensitive gate: catches soft speech down to -58 dBFS peak
    if robust_peak < 0.0012 {
        return false;
    }

    // Up to 24x (+27.6 dB) clean boost for whispers, capped so pure room hiss never explodes
    let snr_safe_cap = (0.045 / noise_floor).clamp(10.0, 24.0);
    let gain = (0.80 / robust_peak).clamp(1.0, snr_safe_cap);
    for s in samples.iter_mut() {
        let boosted = *s * gain;
        *s = if boosted.abs() > 0.88 {
            0.88 * boosted.signum()
                + 0.12 * ((boosted - 0.88 * boosted.signum()) / 0.12).tanh()
        } else {
            boosted
        };
    }
    true
}

pub struct AudioRecorder {
    recording: Arc<AtomicBool>,
    samples: Arc<Mutex<Vec<f32>>>,
    loopback_samples: Arc<Mutex<Vec<f32>>>,
    sample_rate: Arc<Mutex<u32>>,
    loopback_rate: Arc<Mutex<u32>>,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    loopback_worker: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl AudioRecorder {
    pub fn new() -> Self {
        Self {
            recording: Arc::new(AtomicBool::new(false)),
            samples: Arc::new(Mutex::new(Vec::new())),
            loopback_samples: Arc::new(Mutex::new(Vec::new())),
            sample_rate: Arc::new(Mutex::new(16_000)),
            loopback_rate: Arc::new(Mutex::new(48_000)),
            worker: Mutex::new(None),
            loopback_worker: Mutex::new(None),
        }
    }

    pub fn list_devices() -> Vec<String> {
        let host = cpal::default_host();
        let mut names = vec!["Auto-detect".to_string()];
        if let Ok(devices) = host.input_devices() {
            for dev in devices {
                if let Ok(name) = dev.name() {
                    if !names.contains(&name) {
                        names.push(name);
                    }
                }
            }
        }
        names
    }

    pub fn start(
        &self,
        app: AppHandle,
        preferred_device: Option<String>,
        microphone_only: bool,
    ) -> Result<(), String> {
        if self
            .recording
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Ok(());
        }

        let host = cpal::default_host();
        let device = match preferred_device.as_deref() {
            Some(name) if !name.is_empty() && name != "Auto-detect" => host
                .input_devices()
                .map_err(|e| {
                    self.recording.store(false, Ordering::SeqCst);
                    e.to_string()
                })?
                .find(|d| d.name().ok().as_deref() == Some(name))
                .or_else(|| host.default_input_device()),
            _ => host.default_input_device(),
        }
        .ok_or_else(|| {
            self.recording.store(false, Ordering::SeqCst);
            "No microphone found".to_string()
        })?;

        let default_cfg = device.default_input_config().map_err(|e| {
            self.recording.store(false, Ordering::SeqCst);
            format!("Microphone unavailable: {e}")
        })?;

        // Prefer highest native studio sample rate (48 kHz / 44.1 kHz) when available so
        // bandlimited FFT resampling to 16 kHz preserves full whisper consonant detail.
        let supported = device
            .supported_input_configs()
            .ok()
            .and_then(|configs| {
                configs
                    .filter(|c| c.channels() >= 1 && c.sample_format() == default_cfg.sample_format())
                    .filter(|c| c.max_sample_rate().0 >= 44_100)
                    .max_by_key(|c| c.max_sample_rate().0.min(48_000))
                    .map(|c| {
                        let target_sr = c.max_sample_rate().0.min(48_000).max(44_100);
                        c.with_sample_rate(cpal::SampleRate(target_sr))
                    })
            })
            .unwrap_or(default_cfg);

        let sr = supported.sample_rate().0;
        let channels = supported.channels() as usize;
        *self.sample_rate.lock().unwrap() = sr;
        self.samples.lock().unwrap().clear();
        self.loopback_samples.lock().unwrap().clear();

        self.recording.store(true, Ordering::SeqCst);

        // Optional Windows WASAPI speaker loopback capture (when Microphone only is OFF)
        if !microphone_only {
            if let Some(out_dev) = host.default_output_device() {
                if let Ok(out_cfg) = out_dev.default_output_config() {
                    let lb_sr = out_cfg.sample_rate().0;
                    let lb_ch = out_cfg.channels() as usize;
                    let lb_fmt = out_cfg.sample_format();
                    let lb_sc: cpal::StreamConfig = out_cfg.into();
                    *self.loopback_rate.lock().unwrap() = lb_sr;

                    let lb_flag = self.recording.clone();
                    let lb_buf = self.loopback_samples.clone();
                    let lb_app = app.clone();

                    let lb_handle = std::thread::spawn(move || {
                        let last_emit = Arc::new(Mutex::new(Instant::now()));
                        let emit_interval = Duration::from_millis(40);
                        let push_lb = {
                            let buf = lb_buf.clone();
                            let app_h = lb_app.clone();
                            let last_emit = last_emit.clone();
                            move |mono: &[f32]| {
                                if let Ok(mut g) = buf.lock() {
                                    g.extend_from_slice(mono);
                                }
                                if let Ok(mut ts) = last_emit.lock() {
                                    if ts.elapsed() >= emit_interval && !mono.is_empty() {
                                        *ts = Instant::now();
                                        let sum_sq: f32 = mono.iter().map(|v| v * v).sum();
                                        let rms = (sum_sq / mono.len() as f32).sqrt();
                                        let level = perceptual_db_level(rms);
                                        if level > 0.08 {
                                            let _ = app_h.emit("pill:level", level);
                                        }
                                    }
                                }
                            }
                        };
                        let err_fn = |err| eprintln!("loopback stream error: {err}");
                        let stream = match lb_fmt {
                            cpal::SampleFormat::F32 => out_dev.build_input_stream(
                                &lb_sc,
                                move |data: &[f32], _| {
                                    let mono: Vec<f32> = data
                                        .chunks(lb_ch)
                                        .map(|c| c.iter().copied().sum::<f32>() / lb_ch as f32)
                                        .collect();
                                    push_lb(&mono);
                                },
                                err_fn,
                                None,
                            ),
                            cpal::SampleFormat::I16 => out_dev.build_input_stream(
                                &lb_sc,
                                move |data: &[i16], _| {
                                    let mono: Vec<f32> = data
                                        .chunks(lb_ch)
                                        .map(|c| {
                                            c.iter().map(|&v| v as f32 / i16::MAX as f32).sum::<f32>()
                                                / lb_ch as f32
                                        })
                                        .collect();
                                    push_lb(&mono);
                                },
                                err_fn,
                                None,
                            ),
                            _ => return,
                        };
                        if let Ok(stream) = stream {
                            if stream.play().is_ok() {
                                while lb_flag.load(Ordering::SeqCst) {
                                    std::thread::sleep(Duration::from_millis(16));
                                }
                            }
                        }
                    });
                    *self.loopback_worker.lock().unwrap() = Some(lb_handle);
                }
            }
        }

        let recording_flag = self.recording.clone();
        let samples_buf = self.samples.clone();
        let sample_format = supported.sample_format();
        let stream_config: cpal::StreamConfig = supported.into();
        let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);

        let handle = std::thread::spawn(move || {
            let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_millis(40)));
            let emit_interval = Duration::from_millis(32);

            let push_mono = {
                let buf = samples_buf.clone();
                let app_handle = app.clone();
                let last_emit = last_emit.clone();
                move |mono: &[f32]| {
                    if let Ok(mut guard) = buf.lock() {
                        guard.extend_from_slice(mono);
                    }
                    if let Ok(mut ts) = last_emit.lock() {
                        if ts.elapsed() >= emit_interval && !mono.is_empty() {
                            *ts = Instant::now();
                            let sum_sq: f32 = mono.iter().map(|v| v * v).sum();
                            let rms = (sum_sq / mono.len() as f32).sqrt();
                            let level = perceptual_db_level(rms);
                            let _ = app_handle.emit("pill:level", level);
                        }
                    }
                }
            };

            let err_flag = recording_flag.clone();
            let err_fn = move |err| {
                eprintln!("audio stream error: {err}");
                err_flag.store(false, Ordering::SeqCst);
            };

            let stream = match sample_format {
                cpal::SampleFormat::F32 => device.build_input_stream(
                    &stream_config,
                    move |data: &[f32], _| {
                        let mono: Vec<f32> = data
                            .chunks(channels)
                            .map(|c| c.iter().copied().sum::<f32>() / channels as f32)
                            .collect();
                        push_mono(&mono);
                    },
                    err_fn,
                    None,
                ),
                cpal::SampleFormat::I16 => device.build_input_stream(
                    &stream_config,
                    move |data: &[i16], _| {
                        let mono: Vec<f32> = data
                            .chunks(channels)
                            .map(|c| {
                                c.iter().map(|&v| v as f32 / i16::MAX as f32).sum::<f32>()
                                    / channels as f32
                            })
                            .collect();
                        push_mono(&mono);
                    },
                    err_fn,
                    None,
                ),
                cpal::SampleFormat::I32 => device.build_input_stream(
                    &stream_config,
                    move |data: &[i32], _| {
                        let mono: Vec<f32> = data
                            .chunks(channels)
                            .map(|c| {
                                c.iter().map(|&v| v as f32 / i32::MAX as f32).sum::<f32>()
                                    / channels as f32
                            })
                            .collect();
                        push_mono(&mono);
                    },
                    err_fn,
                    None,
                ),
                cpal::SampleFormat::U16 => device.build_input_stream(
                    &stream_config,
                    move |data: &[u16], _| {
                        let mono: Vec<f32> = data
                            .chunks(channels)
                            .map(|c| {
                                c.iter()
                                    .map(|&v| (v as f32 / u16::MAX as f32) * 2.0 - 1.0)
                                    .sum::<f32>()
                                    / channels as f32
                            })
                            .collect();
                        push_mono(&mono);
                    },
                    err_fn,
                    None,
                ),
                fmt => {
                    recording_flag.store(false, Ordering::SeqCst);
                    let _ = tx.send(Err(format!("Unsupported microphone format: {fmt:?}")));
                    return;
                }
            };

            match stream {
                Ok(stream) => match stream.play() {
                    Ok(()) => {
                        let _ = tx.send(Ok(()));
                        while recording_flag.load(Ordering::SeqCst) {
                            std::thread::sleep(Duration::from_millis(14));
                        }
                    }
                    Err(e) => {
                        recording_flag.store(false, Ordering::SeqCst);
                        let _ = tx.send(Err(format!("Could not start audio stream: {e}")));
                    }
                },
                Err(e) => {
                    recording_flag.store(false, Ordering::SeqCst);
                    let _ = tx.send(Err(format!("Could not open microphone: {e}")));
                }
            }
        });

        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(Ok(())) => {
                *self.worker.lock().unwrap() = Some(handle);
                Ok(())
            }
            Ok(Err(msg)) => {
                self.recording.store(false, Ordering::SeqCst);
                let _ = handle.join();
                Err(msg)
            }
            Err(_) => {
                self.recording.store(false, Ordering::SeqCst);
                Err("Microphone initialization timed out".to_string())
            }
        }
    }

    pub fn stop_to_wav(&self) -> Result<Option<PathBuf>, String> {
        self.recording.store(false, Ordering::SeqCst);
        if let Some(handle) = self.worker.lock().unwrap().take() {
            let _ = handle.join();
        }
        if let Some(lb_handle) = self.loopback_worker.lock().unwrap().take() {
            let _ = lb_handle.join();
        }

        let mut raw = {
            let mut guard = self.samples.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        let lb = {
            let mut guard = self.loopback_samples.lock().unwrap();
            std::mem::take(&mut *guard)
        };
        let sr = *self.sample_rate.lock().unwrap();
        let lb_sr = *self.loopback_rate.lock().unwrap();

        // Mix speaker loopback into mic capture cleanly if speaker capture was active
        if !lb.is_empty() {
            let ratio = lb_sr as f64 / sr.max(1) as f64;
            let lb_len_at_sr = ((lb.len() as f64) / ratio) as usize;
            if raw.len() < lb_len_at_sr {
                raw.resize(lb_len_at_sr, 0.0);
            }
            for (i, sample) in raw.iter_mut().enumerate().take(lb_len_at_sr) {
                let src_idx = ((i as f64) * ratio) as usize;
                if let Some(&v) = lb.get(src_idx) {
                    *sample = (*sample + v).clamp(-1.0, 1.0);
                }
            }
        }

        if raw.len() < (sr as usize / 10) {
            return Ok(None);
        }

        if !condition_and_gate_pcm_in_place(&mut raw, sr) {
            return Ok(None);
        }

        let seq = CAPTURE_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("ducttape-capture-{seq}.wav"));
        let spec = hound::WavSpec {
            channels: 1,
            sample_rate: sr,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(&path, spec).map_err(|e| e.to_string())?;
        for sample in raw {
            let clamped = (sample.clamp(-1.0, 1.0) * i16::MAX as f32) as i16;
            writer.write_sample(clamped).map_err(|e| e.to_string())?;
        }
        writer.finalize().map_err(|e| e.to_string())?;
        Ok(Some(path))
    }

    pub fn cancel(&self) {
        self.recording.store(false, Ordering::SeqCst);
        if let Some(handle) = self.worker.lock().unwrap().take() {
            let _ = handle.join();
        }
        if let Some(lb_handle) = self.loopback_worker.lock().unwrap().take() {
            let _ = lb_handle.join();
        }
        *self.samples.lock().unwrap() = Vec::new();
        *self.loopback_samples.lock().unwrap() = Vec::new();
    }
}
