use std::collections::HashSet;
#[cfg(test)]
use std::fs;
use std::path::Path;
#[cfg(any(target_os = "android", test))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(target_os = "android", target_os = "linux", test))]
use std::time::{Duration, Instant};

use ebur128::{EbuR128, Mode};
use serde::Serialize;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{CODEC_TYPE_NULL, Decoder, DecoderOptions};
use symphonia::core::errors::Error as DecodeError;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use symphonia::core::units::Time;
use tauri::{AppHandle, Emitter, Manager};

use crate::catalog::{Catalog, TrackRow};
use crate::library;

pub const PROGRESS_EVENT: &str = "loudness-scan";
#[cfg(target_os = "android")]
const FINISHED_EVENT: &str = "loudness-finished";

#[cfg(any(target_os = "android", target_os = "linux", test))]
const ANALYSIS_SLICE: Duration = Duration::from_millis(10);
#[cfg(any(target_os = "android", target_os = "linux"))]
const PLAYBACK_YIELD: Duration = Duration::from_millis(40);
const LONG_FORM_MS: u64 = 30 * 60 * 1_000;
const SAMPLE_COUNT: u64 = 12;
const SAMPLE_SECONDS: u64 = 5;
const FINGERPRINT_DIFFERENCE: f64 = 0.07;

#[cfg(any(target_os = "android", test))]
#[derive(Default)]
pub struct PlaybackActivity(AtomicBool);

#[cfg(any(target_os = "android", test))]
impl PlaybackActivity {
    fn set_playing(&self, playing: bool) {
        self.0.store(playing, Ordering::Relaxed);
    }

    fn is_playing(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }
}

#[cfg(target_os = "android")]
#[tauri::command]
pub fn report_playback_activity(activity: tauri::State<'_, PlaybackActivity>, playing: bool) {
    activity.set_playing(playing);
}

#[cfg(any(target_os = "android", target_os = "linux", test))]
struct AnalysisThrottle {
    started: Instant,
}

#[cfg(any(target_os = "android", target_os = "linux", test))]
impl AnalysisThrottle {
    fn new(now: Instant) -> Self {
        Self { started: now }
    }

    fn should_yield(&mut self, now: Instant, playing: impl FnOnce() -> bool) -> bool {
        if now.saturating_duration_since(self.started) < ANALYSIS_SLICE {
            return false;
        }
        self.started = now;
        playing()
    }

    fn reset(&mut self, now: Instant) {
        self.started = now;
    }
}

#[cfg(any(target_os = "android", test))]
#[derive(Default)]
struct AnalysisQueue {
    running: bool,
    again: bool,
}

#[cfg(any(target_os = "android", test))]
impl AnalysisQueue {
    fn request(&mut self) -> bool {
        if self.running {
            self.again = true;
            false
        } else {
            self.running = true;
            true
        }
    }

    fn advance(&mut self) -> bool {
        if self.again {
            self.again = false;
            true
        } else {
            self.running = false;
            false
        }
    }
}

#[cfg(target_os = "android")]
static ANALYSIS_QUEUE: std::sync::Mutex<AnalysisQueue> =
    std::sync::Mutex::new(AnalysisQueue { running: false, again: false });

