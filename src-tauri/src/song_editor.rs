use std::fs;
#[cfg(desktop)]
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::process::{Command, Stdio};

use lofty::config::WriteOptions;
use lofty::file::AudioFile;
use lofty::prelude::{Accessor, ItemKey, TagExt, TaggedFileExt};
use lofty::tag::{items::Timestamp, Tag};
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::catalog::{AudioCut as Cut, Catalog, EditorCut, EditorCutRecord, TrackRow};
use crate::{identity, library};
#[cfg(desktop)]
use crate::{source, tools};
#[cfg(target_os = "android")]
use tauri::Manager;

const STAGE_PREFIX: &str = ".song-editor-";

#[tauri::command(async)]
pub fn stage_editor_audio(app: AppHandle, path: String) -> Result<String, String> {
    let _work = crate::profiles::Work::try_start()?;
    let root = library::library_root(&app)?;
    #[cfg(target_os = "android")]
    if path.starts_with("content://") {
        let names = app.state::<crate::music_library::MusicLibrary>().names(&[path.clone()])?;
        let name = names.first().ok_or_else(|| "Could not read the selected audio name.".to_string())?;
        let source = crate::music_library::open_content(&root, &path, name)?;
        return stage_source(&root, &source);
    }
    stage_source(&root, Path::new(&path))
}

fn stage_source(root: &Path, source: &Path) -> Result<String, String> {
    if !library::has_extension(source, library::AUDIO_EXTENSIONS) {
        return Err("Choose a supported audio file.".to_string());
    }
    editor_audio_tags(source).map_err(|e| format!("Could not read the selected audio: {e}"))?;
    let extension = source.extension().and_then(|value| value.to_str())
        .ok_or_else(|| "The audio file has no extension.".to_string())?.to_lowercase();
    let target = root.join(library::CONFIG_DIR)
        .join(format!("{STAGE_PREFIX}{}.{extension}", identity::new_id()));
    copy_audio(source, &target)?;
    Ok(target.to_string_lossy().into_owned())
}

fn copy_audio(source: &Path, target: &Path) -> Result<(), String> {
    if source.is_file() {
        return fs::copy(source, target).map(|_| ()).map_err(|e| format!("Could not prepare the audio: {e}"));
    }
    let mut input = crate::audio_io::open(source).map_err(|e| format!("Could not read the audio: {e}"))?;
    let mut output = fs::File::create(target).map_err(|e| format!("Could not prepare the audio: {e}"))?;
    if let Err(error) = std::io::copy(&mut input, &mut output) {
        drop(output);
        let _ = fs::remove_file(target);
        return Err(format!("Could not prepare the audio: {error}"));
    }
    Ok(())
}

fn editor_audio_tags(path: &Path) -> Result<lofty::file::TaggedFile, lofty::error::FileParseError> {
    if path.extension().is_some_and(|extension| extension.eq_ignore_ascii_case("ogg")) {
        return crate::audio_io::probe(path)?.guess_file_type()?.read();
    }
    crate::audio_io::read_tags(path)
}

fn stage_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(path);
    let stem = path.file_stem().and_then(|value| value.to_str()).unwrap_or("");
    let valid = stem.strip_prefix(STAGE_PREFIX).is_some_and(identity::is_id)
        && path.parent() == Some(root.join(library::CONFIG_DIR).as_path())
        && library::has_extension(&path, library::AUDIO_EXTENSIONS);
    if !valid {
        return Err("The staged audio is no longer available.".to_string());
    }
    Ok(path)
}

#[tauri::command(async)]
pub fn discard_editor_audio(app: AppHandle, path: String) -> Result<(), String> {
    let _work = crate::profiles::Work::start();
    let path = stage_path(&library::library_root(&app)?, &path)?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("Could not remove the temporary audio: {e}"))?;
    }
    Ok(())
}

