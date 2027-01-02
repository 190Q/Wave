use std::fs::{self, File};
use std::io::{BufWriter, ErrorKind};
use std::path::Path;
#[cfg(target_os = "android")]
use std::path::PathBuf;

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as DecodeError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;
use tauri::{AppHandle, State};

use crate::catalog::{AudioCut, Catalog, TrackRow};
use crate::{identity, library};

#[tauri::command(async)]
pub fn export_song_audio(
    app: AppHandle,
    catalog: State<'_, Catalog>,
    track_id: String,
    path: String,
    rendered: bool,
) -> Result<(), String> {
    let _work = crate::profiles::Work::try_start()?;
    let _operation = catalog.library_operation();
    let row = track(&catalog, &track_id)?;
    export(&app, &catalog.root(), &row, Path::new(&path), Some(rendered))
}

#[cfg(target_os = "android")]
pub(crate) fn export_to_directory(
    app: &AppHandle,
    catalog: &Catalog,
    track_id: &str,
    dir: &Path,
) -> Result<PathBuf, String> {
    let _operation = catalog.library_operation();
    let row = track(catalog, track_id)?;
    let root = catalog.root();
    let audio = library::audio_file(&root, &row)?;
    let cuts = audio_cuts(&row)?;
    let extension = output_extension(&cuts, &audio)?;
    let title = match &row.artist {
        Some(artist) if !artist.trim().is_empty() => format!("{artist} - {}", row.title),
        _ => row.title.clone(),
    };
    let name = safe_name(&title);
    let target = dir.join(format!("{name}.{extension}"));
    export(app, &root, &row, &target, None)?;
    Ok(target)
}

fn track(catalog: &Catalog, id: &str) -> Result<TrackRow, String> {
    catalog.track(id)?.filter(|row| !row.missing)
        .ok_or_else(|| "That song is no longer in the library.".to_string())
}

fn audio_cuts(row: &TrackRow) -> Result<Vec<AudioCut>, String> {
    row.editor_cuts.as_ref().map(|record| record.audio_cuts(row.duration_ms))
        .transpose().map(Option::unwrap_or_default)
}

fn output_extension(cuts: &[AudioCut], source: &Path) -> Result<String, String> {
    if !cuts.is_empty() {
        return Ok("wav".to_string());
    }
    source.extension().and_then(|value| value.to_str())
        .map(str::to_lowercase)
        .filter(|extension| library::AUDIO_EXTENSIONS.contains(&extension.as_str()))
        .ok_or_else(|| "The audio format is not supported.".to_string())
}

fn export(
    app: &AppHandle,
    root: &Path,
    row: &TrackRow,
    target: &Path,
    expected_rendered: Option<bool>,
) -> Result<(), String> {
    let source = library::audio_file(root, row)?;
    let stamp = identity::stamp_of(&source)?;
    if stamp.bytes == 0 || stamp.bytes != row.bytes || stamp.modified_ms != row.modified_ms {
        return Err("The audio changed since the last scan. Rescan the library and try again.".to_string());
    }
    library::verify_cut_source(root, row)?;
    let cuts = audio_cuts(row)?;
    if expected_rendered.is_some_and(|expected| expected != !cuts.is_empty()) {
        return Err("The song's cuts changed. Open sharing again and try again.".to_string());
    }
    let extension = output_extension(&cuts, &source)?;
    if !target.extension().and_then(|value| value.to_str()).is_some_and(|value| value.eq_ignore_ascii_case(&extension)) {
        return Err(format!("Save this audio with the .{extension} extension."));
    }
    if fs::canonicalize(target).ok().zip(fs::canonicalize(&*source).ok())
        .is_some_and(|(target, source)| target == source) {
        return Err("Choose a different file so the library audio is not overwritten.".to_string());
    }
    let parent = target.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let staged = tempfile::Builder::new().prefix(".wave-share-").suffix(&format!(".{extension}"))
        .tempfile_in(parent).map_err(|error| format!("Could not prepare the audio file: {error}"))?
        .into_temp_path();
    if cuts.is_empty() {
        let mut input = crate::audio_io::open(&source).map_err(|error| format!("Could not read the audio: {error}"))?;
        let mut output = File::create(&staged).map_err(|error| format!("Could not prepare the audio file: {error}"))?;
        std::io::copy(&mut input, &mut output).map_err(|error| format!("Could not copy the audio: {error}"))?;
    } else {
        if let Err(error) = render_cuts(&source, &staged, &cuts) {
            let error = match error {
                RenderError::Failed(error) => return Err(error),
                RenderError::Unsupported(error) => error,
            };
            #[cfg(desktop)]
            render_with_ffmpeg(app, &source, &staged, &cuts).map_err(|fallback| format!("{error} {fallback}"))?;
            #[cfg(target_os = "android")]
            {
                let reference = library::audio_reference(root, row)?
                    .unwrap_or_else(|| source.to_string_lossy().into_owned());
                crate::share::render_song_audio(app, &reference, &staged, &cuts)
                    .map_err(|fallback| format!("{error} {fallback}"))?;
            }
            #[cfg(all(not(desktop), not(target_os = "android")))]
            return Err(error);
        }
        let _ = crate::song_editor::preserve_tags(&source, &staged, row);
    }
    if identity::stamp_of(&source)? != stamp {
        return Err("The audio changed while it was being shared. Try again.".to_string());
    }
    if !cuts.is_empty() {
        library::verify_cut_source(root, row)?;
    }
    staged.persist(target).map_err(|error| format!("Could not save the audio file: {error}"))?;
    Ok(())
}