#[cfg(target_os = "android")]
pub(crate) fn schedule(app: &AppHandle, guard: crate::library_work::Guard) {
    let mut queue = ANALYSIS_QUEUE.lock().unwrap_or_else(|error| error.into_inner());
    if !queue.request() {
        return;
    }
    drop(queue);

    guard.label("Analysing song loudness");
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("loudness-analysis".into())
        .spawn(move || {
            let _guard = guard;
            loop {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    analyse_with(&handle, &[], true)
                }));
                let mut queue = ANALYSIS_QUEUE.lock().unwrap_or_else(|error| error.into_inner());
                if result.is_err() {
                    eprintln!("loudness analysis stopped unexpectedly");
                    queue.again = false;
                }
                if !queue.advance() {
                    let _ = handle.emit(FINISHED_EVENT, ());
                    break;
                }
            }
        });
    if let Err(error) = spawned {
        let mut queue = ANALYSIS_QUEUE.lock().unwrap_or_else(|error| error.into_inner());
        *queue = AnalysisQueue::default();
        let _ = app.emit(FINISHED_EVENT, ());
        eprintln!("loudness analysis could not start: {error}");
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoudnessUpdate {
    pub id: String,
    pub lufs: f32,
    pub peak: Option<f32>,
    /// Songs handled so far, including this one.
    pub done: usize,
    /// How many songs needed a reading when the pass started.
    pub total: usize,
    /// Songs the library already had a reading for.
    pub skipped: usize,
    pub failures: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoudnessOutcome {
    pub measured: usize,
    pub skipped: usize,
    pub failures: Vec<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct Measurement {
    pub lufs: f32,
    pub peak: f32,
    pub bytes: u64,
}

struct Audio {
    bytes: u64,
    format: Box<dyn FormatReader>,
    decoder: Box<dyn Decoder>,
    track_id: u32,
}

pub fn measure(path: &Path) -> Result<Measurement, String> {
    measure_with(path, || {})
}

fn open_audio(path: &Path) -> Result<Audio, String> {
    let file =
        crate::audio_io::open(path).map_err(|e| format!("could not open {}: {e}", path.display()))?;
    let bytes = file.metadata()
        .map_err(|e| format!("could not read {}: {e}", path.display()))?
        .len();
    let stream = MediaSourceStream::new(Box::new(file), Default::default());

    // The extension is only a hint; the probe reads the file to be sure.
    let mut hint = Hint::new();
    if let Some(extension) = path.extension().and_then(|value| value.to_str()) {
        hint.with_extension(extension);
    }

    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            stream,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| format!("could not read {}: {e}", path.display()))?;

    let format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|track| track.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| format!("{} has no audio track", path.display()))?;
    let track_id = track.id;
    let params = track.codec_params.clone();

    let decoder = symphonia::default::get_codecs()
        .make(&params, &DecoderOptions::default())
        .map_err(|e| format!("could not decode {}: {e}", path.display()))?;

    Ok(Audio { bytes, format, decoder, track_id })
}

#[cfg(test)]
pub(crate) fn audio_digest(path: &Path) -> Result<blake3::Hash, String> {
    audio_signature_with(path, || Ok(())).map(|audio| audio.digest)
}

pub(crate) struct AudioSignature {
    digest: blake3::Hash,
    fingerprint: Vec<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum AudioMatch {
    Different,
    Recording,
    Exact,
}

impl AudioSignature {
    pub(crate) fn compare(&self, other: &Self) -> AudioMatch {
        if self.digest == other.digest {
            return AudioMatch::Exact;
        }
        let longest = self.fingerprint.len().max(other.fingerprint.len());
        if self.fingerprint.is_empty() || other.fingerprint.is_empty() || longest > 16_000 {
            return AudioMatch::Different;
        }
        // Repeated sections can make the aligner choose the wrong starting point.
        let overlap = self.fingerprint.len().min(other.fingerprint.len());
        let aligned_error: u64 = self.fingerprint.iter().zip(&other.fingerprint)
            .map(|(left, right)| u64::from((left ^ right).count_ones()))
            .sum();
        let aligned_difference = ((longest - overlap) as f64 + aligned_error as f64 / 32.0) / longest as f64;
        if aligned_difference <= FINGERPRINT_DIFFERENCE {
            return AudioMatch::Recording;
        }
        let config = rusty_chromaprint::Configuration::preset_test2();
        let Ok(segments) = rusty_chromaprint::match_fingerprints(&self.fingerprint, &other.fingerprint, &config) else {
            return AudioMatch::Different;
        };
        let matched: usize = segments.iter().map(|segment| segment.items_count).sum();
        let error: f64 = segments.iter().map(|segment| segment.items_count as f64 * segment.score / 32.0).sum();
        let difference = (longest.saturating_sub(matched) as f64 + error) / longest as f64;
        if difference <= FINGERPRINT_DIFFERENCE { AudioMatch::Recording } else { AudioMatch::Different }
    }
}

pub(crate) fn audio_signature_with(path: &Path, mut checkpoint: impl FnMut() -> Result<(), String>) -> Result<AudioSignature, String> {
    let Audio { mut format, mut decoder, track_id, .. } = open_audio(path)?;
    let mut hasher = blake3::Hasher::new();
    let config = rusty_chromaprint::Configuration::preset_test2();
    let mut fingerprinter = None;
    let mut buffer: Option<SampleBuffer<f32>> = None;
    let mut shape = None;
    let mut samples_read = 0usize;
    let mut audible_samples = 0usize;
    let mut audible = false;
    loop {
        checkpoint()?;
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(DecodeError::IoError(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(format!("could not read audio: {error}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = decoder.decode(&packet).map_err(|error| format!("could not decode audio: {error}"))?;
        let spec = *decoded.spec();
        let current = (spec.rate, spec.channels.count());
        if shape.is_some_and(|previous| previous != current) {
            return Err("the audio format changes within the song".to_string());
        }
        if shape.is_none() {
            hasher.update(&spec.rate.to_le_bytes());
            hasher.update(&(spec.channels.count() as u64).to_le_bytes());
            shape = Some(current);
            let mut printer = rusty_chromaprint::Fingerprinter::new(&config);
            if printer.start(spec.rate, current.1 as u32).is_ok() {
                fingerprinter = Some(printer);
            }
        }
        if buffer.as_ref().is_none_or(|samples| samples.capacity() < decoded.capacity() * current.1) {
            buffer = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let samples = buffer.as_mut().expect("sample buffer was created");
        samples.copy_interleaved_ref(decoded);
        let mut bytes = Vec::with_capacity(samples.samples().len() * 4);
        for sample in samples.samples() {
            audible |= sample.abs() > 0.0001;
            audible_samples += usize::from(sample.abs() > 0.001);
            bytes.extend_from_slice(&sample.to_bits().to_le_bytes());
        }
        if let Some(printer) = &mut fingerprinter {
            let pcm: Vec<i16> = samples.samples().iter()
                .map(|sample| (sample.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16)
                .collect();
            printer.consume(&pcm);
        }
        samples_read += samples.samples().len();
        hasher.update(&bytes);
    }
    if samples_read == 0 || !audible {
        return Err("the audio has no audible samples to compare".to_string());
    }
    let mut fingerprint = Vec::new();
    if let (Some(mut printer), Some((rate, channels))) = (fingerprinter, shape) {
        if samples_read as u64 >= u64::from(rate) * channels as u64 * 20
            && audible_samples >= samples_read / 20
        {
            checkpoint()?;
            printer.finish();
            let values = printer.fingerprint();
            if values.iter().copied().collect::<HashSet<_>>().len() >= 10 {
                fingerprint.extend_from_slice(values);
            }
        }
    }
    Ok(AudioSignature { digest: hasher.finalize(), fingerprint })
}

fn measure_with(path: &Path, mut checkpoint: impl FnMut()) -> Result<Measurement, String> {
    measure_with_limit(path, None, &mut checkpoint)?
        .ok_or_else(|| format!("could not finish measuring {}", path.display()))
}

fn measure_with_limit(
    path: &Path,
    max_seconds: Option<u64>,
    mut checkpoint: impl FnMut(),
) -> Result<Option<Measurement>, String> {
    let Audio { bytes, mut format, mut decoder, track_id } = open_audio(path)?;
    let mut meter: Option<EbuR128> = None;
    let mut buffer: Option<SampleBuffer<f32>> = None;
    let mut frames = 0u64;

    loop {
        checkpoint();
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            // The stream ran out, or a packet is damaged. Either way, what has
            // been read so far still stands.
            Err(_) => break,
        };
        if packet.track_id() != track_id {
            continue;
        }

        let decoded = match decoder.decode(&packet) {
            Ok(decoded) => decoded,
            // One bad packet is not a reason to give up on the file.
            Err(DecodeError::DecodeError(_)) => continue,
            Err(_) => break,
        };

        let spec = *decoded.spec();
        if meter.is_none() {
            meter = Some(
                EbuR128::new(
                    spec.channels.count() as u32,
                    spec.rate,
                    Mode::I | Mode::TRUE_PEAK,
                )
                .map_err(|e| format!("could not measure {}: {e}", path.display()))?,
            );
        }
        let Some(meter) = meter.as_mut() else {
            break;
        };
        // A stream that changes shape part way through: keep what was measured.
        if meter.rate() != spec.rate || meter.channels() != spec.channels.count() as u32 {
            break;
        }

        if buffer.is_none() {
            buffer = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
        }
        let Some(samples) = buffer.as_mut() else {
            break;
        };
        samples.copy_interleaved_ref(decoded);

        let interleaved = samples.samples();
        if meter.add_frames_f32(interleaved).is_err() {
            break;
        }
        frames += (interleaved.len() / spec.channels.count()) as u64;
        if max_seconds.is_some_and(|seconds| frames > u64::from(spec.rate) * seconds) {
            return Ok(None);
        }
    }

    let Some(meter) = meter else {
        return Err(format!("{} has nothing to decode", path.display()));
    };
    if frames == 0 {
        return Err(format!("{} has nothing to decode", path.display()));
    }

    let lufs = meter
        .loudness_global()
        .map_err(|e| format!("could not measure {}: {e}", path.display()))?;
    // Silence measures as negative infinity, which is not a gain to play at.
    if !lufs.is_finite() {
        return Err(format!("{} is silent", path.display()));
    }

    let peak = (0..meter.channels())
        .filter_map(|channel| meter.true_peak(channel).ok())
        .fold(0.0f64, f64::max);

    Ok(Some(Measurement {
        lufs: lufs as f32,
        peak: peak as f32,
        bytes,
    }))
}

fn estimate_with(
    path: &Path,
    duration_ms: u64,
    mut checkpoint: impl FnMut(),
) -> Result<(f32, u64), String> {
    match estimate_sections(path, duration_ms, true, &mut checkpoint) {
        Ok(reading) => Ok(reading),
        Err(SampleError::Seek) => estimate_sections(path, duration_ms, false, &mut checkpoint)
            .map_err(|error| error.message(path)),
        Err(error) => Err(error.message(path)),
    }
}

enum SampleError {
    Seek,
    Other(String),
}

impl SampleError {
    fn message(self, path: &Path) -> String {
        match self {
            Self::Seek => format!("could not seek {}", path.display()),
            Self::Other(message) => message,
        }
    }
}

fn estimate_sections(
    path: &Path,
    duration_ms: u64,
    distributed: bool,
    checkpoint: &mut impl FnMut(),
) -> Result<(f32, u64), SampleError> {
    let Audio { bytes, mut format, mut decoder, track_id } = open_audio(path).map_err(SampleError::Other)?;
    // MP4 seeking also seeks auxiliary tracks, which may end before the audio.
    let distributed = distributed && duration_ms > 0 && format.tracks().len() == 1;
    let count = if distributed { SAMPLE_COUNT } else { 1 };
    let seconds = if distributed { SAMPLE_SECONDS } else { SAMPLE_COUNT * SAMPLE_SECONDS };
    let mut meters = Vec::with_capacity(count as usize);
    let mut buffer: Option<SampleBuffer<f32>> = None;

    for segment in 0..count {
        if distributed {
            let position_ms = (u128::from(duration_ms.saturating_sub(SAMPLE_SECONDS * 1_000))
                * u128::from(segment * 2 + 1)
                / u128::from(SAMPLE_COUNT * 2)) as u64;
            let time = Time::new(position_ms / 1_000, (position_ms % 1_000) as f64 / 1_000.0);
            format
                .seek(SeekMode::Coarse, SeekTo::Time { time, track_id: Some(track_id) })
                .map_err(|_| SampleError::Seek)?;
            decoder.reset();
        }

        let mut meter: Option<EbuR128> = None;
        let mut seeded = 0u64;
        let mut measured = 0u64;
        let mut packets = 0u32;

        loop {
            packets += 1;
            if packets > 20_000 {
                return Err(SampleError::Other(format!("could not finish a sample from {}", path.display())));
            }
            checkpoint();
            let packet = match format.next_packet() {
                Ok(packet) => packet,
                Err(DecodeError::IoError(error))
                    if duration_ms == 0 && !distributed && measured > 0
                        && error.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(error) => return Err(SampleError::Other(
                    format!("could not read a sample from {}: {error}", path.display())
                )),
            };
            if packet.track_id() != track_id {
                continue;
            }
            let decoded = decoder.decode(&packet)
                .map_err(|e| SampleError::Other(format!("could not decode a sample from {}: {e}", path.display())))?;
            let spec = *decoded.spec();
            let channels = spec.channels.count();
            if meter.is_none() {
                meter = Some(EbuR128::new(channels as u32, spec.rate, Mode::I)
                    .map_err(|e| SampleError::Other(format!("could not measure {}: {e}", path.display())))?);
            }
            let meter = meter.as_mut().expect("meter was created");
            if meter.rate() != spec.rate || meter.channels() != channels as u32 {
                return Err(SampleError::Other(format!("the audio format changed while measuring {}", path.display())));
            }
            if buffer.as_ref().is_none_or(|samples| samples.capacity() < decoded.capacity() * channels) {
                buffer = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
            }
            let samples = buffer.as_mut().expect("buffer was created");
            samples.copy_interleaved_ref(decoded);
            let interleaved = samples.samples();
            let available = (interleaved.len() / channels) as u64;
            let warmup = (u64::from(spec.rate) / 10).saturating_sub(seeded).min(available);
            let take = (u64::from(spec.rate) * seconds)
                .saturating_sub(measured)
                .min(available - warmup);
            let split = warmup as usize * channels;
            let end = split + take as usize * channels;
            meter.seed_frames_f32(&interleaved[..split])
                .and_then(|()| meter.add_frames_f32(&interleaved[split..end]))
                .map_err(|e| SampleError::Other(format!("could not measure {}: {e}", path.display())))?;
            seeded += warmup;
            measured += take;
            if measured == u64::from(spec.rate) * seconds {
                break;
            }
        }
        meters.push(meter.expect("a sample was measured"));
    }

    let lufs = EbuR128::loudness_global_multiple(meters.iter())
        .map_err(|e| SampleError::Other(format!("could not measure {}: {e}", path.display())))?;
    if !lufs.is_finite() {
        return Err(SampleError::Other(format!("{} is silent in the sampled sections", path.display())));
    }
    Ok((lufs as f32, bytes))
}

fn sampled(row: &TrackRow) -> bool {
    row.duration_ms == 0 || row.duration_ms > LONG_FORM_MS
}

fn attempt_key(row: &TrackRow) -> String {
    format!("loudness-attempt:{}", row.id)
}

fn estimate_key(row: &TrackRow) -> String {
    format!("loudness-estimate:{}", row.id)
}

fn attempt_stamp(row: &TrackRow) -> String {
    format!("1:{}:{}:{}", row.bytes, row.modified_ms, row.rel_path)
}

fn should_attempt_automatically(catalog: &Catalog, row: &TrackRow) -> bool {
    catalog.meta(&attempt_key(row)).as_deref() != Some(attempt_stamp(row).as_str())
}

/// Songs whose file is not the one the library measured last time.
fn pending<'a>(catalog: &Catalog, rows: &[&'a TrackRow], exact: bool) -> Vec<&'a TrackRow> {
    rows.iter()
        .copied()
        .filter(|row| {
            row.loudness_bytes != Some(row.bytes) || (exact && row.peak.is_none())
                || (row.peak.is_none() && row.lufs.is_some()
                    && catalog.meta(&estimate_key(row))
                        .is_some_and(|stamp| stamp != attempt_stamp(row)))
        })
        .collect()
}

pub(crate) fn analyse(app: &AppHandle, track_ids: &[String]) -> LoudnessOutcome {
    analyse_with(app, track_ids, false)
}

fn analyse_with(app: &AppHandle, track_ids: &[String], background: bool) -> LoudnessOutcome {
    let _work = crate::profiles::Work::start();
    #[cfg(not(any(target_os = "android", target_os = "linux")))]
    let _ = background;
    #[cfg(target_os = "linux")]
    let diagnostics = app.try_state::<crate::diagnostics::Diagnostics>();
    #[cfg(target_os = "linux")]
    let analysis = diagnostics
        .as_ref()
        .map(|diagnostics| diagnostics.loudness_start(background));
    let Ok(root) = library::library_root(app) else {
        return LoudnessOutcome::default();
    };
    let catalog = app.state::<Catalog>();

    let Ok(rows) = catalog.tracks() else {
        return LoudnessOutcome::default();
    };

    let wanted: Vec<&TrackRow> = if track_ids.is_empty() {
        rows.iter().collect()
    } else {
        let asked: HashSet<&str> = track_ids.iter().map(String::as_str).collect();
        rows.iter().filter(|row| asked.contains(row.id.as_str())).collect()
    };

    let todo: Vec<_> = pending(&catalog, &wanted, !background).into_iter()
        .filter(|row| !background || should_attempt_automatically(&catalog, row))
        .collect();
    let total = todo.len();
    let skipped = wanted.len() - total;
    #[cfg(target_os = "linux")]
    if let Some(analysis) = &analysis {
        analysis.set_total(total);
    }
    let mut measured = 0usize;
    let mut failures = Vec::new();

    #[cfg(target_os = "android")]
    let activity = app.state::<PlaybackActivity>();
    #[cfg(any(target_os = "android", target_os = "linux"))]
    let mut throttle = AnalysisThrottle::new(Instant::now());

    for (position, row) in todo.iter().enumerate() {
        let path = match library::audio_file(&root, row) {
            Ok(path) => path,
            Err(error) => {
                failures.push(error);
                continue;
            }
        };
        let sampled = background && sampled(row);
        let mut attempted = false;
        #[cfg(any(target_os = "android", target_os = "linux"))]
        let mut checkpoint = || {
            if background && throttle.should_yield(Instant::now(), || {
                #[cfg(target_os = "android")]
                { activity.is_playing() }
                #[cfg(target_os = "linux")]
                { true }
            }) {
                std::thread::sleep(PLAYBACK_YIELD);
                throttle.reset(Instant::now());
            }
        };
        #[cfg(not(any(target_os = "android", target_os = "linux")))]
        let mut checkpoint = || {};

        let mut sample = |duration_ms, checkpoint: &mut _| {
            let stamp = crate::identity::stamp_of(&path);
            match stamp {
                Ok(stamp) if stamp.bytes == row.bytes && stamp.modified_ms == row.modified_ms => {
                    attempted = true;
                    estimate_with(&path, duration_ms, checkpoint).and_then(|(lufs, bytes)| {
                        if crate::identity::stamp_of(&path).ok() != Some(stamp) {
                            return Err(format!("{} changed while it was being measured", path.display()));
                        }
                        Ok((lufs, None, bytes))
                    })
                }
                _ => Err(format!("{} changed since the last scan", path.display())),
            }
        };
        let reading = if sampled {
            sample(row.duration_ms, &mut checkpoint)
        } else if background {
            let limit = (row.duration_ms.saturating_add(999) / 1_000)
                .saturating_mul(2).clamp(120, LONG_FORM_MS / 1_000);
            match measure_with_limit(&path, Some(limit), &mut checkpoint) {
                Ok(Some(reading)) => Ok((reading.lufs, Some(reading.peak), reading.bytes)),
                Ok(None) => sample(0, &mut checkpoint),
                Err(error) => Err(error),
            }
        } else {
            measure_with(&path, &mut checkpoint)
                .map(|reading| (reading.lufs, Some(reading.peak), reading.bytes))
        };

        match reading {
            Ok((lufs, peak, bytes)) => {
                let saved = match peak {
                    Some(peak) => catalog.set_loudness(&row.id, lufs, peak, bytes).map(|()| true),
                    None => catalog.set_loudness_estimate(row, lufs, &attempt_stamp(row)),
                };
                if !matches!(saved, Ok(true)) {
                    #[cfg(target_os = "linux")]
                    if let Some(analysis) = &analysis {
                        analysis.finished(false);
                    }
                    failures.push(format!("{} could not be saved", row.title));
                    continue;
                }
                measured += 1;
                #[cfg(target_os = "linux")]
                if let Some(analysis) = &analysis {
                    analysis.finished(true);
                }
                let _ = app.emit(
                    PROGRESS_EVENT,
                    LoudnessUpdate {
                        id: row.id.clone(),
                        lufs,
                        peak,
                        done: position + 1,
                        total,
                        skipped,
                        failures: failures.clone(),
                    },
                );
            }
            Err(error) => {
                if attempted
                    && crate::identity::stamp_of(&path).is_ok_and(|stamp|
                        stamp.bytes == row.bytes && stamp.modified_ms == row.modified_ms)
                {
                    if let Err(save_error) = catalog.mark_loudness_attempt(row, &attempt_stamp(row)) {
                        eprintln!("{save_error}");
                    }
                }
                #[cfg(target_os = "linux")]
                if let Some(analysis) = &analysis {
                    analysis.finished(false);
                }
                failures.push(error);
            }
        }
    }

    LoudnessOutcome {
        measured,
        skipped,
        failures,
    }
}

#[tauri::command]
pub async fn analyse_loudness(app: AppHandle, track_ids: Vec<String>) -> Result<LoudnessOutcome, String> {
    // The catalog is reached through the handle inside the blocking closure: a
    // state guard cannot cross an await.
    let handle = app.clone();
    let work = crate::profiles::Work::try_start()?;
    Ok(tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        #[cfg(target_os = "android")]
        let _guard = crate::library_work::Guard::start(&handle, "Analysing song loudness");
        analyse_with(&handle, &track_ids, true)
    })
    .await
    .unwrap_or_else(|error| LoudnessOutcome {
        measured: 0,
        skipped: 0,
        failures: vec![format!("the analysis stopped unexpectedly: {error}")],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn playback_activity_follows_play_and_pause() {
        let activity = PlaybackActivity::default();
        assert!(!activity.is_playing());
        activity.set_playing(true);
        assert!(activity.is_playing());
        activity.set_playing(false);
        assert!(!activity.is_playing());
    }

    #[test]
    fn overlapping_analysis_requests_are_coalesced_and_retried() {
        let mut queue = AnalysisQueue::default();
        assert!(queue.request());
        assert!(!queue.request());
        assert!(!queue.request());
        assert!(queue.advance());
        assert!(!queue.advance());
        assert!(queue.request());
        assert!(!queue.advance());
    }

    #[test]
    fn analysis_only_yields_after_a_work_slice_while_playing() {
        let start = Instant::now();
        let mut throttle = AnalysisThrottle::new(start);
        assert!(!throttle.should_yield(start + Duration::from_millis(9), || panic!("too early")));
        assert!(throttle.should_yield(start + Duration::from_millis(10), || true));
        throttle.reset(start + Duration::from_millis(50));
        assert!(!throttle.should_yield(start + Duration::from_millis(59), || panic!("too early")));
        assert!(!throttle.should_yield(start + Duration::from_millis(60), || false));
        assert!(!throttle.should_yield(start + Duration::from_millis(69), || panic!("too early")));
        assert!(throttle.should_yield(start + Duration::from_millis(70), || true));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wave-loudness-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A stereo 16-bit WAV holding a sine at `amplitude` for `seconds`.
    fn write_sine(path: &Path, amplitude: f32, seconds: f32) {
        const RATE: u32 = 44_100;
        const CHANNELS: u16 = 2;
        // An exact eighth of the rate, so the samples land on the sine's peaks.
        const HZ: f32 = RATE as f32 / 8.0;

        let frames = (RATE as f32 * seconds) as usize;
        let mut data = Vec::with_capacity(frames * 4);
        for frame in 0..frames {
            let angle = std::f32::consts::TAU * HZ * frame as f32 / RATE as f32;
            let value = (amplitude * angle.sin() * f32::from(i16::MAX)) as i16;
            for _ in 0..CHANNELS {
                data.extend_from_slice(&value.to_le_bytes());
            }
        }

        let mut file = Vec::new();
        file.extend_from_slice(b"RIFF");
        file.extend_from_slice(&((36 + data.len()) as u32).to_le_bytes());
        file.extend_from_slice(b"WAVE");
        file.extend_from_slice(b"fmt ");
        file.extend_from_slice(&16u32.to_le_bytes());
        file.extend_from_slice(&1u16.to_le_bytes());
        file.extend_from_slice(&CHANNELS.to_le_bytes());
        file.extend_from_slice(&RATE.to_le_bytes());
        file.extend_from_slice(&(RATE * u32::from(CHANNELS) * 2).to_le_bytes());
        file.extend_from_slice(&(CHANNELS * 2).to_le_bytes());
        file.extend_from_slice(&16u16.to_le_bytes());
        file.extend_from_slice(b"data");
        file.extend_from_slice(&(data.len() as u32).to_le_bytes());
        file.extend_from_slice(&data);

        fs::write(path, &file).unwrap();
    }

    #[cfg(desktop)]
    fn write_music(path: &Path, seed: usize, repeating: bool) {
        const RATE: u32 = 16_000;
        const SECONDS: u32 = 45;
        let size = RATE * SECONDS * 2;
        let mut file = Vec::with_capacity(size as usize + 44);
        file.extend_from_slice(b"RIFF");
        file.extend_from_slice(&(size + 36).to_le_bytes());
        file.extend_from_slice(b"WAVEfmt ");
        file.extend_from_slice(&16u32.to_le_bytes());
        file.extend_from_slice(&1u16.to_le_bytes());
        file.extend_from_slice(&1u16.to_le_bytes());
        file.extend_from_slice(&RATE.to_le_bytes());
        file.extend_from_slice(&(RATE * 2).to_le_bytes());
        file.extend_from_slice(&2u16.to_le_bytes());
        file.extend_from_slice(&16u16.to_le_bytes());
        file.extend_from_slice(b"data");
        file.extend_from_slice(&size.to_le_bytes());
        let notes = [196.0f32, 220.0, 247.0, 262.0, 294.0, 330.0, 349.0, 392.0, 440.0, 494.0, 523.0];
        let mut state = seed as u32 + 1;
        let sequence: Vec<_> = (0..SECONDS * 2).map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            notes[(state >> 16) as usize % notes.len()]
        }).collect();
        for frame in 0..RATE * SECONDS {
            let section = frame as usize / 8_000;
            let note = if repeating { notes[(section * 7 + section / 3) % notes.len()] } else { sequence[section] };
            let time = frame as f32 / RATE as f32;
            let angle = std::f32::consts::TAU * note * time;
            let envelope = 0.35 + 0.15 * (time * 2.3).sin();
            let sample = (envelope * (angle.sin() + 0.3 * (angle * 2.0).sin()) * f32::from(i16::MAX)) as i16;
            file.extend_from_slice(&sample.to_le_bytes());
        }
        fs::write(path, file).unwrap();
    }

    #[cfg(desktop)]
    #[test]
    fn recording_fingerprints_match_reencodes_but_not_other_or_truncated_audio() {
        let Some(ffmpeg) = crate::tools::find_tool("ffmpeg") else { return };
        let root = tempfile::tempdir().unwrap();
        let original = root.path().join("original.wav");
        let different = root.path().join("different.wav");
        let repeating = root.path().join("repeating.wav");
        let repeating_mp3 = root.path().join("repeating.mp3");
        let mp3 = root.path().join("encoded.mp3");
        let aac = root.path().join("encoded.m4a");
        let truncated = root.path().join("truncated.mp3");
        write_music(&original, 0, false);
        write_music(&different, 4, false);
        write_music(&repeating, 0, true);
        for (input, path, extra) in [
            (&original, &mp3, vec!["-ac", "2", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k"]),
            (&original, &aac, vec!["-c:a", "aac", "-b:a", "96k"]),
            (&original, &truncated, vec!["-t", "30", "-c:a", "libmp3lame", "-b:a", "128k"]),
            (&repeating, &repeating_mp3, vec!["-ac", "2", "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k"]),
        ] {
            let status = std::process::Command::new(&ffmpeg)
                .args(["-nostdin", "-loglevel", "error", "-i"]).arg(input)
                .args(extra).arg(path).status().unwrap();
            assert!(status.success());
        }
        let signature = |path: &Path| audio_signature_with(path, || Ok(())).unwrap();
        let saved = signature(&original);
        assert_eq!(saved.compare(&signature(&original)), AudioMatch::Exact);
        let encoded = signature(&mp3);
        let segments = rusty_chromaprint::match_fingerprints(&saved.fingerprint, &encoded.fingerprint, &rusty_chromaprint::Configuration::preset_test2()).unwrap();
        assert_eq!(saved.compare(&encoded), AudioMatch::Recording, "fingerprint lengths: {} and {}; segments: {segments:?}", saved.fingerprint.len(), encoded.fingerprint.len());
        let encoded_aac = signature(&aac);
        let segments = rusty_chromaprint::match_fingerprints(&saved.fingerprint, &encoded_aac.fingerprint, &rusty_chromaprint::Configuration::preset_test2()).unwrap();
        assert_eq!(saved.compare(&encoded_aac), AudioMatch::Recording, "fingerprint lengths: {} and {}; segments: {segments:?}", saved.fingerprint.len(), encoded_aac.fingerprint.len());
        assert_eq!(saved.compare(&signature(&different)), AudioMatch::Different);
        assert_eq!(saved.compare(&signature(&truncated)), AudioMatch::Different);
        assert_eq!(signature(&repeating).compare(&signature(&repeating_mp3)), AudioMatch::Recording);
        let short = root.path().join("short.wav");
        write_sine(&short, 0.5, 2.0);
        assert!(signature(&short).fingerprint.is_empty());
        let silent = root.path().join("silent.wav");
        write_sine(&silent, 0.0, 25.0);
        assert!(audio_signature_with(&silent, || Ok(())).is_err());
        let quiet = root.path().join("quiet.wav");
        write_sine(&quiet, 0.0002, 25.0);
        assert!(signature(&quiet).fingerprint.is_empty());
    }

    fn row(id: &str, bytes: u64, measured: Option<u64>) -> TrackRow {
        TrackRow {
            id: id.to_string(),
            bytes,
            loudness_bytes: measured,
            peak: measured.map(|_| 0.8),
            ..TrackRow::default()
        }
    }

    #[test]
    fn a_quieter_file_measures_the_expected_number_of_lu_lower() {
        let dir = scratch("level");
        let loud = dir.join("loud.wav");
        let quiet = dir.join("quiet.wav");
        write_sine(&loud, 0.5, 3.0);
        write_sine(&quiet, 0.25, 3.0);

        let loud = measure(&loud).unwrap();
        let quiet = measure(&quiet).unwrap();

        let difference = loud.lufs - quiet.lufs;
        assert!(
            (difference - 6.02).abs() < 0.2,
            "expected about 6 LU between the two, got {difference}"
        );
    }

    #[test]
    fn reports_the_true_peak_it_saw() {
        let dir = scratch("peak");
        let song = dir.join("song.wav");
        write_sine(&song, 0.5, 1.0);

        let reading = measure(&song).unwrap();
        assert!(
            (0.45..0.6).contains(&reading.peak),
            "expected a peak near 0.5, got {}",
            reading.peak
        );
        assert_eq!(reading.bytes, fs::metadata(&song).unwrap().len());
    }

    #[test]
    fn analysis_checks_for_playback_between_packets_without_changing_the_result() {
        let dir = scratch("checkpoints");
        let song = dir.join("song.wav");
        write_sine(&song, 0.5, 1.0);

        let baseline = measure(&song).unwrap();
        let mut checkpoints = 0;
        let reading = measure_with(&song, || checkpoints += 1).unwrap();
        assert!(checkpoints > 1);
        assert_eq!(reading.bytes, baseline.bytes);
        assert_eq!(reading.lufs, baseline.lufs);
        assert_eq!(reading.peak, baseline.peak);
    }

    #[test]
    fn estimates_a_recording_from_separate_bounded_sections() {
        let dir = scratch("long-sections");
        let song = dir.join("song.wav");
        write_sine(&song, 0.5, 120.0);
        let mut wav = fs::read(&song).unwrap();
        for sample in wav[44..44 + 60 * 44_100 * 4].chunks_exact_mut(2) {
            let value = i16::from_le_bytes([sample[0], sample[1]]) / 2;
            sample.copy_from_slice(&value.to_le_bytes());
        }
        fs::write(&song, wav).unwrap();

        let mut full_packets = 0;
        let full = measure_with(&song, || full_packets += 1).unwrap();
        let mut sample_packets = 0;
        let (estimated, bytes) = estimate_with(&song, 120_000, || sample_packets += 1).unwrap();
        assert!((estimated - full.lufs).abs() < 0.5, "{estimated} versus {}", full.lufs);
        assert!(sample_packets * 100 < full_packets * 65, "{sample_packets} versus {full_packets}");
        assert_eq!(bytes, full.bytes);
    }

    #[cfg(desktop)]
    #[test]
    fn estimates_a_seekable_aac_audiobook() {
        let Some(ffmpeg) = crate::tools::find_tool("ffmpeg") else { return };
        let dir = scratch("aac-sections");
        let song = dir.join("book.m4b");
        let status = std::process::Command::new(&ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                "sine=frequency=1000:sample_rate=22050:duration=120", "-c:a", "aac", "-f", "ipod"])
            .arg(&song)
            .status()
            .unwrap();
        assert!(status.success());
        let full = measure(&song).unwrap();
        let (estimated, bytes) = estimate_with(&song, 120_000, || {}).unwrap();
        assert!((estimated - full.lufs).abs() < 0.5, "{estimated} versus {}", full.lufs);
        assert_eq!(bytes, full.bytes);
        let (fallback, _) = estimate_with(&song, 480_000, || {}).unwrap();
        assert!((fallback - full.lufs).abs() < 0.5);

        let subtitle = dir.join("short.srt");
        fs::write(&subtitle, "1\n00:00:00,000 --> 00:00:02,000\nChapter\n").unwrap();
        let chapters = dir.join("chapters.m4b");
        let status = std::process::Command::new(&ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-i"])
            .arg(&song)
            .arg("-i").arg(&subtitle)
            .args(["-map", "0:a:0", "-map", "1:s:0", "-c:a", "copy", "-c:s", "mov_text", "-f", "ipod"])
            .arg(&chapters)
            .status()
            .unwrap();
        assert!(status.success());
        let Audio { mut format, track_id, .. } = open_audio(&chapters).unwrap();
        assert_eq!(format.tracks().len(), 2);
        assert!(format.seek(SeekMode::Coarse, SeekTo::Time {
            time: Time::new(10, 0.0), track_id: Some(track_id),
        }).is_err());
        let mut packets = 0;
        let (estimated, bytes) = estimate_with(&chapters, 120_000, || packets += 1).unwrap();
        assert!((estimated - full.lufs).abs() < 0.5, "{estimated} versus {}", full.lufs);
        assert_eq!(bytes, fs::metadata(&chapters).unwrap().len());
        assert!(packets < 5_000, "decoded {packets} packets");
    }

    #[test]
    fn inconclusive_attempts_are_suppressed_until_the_file_changes() {
        let catalog = Catalog::in_memory().unwrap();
        let mut song = row("book", 100, None);
        song.duration_ms = LONG_FORM_MS + 1;
        song.rel_path = "book.m4b".into();
        song.modified_ms = 123;
        catalog.upsert_track(&song).unwrap();
        assert!(should_attempt_automatically(&catalog, &song));
        catalog.mark_loudness_attempt(&song, &attempt_stamp(&song)).unwrap();
        assert!(!should_attempt_automatically(&catalog, &song));
        let stored = catalog.track(&song.id).unwrap().unwrap();
        assert_eq!((stored.lufs, stored.peak, stored.loudness_bytes), (None, None, None));
        assert_eq!(pending(&catalog, &[&song], true).len(), 1);

        song.modified_ms += 1;
        assert!(should_attempt_automatically(&catalog, &song));
        catalog.mark_loudness_attempt(&song, &attempt_stamp(&song)).unwrap();
        assert_ne!(catalog.meta(&attempt_key(&song)).as_deref(), Some(attempt_stamp(&song).as_str()));
        catalog.delete_tracks(&[song.id.clone()]).unwrap();
        assert!(catalog.meta(&attempt_key(&song)).is_none());
    }

    #[test]
    fn an_estimate_is_retried_after_a_same_size_replacement() {
        let catalog = Catalog::in_memory().unwrap();
        let mut song = row("book", 100, None);
        song.duration_ms = LONG_FORM_MS + 1;
        song.modified_ms = 123;
        catalog.upsert_track(&song).unwrap();
        assert!(catalog.set_loudness_estimate(&song, -15.0, &attempt_stamp(&song)).unwrap());
        let stored = catalog.track(&song.id).unwrap().unwrap();
        assert!(pending(&catalog, &[&stored], false).is_empty());

        song.modified_ms += 1;
        catalog.upsert_track(&song).unwrap();
        let changed = catalog.track(&song.id).unwrap().unwrap();
        assert_eq!(pending(&catalog, &[&changed], false).len(), 1);
        catalog.mark_loudness_attempt(&changed, &attempt_stamp(&changed)).unwrap();
        assert!(!should_attempt_automatically(&catalog, &changed));
        assert_eq!(catalog.track(&song.id).unwrap().unwrap().lufs, None);

        assert!(catalog.set_loudness_estimate(&changed, -12.0, &attempt_stamp(&changed)).unwrap());
        catalog.mark_loudness_attempt(&changed, &attempt_stamp(&changed)).unwrap();
        assert_eq!(catalog.track(&song.id).unwrap().unwrap().lufs, Some(-12.0));
        assert!(should_attempt_automatically(&catalog, &changed));
    }

    #[test]
    fn unknown_length_uses_a_bounded_opening_sample() {
        let dir = scratch("unknown-length");
        let song = dir.join("song.wav");
        write_sine(&song, 0.5, 2.0);
        let full = measure(&song).unwrap();
        assert!(measure_with_limit(&song, Some(1), || {}).unwrap().is_none());
        let (estimated, _) = estimate_with(&song, 0, || {}).unwrap();
        assert!((estimated - full.lufs).abs() < 0.5);
        let silent = dir.join("silent.wav");
        write_sine(&silent, 0.0, 2.0);
        assert!(estimate_with(&silent, 0, || {}).is_err());
    }

    #[test]
    fn silent_samples_do_not_claim_the_whole_recording_is_silent() {
        let dir = scratch("silent-sections");
        let song = dir.join("song.wav");
        write_sine(&song, 0.5, 120.0);
        let mut wav = fs::read(&song).unwrap();
        wav[44 + 2 * 44_100 * 4..].fill(0);
        fs::write(&song, wav).unwrap();
        assert!(measure(&song).is_ok());
        assert!(estimate_with(&song, 120_000, || {}).is_err());
    }

    #[test]
    fn silence_is_not_a_reading() {
        let dir = scratch("silence");
        let silent = dir.join("silent.wav");
        write_sine(&silent, 0.0, 1.0);

        assert!(measure(&silent).is_err());
    }

    #[test]
    fn a_file_that_is_not_audio_is_an_error_rather_than_a_panic() {
        let dir = scratch("garbage");
        let broken = dir.join("broken.mp3");
        fs::write(&broken, b"not an mp3 at all").unwrap();

        assert!(measure(&broken).is_err());
    }

    #[test]
    fn only_songs_whose_file_has_changed_are_measured_again() {
        let catalog = Catalog::in_memory().unwrap();
        let unmeasured = row("one", 100, None);
        let measured = row("two", 100, Some(100));
        let replaced = row("three", 200, Some(100));
        let mut estimated = row("four", 100, Some(100));
        estimated.peak = None;

        let rows = vec![&unmeasured, &measured, &replaced, &estimated];
        let todo = pending(&catalog, &rows, false);

        assert_eq!(
            todo.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["one", "three"]
        );
        assert_eq!(
            pending(&catalog, &rows, true).iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["one", "three", "four"]
        );
    }
}