#[cfg(desktop)]
#[tauri::command(async)]
pub fn editor_waveform(
    app: AppHandle,
    catalog: State<'_, Catalog>,
    track_id: String,
    staged_audio: Option<String>,
) -> Result<Vec<f32>, String> {
    let _work = crate::profiles::Work::start();
    let root = library::library_root(&app)?;
    let row = catalog.track(&track_id)?.filter(|row| !row.missing)
        .ok_or_else(|| "That song is no longer in the library.".to_string())?;
    let path = match staged_audio {
        Some(path) => stage_path(&root, &path)?,
        None => library::audio_file(&root, &row)?,
    };
    let env = source::read_env(&app);
    let ffmpeg = tools::tool_path(env.ffmpeg.as_ref(), "ffmpeg", tools::bundled_dir(&app).as_deref())
        .ok_or_else(|| "FFmpeg is needed to display the waveform.".to_string())?;
    waveform(&path, &ffmpeg)
}

#[cfg(desktop)]
fn waveform(path: &Path, ffmpeg: &Path) -> Result<Vec<f32>, String> {
    let mut command = Command::new(ffmpeg);
    command.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-i"])
        .arg(path)
        .args(["-map", "0:a:0", "-vn", "-ac", "2", "-ar", "24000", "-f", "s16le", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    tools::hide_console(&mut command);
    let mut child = command.spawn().map_err(|e| format!("Could not start FFmpeg: {e}"))?;
    let stdout = child.stdout.take().ok_or_else(|| "Could not read the waveform.".to_string())?;
    let mut reader = BufReader::new(stdout);
    let mut samples = [0u8; 4800];
    let mut peaks = Vec::<f32>::new();
    let mut peak = 0.0f32;
    let mut blocks = 0usize;
    let mut stride = 1usize;
    loop {
        let mut length = 0;
        while length < samples.len() {
            match reader.read(&mut samples[length..]) {
                Ok(0) => break,
                Ok(read) => length += read,
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Could not read the waveform: {error}"));
                }
            }
        }
        if length == 0 {
            break;
        }
        for sample in samples[..length].chunks_exact(2) {
            let value = i16::from_le_bytes([sample[0], sample[1]]).unsigned_abs() as f32 / 32768.0;
            peak = peak.max(value);
        }
        blocks += 1;
        if blocks == stride {
            peaks.push(peak);
            peak = 0.0;
            blocks = 0;
            if peaks.len() == 100_000 {
                peaks = peaks.chunks_exact(2).map(|pair| pair[0].max(pair[1])).collect();
                stride *= 2;
            }
        }
    }
    if blocks > 0 {
        peaks.push(peak);
    }
    let status = child.wait().map_err(|e| format!("Could not finish the waveform: {e}"))?;
    if !status.success() || peaks.is_empty() {
        return Err("This audio could not be decoded for the waveform.".to_string());
    }
    Ok(peaks)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wav(path: &Path, seconds: u32) {
        let bytes = seconds * 8000 * 2;
        let mut data = Vec::new();
        data.extend_from_slice(b"RIFF");
        data.extend_from_slice(&(36 + bytes).to_le_bytes());
        data.extend_from_slice(b"WAVEfmt ");
        data.extend_from_slice(&16u32.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&8000u32.to_le_bytes());
        data.extend_from_slice(&16000u32.to_le_bytes());
        data.extend_from_slice(&2u16.to_le_bytes());
        data.extend_from_slice(&16u16.to_le_bytes());
        data.extend_from_slice(b"data");
        data.extend_from_slice(&bytes.to_le_bytes());
        data.resize(data.len() + bytes as usize, 0);
        fs::write(path, data).unwrap();
    }

    fn song() -> (PathBuf, Catalog, TrackRow) {
        let root = std::env::temp_dir().join(format!("wave-song-editor-{}", identity::new_id()));
        let id = identity::new_id();
        let dir = library::track_dir(&root, &id);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("audio.wav");
        wav(&path, 10);
        let catalog = Catalog::open(&root).unwrap();
        let row = library::describe(&root, &id, &path, "Singer - Title.wav", None).unwrap();
        catalog.upsert_track(&row).unwrap();
        catalog.set_loudness(&id, -12.0, 0.8, row.bytes).unwrap();
        (root, catalog, row)
    }

    #[test]
    fn saves_lyrics_without_changing_audio_or_loudness() {
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        let saved = save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            Some("[00:01.000]Words\n"), None, &[], None,
        ).unwrap();
        assert_eq!(saved.rel_path, row.rel_path);
        assert_eq!(current_lyrics(&root, &saved).as_deref(), Some("[00:01.000]Words\n"));
        assert_eq!(catalog.track(&row.id).unwrap().unwrap().lufs, Some(-12.0));
        assert_eq!(library::lyrics_in(&library::track_dir(&root, &row.id)), saved.lyrics_path.map(|p| root.join(p)));
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn removing_lyrics_uses_the_shared_fallback_and_deletes_every_recognised_sidecar() {
        let (root, catalog, row) = song();
        let dir = library::track_dir(&root, &row.id);
        let current = library::lyrics_path(&root, &row.id);
        fs::write(&current, "[00:01.000]Old lyrics\n").unwrap();
        let previous = dir.join(format!("lyrics-{:020}-{}.lrc", 1, identity::new_id()));
        fs::write(&previous, "[00:02.000]Older lyrics\n").unwrap();
        let lyrics_row = row.clone();
        catalog.upsert_track(&lyrics_row).unwrap();
        let expected = current_lyrics(&root, &lyrics_row).unwrap();
        assert_eq!(crate::lyrics::track_path(&root, &lyrics_row), Some(previous.clone()));

        let saved = save_edit(
            &root, &catalog, &row.id, &root.join(&row.rel_path).to_string_lossy(), Some(&expected),
            Some(" \n"), None, &[], None,
        ).unwrap();

        assert!(saved.lyrics_path.is_none());
        assert!(current_lyrics(&root, &saved).is_none());
        assert!(library::lyrics_files_in(&dir).unwrap().is_empty());
        assert!(!current.exists());
        assert!(!previous.exists());
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stages_and_backs_up_provider_backed_audio() {
        let (root, catalog, row) = song();
        let original = root.join(&row.rel_path);
        let selected = root.join("provider.wav");
        let registration = crate::audio_io::register(selected.clone(), {
            let original = original.clone();
            move || fs::File::open(&original)
        }).unwrap();
        fs::create_dir_all(root.join(library::CONFIG_DIR)).unwrap();
        let staged = PathBuf::from(stage_source(&root, &selected).unwrap());
        assert_eq!(fs::read(&staged).unwrap(), fs::read(&original).unwrap());
        let backup = root.join(library::CONFIG_DIR).join("backup.wav");
        copy_audio(&selected, &backup).unwrap();
        assert_eq!(fs::read(&backup).unwrap(), fs::read(&original).unwrap());
        preserve_tags(&selected, &staged, &row).unwrap();
        let opus = root.join("original.ogg");
        fs::write(&opus, include_bytes!("../../tests/fixtures/import-opus.ogg")).unwrap();
        let selected_opus = root.join("provider.ogg");
        let opus_registration = crate::audio_io::register(selected_opus.clone(), {
            let opus = opus.clone();
            move || fs::File::open(&opus)
        }).unwrap();
        let staged_opus = PathBuf::from(stage_source(&root, &selected_opus).unwrap());
        assert_eq!(editor_audio_tags(&staged_opus).unwrap().file_type(), lofty::file::FileType::Opus);
        preserve_tags(&selected_opus, &staged, &row).unwrap();
        preserve_tags(&selected, &staged_opus, &row).unwrap();
        drop(opus_registration);
        drop(registration);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn changed_audio_is_blocked_and_removing_all_cuts_clears_metadata() {
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        let saved = save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            None, None, &[], Some(&cut_record()),
        ).unwrap();
        let mut stale = saved.clone();
        stale.content_hash = Some("different".into());
        assert!(library::to_track(&stale, &root).audio_cut_error.is_some());
        assert!(load_cuts(&root, &stale).is_err());
        catalog.upsert_track(&stale).unwrap();
        assert!(save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            None, None, &[], Some(&cut_record()),
        ).is_err());
        fs::write(&path, b"changed externally").unwrap();
        assert!(library::to_track(&saved, &root).audio_cut_error.is_some());
        assert!(load_cuts(&root, &saved).is_err());

        wav(&path, 10);
        let mut refreshed = library::describe(&root, &row.id, &path, &row.original_name, None).unwrap();
        refreshed.editor_cuts = saved.editor_cuts.clone();
        catalog.upsert_track(&refreshed).unwrap();
        let empty = EditorCutRecord { cuts: vec![], ..cut_record() };
        let restored = save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            None, None, &[], Some(&empty),
        ).unwrap();
        assert!(restored.editor_cuts.is_none());
        assert!(catalog.editor_cuts(&row.id).unwrap().is_none());
        assert_eq!(library::to_track(&restored, &root).duration_ms, 10000);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    fn cut_record() -> EditorCutRecord {
        EditorCutRecord {
            version: 1,
            source_hash: String::new(),
            cuts: vec![
                EditorCut {
                    start_ms: 2000,
                    end_ms: 4000,
                    ranges: vec![Cut { start_ms: 2000, end_ms: 4000 }],
                    lyric_ranges: vec![Cut { start_ms: 2000, end_ms: 4000 }],
                    with_lyrics: true,
                    removed_lyrics: vec![crate::catalog::RemovedLyric {
                        line: crate::catalog::EditorLyric { id: 7, time_ms: Some(3000), text: "Removed".into() },
                        source_ms: 3000,
                    }],
                },
                EditorCut {
                    start_ms: 4000,
                    end_ms: 5000,
                    ranges: vec![Cut { start_ms: 6000, end_ms: 7000 }],
                    lyric_ranges: vec![],
                    with_lyrics: false,
                    removed_lyrics: vec![],
                },
            ],
            saved_lyric_ids: vec![1, 9],
            lyrics_snapshot: None,
        }
    }

    #[test]
    fn grouped_cuts_and_lyrics_survive_reopen_without_creating_audio() {
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        let original = fs::read(&path).unwrap();
        let backup = root.join(library::CONFIG_DIR).join("audio-backups").join(&row.id);
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("existing.wav"), b"keep this backup").unwrap();
        let lyrics = "[00:01.000]Before\n[00:06.000]After\n";
        let saved = save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            Some(lyrics), None, &[], Some(&cut_record()),
        ).unwrap();
        let track = library::to_track(&saved, &root);
        assert_eq!(track.source_duration_ms, 10000);
        assert_eq!(track.duration_ms, 7000);
        assert_eq!(track.audio_cuts, vec![Cut { start_ms: 2000, end_ms: 4000 }, Cut { start_ms: 6000, end_ms: 7000 }]);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read(backup.join("existing.wav")).unwrap(), b"keep this backup");
        assert_eq!(fs::read_dir(&backup).unwrap().count(), 1);
        let audio: Vec<_> = fs::read_dir(library::track_dir(&root, &row.id)).unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| library::has_extension(path, library::AUDIO_EXTENSIONS)).collect();
        assert_eq!(audio, vec![path.clone()]);
        assert!(fs::read_dir(root.join(library::CONFIG_DIR)).unwrap()
            .all(|entry| !entry.unwrap().file_name().to_string_lossy().starts_with(STAGE_PREFIX)));
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        let loaded = catalog.track(&row.id).unwrap().unwrap();
        let history = load_cuts(&root, &loaded).unwrap();
        assert!(history.lyrics_match);
        let history = history.record.unwrap();
        assert_eq!(history.cuts, cut_record().cuts);
        assert_eq!(history.saved_lyric_ids, vec![1, 9]);
        assert_eq!(history.lyrics_snapshot.as_deref(), Some(lyrics));
        assert_eq!(library::to_track(&loaded, &root).duration_ms, 7000);

        let lyrics_path = root.join(loaded.lyrics_path.as_ref().unwrap());
        fs::write(&lyrics_path, "[00:01.000]Changed externally\n").unwrap();
        assert!(!load_cuts(&root, &loaded).unwrap().lyrics_match);
        assert!(save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), Some(lyrics),
            Some("New lyrics"), None, &[], Some(&history),
        ).is_err());
        assert_eq!(catalog.editor_cuts(&row.id).unwrap().unwrap(), history);
        assert_eq!(fs::read_to_string(lyrics_path).unwrap(), "[00:01.000]Changed externally\n");
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn invalid_ranges_do_not_write_lyrics_or_metadata() {
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        let mut record = cut_record();
        record.cuts[1].ranges[0].start_ms = 3000;
        assert!(save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            Some("Words"), None, &[], Some(&record),
        ).is_err());
        assert_eq!(catalog.editor_cuts(&row.id).unwrap(), None);
        assert!(library::lyrics_in(&library::track_dir(&root, &row.id)).is_none());
        assert_eq!(fs::read_dir(library::track_dir(&root, &row.id)).unwrap().count(), 1);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replacement_resets_previous_cuts_and_preserves_existing_backup_behaviour() {
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        let before = fs::read(&path).unwrap();
        save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            None, None, &[], Some(&cut_record()),
        ).unwrap();
        let staged = root.join(library::CONFIG_DIR).join(format!("{STAGE_PREFIX}{}.wav", identity::new_id()));
        wav(&staged, 8);
        let saved = save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            None, Some(&staged.to_string_lossy()), &[], None,
        ).unwrap();
        assert!(saved.editor_cuts.is_none());
        assert_eq!(saved.duration_ms, 8000);
        assert_eq!(catalog.editor_cuts(&row.id).unwrap(), None);
        let backup = root.join(library::CONFIG_DIR).join("audio-backups").join(&row.id);
        let backups: Vec<_> = fs::read_dir(backup).unwrap().map(|entry| entry.unwrap().path()).collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read(&backups[0]).unwrap(), before);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_stale_lyrics_without_writing_anything() {
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        fs::write(library::lyrics_path(&root, &row.id), "[00:01.00]Changed").unwrap();
        let result = save_edit(
            &root, &catalog, &row.id, &path.to_string_lossy(), None,
            Some("New"), None, &[], None,
        );
        assert!(result.unwrap_err().contains("lyrics changed"));
        assert_eq!(fs::read_to_string(library::lyrics_path(&root, &row.id)).unwrap(), "[00:01.00]Changed");
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_accepts_editor_stages_in_the_config_directory() {
        let (root, catalog, row) = song();
        let staged = root.join(library::CONFIG_DIR).join(format!("{STAGE_PREFIX}{}.wav", identity::new_id()));
        assert!(stage_path(&root, &staged.to_string_lossy()).is_ok());
        assert!(stage_path(&root, &root.join(&row.rel_path).to_string_lossy()).is_err());
        assert!(stage_path(&root, &root.join(library::CONFIG_DIR).join(".song-editor-../audio.wav").to_string_lossy()).is_err());
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(desktop)]
    #[test]
    fn waveform_represents_audio_peaks() {
        let Some(ffmpeg) = tools::find_tool("ffmpeg") else { return };
        let (root, catalog, row) = song();
        let path = root.join(&row.rel_path);
        let mut bytes = fs::read(&path).unwrap();
        for (index, sample) in bytes[44..44 + 8000 * 2].chunks_exact_mut(2).enumerate() {
            let angle = index as f32 * std::f32::consts::TAU * 440.0 / 8000.0;
            sample.copy_from_slice(&((angle.sin() * 16000.0) as i16).to_le_bytes());
        }
        fs::write(&path, bytes).unwrap();
        let peaks = waveform(&path, &ffmpeg).unwrap();
        assert_eq!(peaks.len(), 200);
        assert!(peaks[5] > 0.25, "{}", peaks[5]);
        assert!(peaks[100] < 0.01);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }
}