#[derive(Debug)]
enum RenderError {
    Unsupported(String),
    Failed(String),
}

impl From<String> for RenderError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl From<&str> for RenderError {
    fn from(error: &str) -> Self {
        Self::Failed(error.to_string())
    }
}

fn decode_error(context: &str, error: DecodeError) -> RenderError {
    let unsupported = matches!(error, DecodeError::Unsupported(_));
    let message = format!("{context}: {error}");
    if unsupported { RenderError::Unsupported(message) } else { RenderError::Failed(message) }
}

fn render_cuts(source: &Path, target: &Path, cuts: &[AudioCut]) -> Result<(), RenderError> {
    let file = crate::audio_io::open(source).map_err(|error| format!("Could not read the audio: {error}"))?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(extension) = source.extension().and_then(|value| value.to_str()) {
        hint.with_extension(extension);
    }
    let options = FormatOptions { enable_gapless: true, ..Default::default() };
    let mut format = symphonia::default::get_probe()
        .format(&hint, stream, &options, &MetadataOptions::default())
        .map_err(|error| decode_error("Could not read the audio format", error))?.format;
    let track = format.tracks().iter().find(|track| track.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("The file has no audio track.")?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|error| decode_error("Could not decode this audio format", error))?;
    let mut writer: Option<hound::WavWriter<BufWriter<File>>> = None;
    let mut buffer: Option<SampleBuffer<f32>> = None;
    let mut shape = None;
    let mut frame = 0u64;
    let mut written = 0u64;
    let mut current_cut = 0usize;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(DecodeError::IoError(error)) if error.kind() == ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(format!("Could not read the complete audio: {error}").into()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = decoder.decode(&packet).map_err(|error| decode_error("Could not decode the audio", error))?;
        let spec = *decoded.spec();
        let channels = spec.channels.count();
        if channels == 0 || channels > u16::MAX as usize || spec.rate == 0 {
            return Err("The audio has an unsupported channel layout.".into());
        }
        if let Some(previous) = shape {
            if previous != (spec.rate, channels) {
                return Err("The audio format changes during the song.".into());
            }
        } else {
            let wav = hound::WavSpec {
                channels: channels as u16,
                sample_rate: spec.rate,
                bits_per_sample: 32,
                sample_format: hound::SampleFormat::Float,
            };
            writer = Some(hound::WavWriter::create(target, wav)
                .map_err(|error| format!("Could not prepare the WAV file: {error}"))?);
            shape = Some((spec.rate, channels));
        }
        if buffer.as_ref().is_none_or(|samples| samples.capacity() < decoded.capacity() * channels) {
            buffer = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let samples = buffer.as_mut().expect("sample buffer was created");
        samples.copy_interleaved_ref(decoded);
        let output = writer.as_mut().expect("WAV writer was created");
        for samples in samples.samples().chunks_exact(channels) {
            while current_cut < cuts.len() && frame >= sample_at(cuts[current_cut].end_ms, spec.rate) {
                current_cut += 1;
            }
            let removed = current_cut < cuts.len() && frame >= sample_at(cuts[current_cut].start_ms, spec.rate);
            if !removed {
                for sample in samples {
                    output.write_sample(*sample).map_err(|error| format!("Could not write the audio: {error}"))?;
                }
                written += 1;
            }
            frame += 1;
        }
    }
    let (rate, _) = shape.ok_or("The audio file is empty.")?;
    if written == 0 || cuts.last().is_some_and(|cut| sample_at(cut.end_ms, rate) > frame) {
        return Err("The audio ended before the saved cuts could be applied.".into());
    }
    writer.expect("WAV writer was created").finalize()
        .map_err(|error| format!("Could not finish the WAV file: {error}").into())
}

fn sample_at(ms: u64, rate: u32) -> u64 {
    ((u128::from(ms) * u128::from(rate) + 500) / 1000).min(u128::from(u64::MAX)) as u64
}

#[cfg(desktop)]
fn render_with_ffmpeg(app: &AppHandle, source: &Path, target: &Path, cuts: &[AudioCut]) -> Result<(), String> {
    use std::process::Command;

    let env = crate::source::read_env(app);
    let ffmpeg = crate::tools::tool_path(env.ffmpeg.as_ref(), "ffmpeg", crate::tools::bundled_dir(app).as_deref())
        .ok_or("FFmpeg is needed to export cuts in this audio format.")?;
    let mut ranges = Vec::new();
    let mut start = 0;
    for cut in cuts {
        if cut.start_ms > start {
            ranges.push((start, Some(cut.start_ms)));
        }
        start = cut.end_ms;
    }
    ranges.push((start, None));
    let mut filter = format!("[0:a:0]asplit={}", ranges.len());
    for index in 0..ranges.len() {
        filter.push_str(&format!("[in{index}]"));
    }
    filter.push(';');
    for (index, (start, end)) in ranges.iter().enumerate() {
        filter.push_str(&format!("[in{index}]atrim=start={:.3}", *start as f64 / 1000.0));
        if let Some(end) = end {
            filter.push_str(&format!(":end={:.3}", *end as f64 / 1000.0));
        }
        filter.push_str(&format!(",asetpts=PTS-STARTPTS[out{index}];"));
    }
    for index in 0..ranges.len() {
        filter.push_str(&format!("[out{index}]"));
    }
    filter.push_str(&format!("concat=n={}:v=0:a=1[audio]", ranges.len()));
    let mut command = Command::new(ffmpeg);
    command.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i"])
        .arg(source).args(["-filter_complex", &filter, "-map", "[audio]", "-c:a", "pcm_f32le", "-f", "wav"])
        .arg(target);
    crate::tools::hide_console(&mut command);
    let output = command.output().map_err(|error| format!("Could not start FFmpeg: {error}"))?;
    if !output.status.success() {
        return Err(format!("FFmpeg could not render the audio: {}", String::from_utf8_lossy(&output.stderr).trim()));
    }
    Ok(())
}

#[cfg(target_os = "android")]
fn safe_name(name: &str) -> String {
    let mut safe = String::new();
    for character in name.chars() {
        let character = if character.is_control() || "<>:\"/\\|?*".contains(character) { '_' } else { character };
        if safe.len() + character.len_utf8() > 180 { break }
        safe.push(character);
    }
    let name = safe.trim_end_matches(['.', ' ']);
    if name.is_empty() { "Song".to_string() } else { name.to_string() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_cut_record_keeps_original_audio_format() {
        let row = TrackRow {
            duration_ms: 1000,
            editor_cuts: Some(crate::catalog::EditorCutRecord {
                version: 1,
                source_hash: String::new(),
                cuts: Vec::new(),
                saved_lyric_ids: Vec::new(),
                lyrics_snapshot: None,
            }),
            ..Default::default()
        };
        let cuts = audio_cuts(&row).unwrap();
        assert_eq!(output_extension(&cuts, Path::new("song.mp3")).unwrap(), "mp3");
        let cuts = [AudioCut { start_ms: 200, end_ms: 400 }];
        assert_eq!(output_extension(&cuts, Path::new("song.mp3")).unwrap(), "wav");
    }

    #[test]
    fn opus_is_reported_as_an_unsupported_decoder() {
        let dir = tempfile::tempdir().unwrap();
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/import-opus.ogg");
        let cuts = [AudioCut { start_ms: 0, end_ms: 1 }];
        let result = render_cuts(&source, &dir.path().join("shared.wav"), &cuts);
        assert!(matches!(result, Err(RenderError::Unsupported(_))), "{result:?}");
    }

    #[test]
    fn renders_all_kept_samples_from_provider_audio_without_changing_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source.wav");
        let provider = dir.path().join("provider.wav");
        let output = dir.path().join("shared.wav");
        let spec = hound::WavSpec {
            channels: 2,
            sample_rate: 1000,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        };
        let mut writer = hound::WavWriter::create(&source, spec).unwrap();
        for frame in 0..2000i16 {
            writer.write_sample(frame).unwrap();
            writer.write_sample(-frame).unwrap();
        }
        writer.finalize().unwrap();
        let original = fs::read(&source).unwrap();
        let _registration = crate::audio_io::register(provider.clone(), {
            let source = source.clone();
            move || File::open(&source)
        }).unwrap();
        let cuts = [
            AudioCut { start_ms: 200, end_ms: 400 },
            AudioCut { start_ms: 1200, end_ms: 1500 },
        ];
        render_cuts(&provider, &output, &cuts).unwrap();
        let reader = hound::WavReader::open(&output).unwrap();
        assert_eq!(reader.spec().channels, 2);
        assert_eq!(reader.spec().sample_rate, 1000);
        let samples: Vec<f32> = reader.into_samples::<f32>().map(Result::unwrap).collect();
        let expected: Vec<i16> = (0..2000i16).filter(|frame| {
            !(200..400).contains(frame) && !(1200..1500).contains(frame)
        }).collect();
        assert_eq!(samples.len(), expected.len() * 2);
        for (frame, pair) in expected.iter().zip(samples.chunks_exact(2)) {
            assert_eq!(pair[0], *frame as f32 / 32768.0);
            assert_eq!(pair[1], -*frame as f32 / 32768.0);
        }
        assert_eq!(fs::read(&source).unwrap(), original);
    }
}