#[tauri::command(async)]
pub fn save_song_edit(
    app: AppHandle,
    catalog: State<'_, Catalog>,
    track_id: String,
    expected_path: String,
    expected_lyrics: Option<String>,
    lyrics: Option<String>,
    staged_audio: Option<String>,
    cuts: Vec<Cut>,
    editor_cuts: Option<EditorCutRecord>,
) -> Result<library::Track, String> {
    let _work = crate::profiles::Work::start();
    let root = library::library_root(&app)?;
    let row = save_edit(
        &root, &catalog, &track_id, &expected_path, expected_lyrics.as_deref(),
        lyrics.as_deref(), staged_audio.as_deref(), &cuts, editor_cuts.as_ref(),
    )?;
    Ok(library::to_track(&row, &root))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadedEditorCuts {
    record: Option<EditorCutRecord>,
    lyrics_match: bool,
}

#[tauri::command(async)]
pub fn load_editor_cuts(
    app: AppHandle,
    catalog: State<'_, Catalog>,
    track_id: String,
) -> Result<LoadedEditorCuts, String> {
    let root = library::library_root(&app)?;
    let _operation = catalog.library_operation();
    let row = catalog.track(&track_id)?.filter(|row| !row.missing)
        .ok_or_else(|| "That song is no longer in the library.".to_string())?;
    load_cuts(&root, &row)
}

fn load_cuts(root: &Path, row: &TrackRow) -> Result<LoadedEditorCuts, String> {
    let record = row.editor_cuts.clone();
    library::verify_cut_source(root, row)?;
    let lyrics_match = record.as_ref().is_none_or(|record| record.lyrics_snapshot == current_lyrics(root, row));
    Ok(LoadedEditorCuts { record, lyrics_match })
}

fn current_lyrics(root: &Path, row: &TrackRow) -> Option<String> {
    let path = crate::lyrics::track_path(root, row)?;
    fs::read_to_string(path).ok().filter(|text| !text.trim().is_empty())
}

pub(crate) fn preserve_tags(original: &Path, target: &Path, row: &TrackRow) -> Result<(), String> {
    let old = editor_audio_tags(original).map_err(|e| format!("Could not read the song tags: {e}"))?;
    let file = editor_audio_tags(target).map_err(|e| format!("Could not read the new audio: {e}"))?;
    let tag_type = file.file_type().primary_tag_type();
    if !file.file_type().tag_support(tag_type).is_writable() {
        return Err("The replacement audio format cannot preserve this song's tags.".to_string());
    }
    let mut tag = old.primary_tag().or_else(|| old.first_tag()).cloned().unwrap_or_else(|| Tag::new(tag_type));
    if tag.tag_type() != tag_type {
        tag.re_map(tag_type);
    }
    tag.set_title(row.title.clone());
    match &row.artist { Some(value) => tag.set_artist(value.clone()), None => tag.remove_artist() }
    match &row.album { Some(value) => tag.set_album(value.clone()), None => tag.remove_album() }
    match &row.album_artist {
        Some(value) => { tag.insert_text(ItemKey::AlbumArtist, value.clone()); }
        None => tag.remove_key(ItemKey::AlbumArtist),
    }
    match &row.genre {
        Some(value) => { tag.insert_text(ItemKey::Genre, value.clone()); }
        None => tag.remove_key(ItemKey::Genre),
    }
    match row.year {
        Some(year) => tag.set_date(Timestamp { year, ..tag.date().unwrap_or_default() }),
        None => tag.remove_date(),
    }
    match row.track_no { Some(value) => tag.set_track(value), None => tag.remove_track() }
    match row.disc_no { Some(value) => tag.set_disk(value), None => tag.remove_disk() }
    drop(file);
    drop(old);
    tag.save_to_path(target, WriteOptions::default())
        .map_err(|e| format!("Could not preserve the song tags: {e}"))
}

fn save_edit(
    root: &Path,
    catalog: &Catalog,
    track_id: &str,
    expected_path: &str,
    expected_lyrics: Option<&str>,
    lyrics: Option<&str>,
    staged_audio: Option<&str>,
    cuts: &[Cut],
    editor_cuts: Option<&EditorCutRecord>,
) -> Result<TrackRow, String> {
    let _operation = catalog.library_operation();
    let previous = catalog.track(track_id)?.filter(|row| !row.missing)
        .ok_or_else(|| "That song is no longer in the library.".to_string())?;
    let original = library::audio_file(root, &previous)?;
    let original_reference = library::audio_reference(root, &previous)?
        .unwrap_or_else(|| original.to_string_lossy().into_owned());
    if original_reference != expected_path {
        return Err("The song changed while the editor was open. Reopen it and try again.".to_string());
    }
    let stamp = identity::stamp_of(&original)?;
    if stamp.bytes != previous.bytes || stamp.modified_ms != previous.modified_ms {
        return Err("The song changed since the last scan. Rescan the library and try again.".to_string());
    }
    library::verify_cut_source(root, &previous)?;
    if (lyrics.is_some() || editor_cuts.is_some() || !cuts.is_empty())
        && current_lyrics(root, &previous).as_deref() != expected_lyrics {
        return Err("The lyrics changed while the editor was open. Reopen it and try again.".to_string());
    }
    if editor_cuts.is_some() && !cuts.is_empty() {
        return Err("Provide either grouped cuts or legacy cut ranges, not both.".to_string());
    }
    let update_cuts = editor_cuts.is_some() || !cuts.is_empty() || staged_audio.is_some();
    let mut record = editor_cuts.cloned().or_else(|| (!cuts.is_empty()).then(|| EditorCutRecord {
        version: 1,
        source_hash: String::new(),
        cuts: cuts.iter().map(|cut| EditorCut {
            start_ms: cut.start_ms,
            end_ms: cut.end_ms,
            ranges: vec![cut.clone()],
            lyric_ranges: Vec::new(),
            with_lyrics: false,
            removed_lyrics: Vec::new(),
        }).collect(),
        saved_lyric_ids: Vec::new(),
        lyrics_snapshot: None,
    }));
    let audio_changed = staged_audio.is_some();
    let staged = staged_audio.map(|path| stage_path(root, path)).transpose()?;
    let source: &Path = staged.as_deref().unwrap_or(&original);
    if let Some(record) = &record {
        let duration = if audio_changed {
            editor_audio_tags(source).map_err(|e| format!("Could not read the audio: {e}"))?
                .properties().duration().as_millis() as u64
        } else {
            previous.duration_ms
        };
        record.audio_cuts(duration)?;
    }
    if record.as_ref().is_some_and(|record| record.cuts.is_empty()) {
        record = None;
    }
    let dir = library::track_dir(root, track_id);
    let mut created = Vec::new();
    let mut stashed_lyrics = Vec::new();
    let remove_lyrics = lyrics.is_some_and(|text| text.trim().is_empty());
    let result = (|| {
        let mut row = previous.clone();
        if audio_changed {
            let extension = source.extension().and_then(|value| value.to_str()).unwrap_or("audio");
            let target = dir.join(format!("audio-{}.{}", identity::new_id(), extension));
            created.push(target.clone());
            fs::copy(&source, &target).map_err(|e| format!("Could not prepare the new audio: {e}"))?;
            preserve_tags(&original, &target, &previous)?;
            row = library::describe(root, track_id, &target, &previous.original_name, None)?;
            if row.title != previous.title || row.artist != previous.artist || row.album != previous.album
                || row.album_artist != previous.album_artist || row.genre != previous.genre
                || row.year != previous.year || row.track_no != previous.track_no || row.disc_no != previous.disc_no {
                return Err("The replacement format could not preserve the song's tags.".to_string());
            }
            row.added_at = previous.added_at;
            row.cover_path = previous.cover_path.clone();
            row.lyrics_path = previous.lyrics_path.clone();
            let backup = root.join(library::CONFIG_DIR).join("audio-backups").join(track_id);
            fs::create_dir_all(&backup).map_err(|e| format!("Could not prepare an audio backup: {e}"))?;
            let name = original.file_name().ok_or_else(|| "The song has no file name.".to_string())?;
            let backup = backup.join(format!("{}-{}", identity::new_id(), name.to_string_lossy()));
            copy_audio(&original, &backup).map_err(|e| format!("Could not back up the original audio: {e}"))?;
        }
        if let Some(lyrics) = lyrics {
            if lyrics.trim().is_empty() {
                row.lyrics_path = None;
            } else {
                let target = dir.join(format!("lyrics-{:020}-{}.lrc", identity::now_ms().max(0), identity::new_id()));
                created.push(target.clone());
                fs::write(&target, lyrics).map_err(|e| format!("Could not save the lyrics: {e}"))?;
                row.lyrics_path = library::relative(root, &target);
            }
        }
        if identity::stamp_of(&original)? != stamp {
            return Err("The song changed while it was being edited. Try again.".to_string());
        }
        if let Some(record) = &mut record {
            record.source_hash = row.content_hash.clone()
                .ok_or_else(|| "The audio hash is unavailable. Rescan the library and try again.".to_string())?;
            record.lyrics_snapshot = lyrics.or(expected_lyrics)
                .filter(|text| !text.trim().is_empty()).map(str::to_string);
            record.audio_cuts(row.duration_ms)?;
        }
        let update = if update_cuts { Some(record.as_ref()) } else { None };
        if remove_lyrics {
            for path in library::lyrics_files_in(&dir)? {
                let staged = dir.join(format!(".song-editor-lyrics-{}", identity::new_id()));
                fs::rename(&path, &staged).map_err(|e| format!("Could not remove the lyrics: {e}"))?;
                stashed_lyrics.push((path, staged));
            }
        }
        catalog.save_song_edit(&row, audio_changed, update)?;
        if update_cuts {
            row.editor_cuts = record.clone();
        }
        Ok(row)
    })();
    if result.is_err() {
        for path in created {
            let _ = fs::remove_file(path);
        }
        for (path, staged) in stashed_lyrics.into_iter().rev() {
            let _ = fs::rename(staged, path);
        }
    } else {
        for (_, staged) in stashed_lyrics {
            let _ = fs::remove_file(staged);
        }
        if audio_changed && library::is_audio_link(Path::new(&previous.rel_path)) {
            let _ = fs::remove_file(root.join(&previous.rel_path));
        }
    }
    result
}

#[tauri::command(async)]
pub fn cleanup_edited_audio(catalog: State<'_, Catalog>, track_id: String, old_path: String) -> Result<(), String> {
    let _work = crate::profiles::Work::start();
    let root = catalog.root();
    let _operation = catalog.library_operation();
    let row = catalog.track(&track_id)?.ok_or_else(|| "That song is no longer in the library.".to_string())?;
    let old = PathBuf::from(old_path);
    if old.parent() != Some(library::track_dir(&root, &track_id).as_path()) {
        return Ok(());
    }
    let current = library::audio_file(&root, &row)?;
    if old.as_path() == &*current
        || !library::has_extension(&old, library::AUDIO_EXTENSIONS) {
        return Err("That audio cannot be removed.".to_string());
    }
    if old.exists() {
        fs::remove_file(old).map_err(|e| format!("Could not remove the previous library copy: {e}"))?;
    }
    Ok(())
}
