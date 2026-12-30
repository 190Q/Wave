use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
#[cfg(target_os = "android")]
use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};
#[cfg(target_os = "android")]
use std::str::FromStr;

use crate::catalog::{Catalog, EditorCutRecord, TrackRow};
use crate::download;
use crate::download_log;
use crate::import::{self, ImportOutcome};
use crate::import_source;
use crate::library;
use crate::lyrics;
use crate::progress::{Output, Reporter};
use crate::source::{read_env, TrackMeta};
use crate::state::PendingTrack;
use crate::state::{PersistedState, Store};
use crate::tools;

const MAX_FILE_BYTES: u64 = 128 * 1024 * 1024;

pub(crate) fn read_bytes(app: &AppHandle, path: &str) -> Result<Vec<u8>, String> {
    read_bytes_up_to(app, path, MAX_FILE_BYTES)
}

pub(crate) fn read_bytes_up_to(app: &AppHandle, path: &str, limit: u64) -> Result<Vec<u8>, String> {
    #[cfg(target_os = "android")]
    let file = {
        let selected = FilePath::from_str(path).map_err(|e| e.to_string())?;
        let mut options = OpenOptions::new();
        options.read(true);
        app.fs().open(selected, options).map_err(|e| format!("Could not open the export: {e}"))?
    };
    #[cfg(not(target_os = "android"))]
    let file = {
        let _ = app;
        fs::File::open(path).map_err(|e| format!("Could not open the export: {e}"))?
    };
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("The export is too large to read.".into());
    }
    Ok(bytes)
}

fn playlist_entries(list: &WaveList, ids: Vec<Option<String>>) -> (Vec<String>, Vec<PendingTrack>) {
    let mut entries = Vec::with_capacity(list.tracks.len());
    let mut pending = Vec::new();
    for (position, (meta, id)) in list.tracks.iter().zip(ids).enumerate() {
        if let Some(id) = id {
            entries.push(id);
        } else {
            let mut track = PendingTrack::from_meta(meta, "wavelist", "");
            track.synced_lyrics = list.lyrics.get(position).cloned().flatten();
            entries.push(track.id.clone());
            pending.push(track);
        }
    }
    (entries, pending)
}

pub(crate) fn write_bytes(app: &AppHandle, path: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("The export is too large to save.".into());
    }
    #[cfg(target_os = "android")]
    if path.starts_with("content://") {
        let target = FilePath::from_str(path).map_err(|e| e.to_string())?;
        let mut options = OpenOptions::new();
        options.write(true).truncate(true);
        let mut file = app.fs().open(target, options).map_err(|e| format!("Could not save the export: {e}"))?;
        return file.write_all(bytes).map_err(|e| format!("Could not save the export: {e}"));
    }
    let _ = app;
    fs::write(path, bytes).map_err(|e| format!("Could not save the export: {e}"))
}

const VERSION: u32 = 3;
const MAGIC: &[u8] = b"WAVE\x03";
const AUDIO_VERSION: u32 = 4;
const AUDIO_MAGIC: &[u8] = b"WAVE\x04";
const CUT_VERSION: u32 = 5;
const CUT_MAGIC: &[u8] = b"WAVE\x05";
const MAX_AUDIO_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024 * 1024;

pub const PROGRESS_EVENT: &str = "wavelist-import";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WaveList {
    format: String,
    version: u32,
    name: String,
    tracks: Vec<TrackMeta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    lyrics: Vec<Option<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    audio: Vec<Option<usize>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    audio_assets: Vec<AudioAsset>,
    #[serde(skip)]
    audio_paths: Vec<AudioSource>,
    #[serde(skip)]
    staging: Option<tempfile::TempDir>,
}

#[derive(Debug)]
enum AudioSource {
    File(PathBuf),
    Track { root: PathBuf, row: Box<TrackRow> },
}

impl AudioSource {
    fn open(&self) -> Result<library::AudioPath, String> {
        match self {
            Self::File(path) => Ok(path.clone().into()),
            Self::Track { root, row } => library::audio_file(root, row),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct AudioAsset {
    name: String,
    hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    editor: Option<EditorCutRecord>,
}

impl WaveList {
    fn validate(&self) -> Result<(), String> {
        if self.format != "wave-playlist" || ![VERSION, AUDIO_VERSION, CUT_VERSION].contains(&self.version) {
            return Err("This is not a supported Wave playlist export.".into());
        }
        if !self.lyrics.is_empty() && self.lyrics.len() != self.tracks.len() {
            return Err("The playlist lyrics do not match the song list.".into());
        }
        if !self.audio.is_empty() && self.audio.len() != self.tracks.len()
            || self.audio.iter().flatten().any(|index| *index >= self.audio_assets.len())
            || self.audio_assets.len() > self.tracks.len()
            || self.version == VERSION && (!self.audio.is_empty() || !self.audio_assets.is_empty())
            || self.version != VERSION && (self.audio.len() != self.tracks.len() || self.audio_assets.is_empty())
        {
            return Err("The playlist audio does not match the song list.".into());
        }
        let mut referenced = vec![false; self.audio_assets.len()];
        for index in self.audio.iter().flatten() {
            referenced[*index] = true;
        }
        if referenced.contains(&false) {
            return Err("The playlist contains unused audio.".into());
        }
        for (index, asset) in self.audio_assets.iter().enumerate() {
            let path = Path::new(&asset.name);
            let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("");
            if asset.name != format!("{index}.{extension}")
                || !library::AUDIO_EXTENSIONS.contains(&extension)
                || asset.hash.len() != 64
                || !asset.hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            {
                return Err("The playlist contains invalid audio details.".into());
            }
            if let Some(editor) = &asset.editor {
                if self.version != CUT_VERSION || editor.source_hash != asset.hash {
                    return Err("The playlist contains invalid cut details.".into());
                }
                for (position, _) in self.audio.iter().enumerate().filter(|(_, value)| **value == Some(index)) {
                    let duration = self.tracks[position].duration_ms.ok_or("The cut source duration is missing.")?;
                    editor.audio_cuts(duration).map_err(|e| format!("The playlist contains invalid cut details: {e}"))?;
                }
            }
        }
        if self.version == CUT_VERSION && !self.audio_assets.iter().any(|asset| asset.editor.is_some()) {
            return Err("The playlist contains no cut details.".into());
        }
        if self.name.trim().is_empty() || self.name.len() > 1024
            || self.tracks.is_empty() || self.tracks.len() > 10_000
        {
            return Err("The export needs a name and between 1 and 10,000 songs.".into());
        }
        for meta in &self.tracks {
            if meta.title.trim().is_empty() || meta.title.len() > 4096 {
                return Err("The export contains a song with no title.".into());
            }
        }
        Ok(())
    }

    fn lyrics_at(&self, index: usize) -> Option<&str> {
        self.lyrics.get(index).and_then(Option::as_deref)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyList {
    format: String,
    name: String,
    tracks: Vec<LegacyEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyEntry {
    meta: TrackMeta,
    #[serde(default)]
    synced_lyrics: Option<String>,
}

fn read(path: &Path, staging_root: &Path) -> Result<WaveList, String> {
    let file = fs::File::open(path).map_err(|e| format!("Could not open the export: {e}"))?;
    read_list_in(file, staging_root)
}

fn decompress(bytes: &[u8], limit: u64) -> Result<Vec<u8>, String> {
    let mut decoded = Vec::new();
    brotli::Decompressor::new(bytes, 4096)
        .take(limit + 1)
        .read_to_end(&mut decoded)
        .map_err(|e| format!("Could not decompress the Wave playlist export: {e}"))?;
    if decoded.len() as u64 > limit {
        return Err("The playlist export is too large to read.".into());
    }
    Ok(decoded)
}

#[cfg(test)]
fn read_list(file: impl Read) -> Result<WaveList, String> {
    read_list_in(file, &std::env::temp_dir())
}

fn read_list_in(mut file: impl Read, staging_root: &Path) -> Result<WaveList, String> {
    let mut prefix = [0u8; 5];
    let mut length = 0;
    while length < prefix.len() {
        let read = file.read(&mut prefix[length..]).map_err(|e| e.to_string())?;
        if read == 0 { break; }
        length += read;
    }
    if length == prefix.len() && (prefix == AUDIO_MAGIC || prefix == CUT_MAGIC) {
        let version = if prefix == CUT_MAGIC { CUT_VERSION } else { AUDIO_VERSION };
        return read_archive(file, staging_root, version);
    }
    let file = prefix[..length].chain(file);
    let mut bytes = Vec::new();
    file.take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("The playlist export is too large to read.".into());
    }

    if bytes.starts_with(MAGIC) {
        bytes = decompress(&bytes[MAGIC.len()..], MAX_FILE_BYTES)?;
    }
    let mut value: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("Could not read the Wave playlist export: {e}"))?;

    let list = match value.get("version").and_then(serde_json::Value::as_u64) {
        Some(2 | 3) => {
            if let Some(fields) = value.as_object_mut() {
                fields.remove("audio");
                fields.remove("audioAssets");
            }
            let mut list: WaveList = serde_json::from_value(value)
                .map_err(|e| format!("Could not read the Wave playlist export: {e}"))?;
            list.version = VERSION;
            list
        }
        Some(1) => {
            let legacy: LegacyList = serde_json::from_value(value)
                .map_err(|e| format!("Could not read the Wave playlist export: {e}"))?;
            let lyrics = legacy.tracks.iter().map(|entry| entry.synced_lyrics.clone()).collect();
            WaveList {
                format: legacy.format,
                version: VERSION,
                name: legacy.name,
                tracks: legacy.tracks.into_iter().map(|entry| entry.meta).collect(),
                lyrics,
                audio: Vec::new(),
                audio_assets: Vec::new(),
                audio_paths: Vec::new(),
                staging: None,
            }
        }
        _ => return Err("This is not a supported Wave playlist export.".into()),
    };
    list.validate()?;
    Ok(list)
}

fn read_archive(file: impl Read, staging_root: &Path, version: u32) -> Result<WaveList, String> {
    let mut archive = tar::Archive::new(file);
    let mut entries = archive.entries().map_err(|e| format!("Could not read the playlist archive: {e}"))?;
    let manifest = entries.next().ok_or("The playlist archive is empty.")?
        .map_err(|e| format!("Could not read the playlist archive: {e}"))?;
    if manifest.path().map_err(|e| e.to_string())?.as_ref() != Path::new("playlist.json.br")
        || !manifest.header().entry_type().is_file()
    {
        return Err("The playlist archive has no manifest.".into());
    }
    let mut compressed = Vec::new();
    manifest.take(MAX_FILE_BYTES + 1).read_to_end(&mut compressed).map_err(|e| e.to_string())?;
    if compressed.len() as u64 > MAX_FILE_BYTES {
        return Err("The playlist export is too large to read.".into());
    }
    let raw = decompress(&compressed, MAX_FILE_BYTES)?;
    let mut list: WaveList = serde_json::from_slice(&raw)
        .map_err(|e| format!("Could not read the Wave playlist export: {e}"))?;
    list.validate()?;
    if list.version != version || list.audio_assets.is_empty() {
        return Err("The playlist archive has invalid audio.".into());
    }
    fs::create_dir_all(staging_root).map_err(|e| format!("Could not prepare the playlist: {e}"))?;
    let staging = tempfile::Builder::new().prefix("wave-transfer-").tempdir_in(staging_root)
        .map_err(|e| format!("Could not prepare the playlist: {e}"))?;
    let mut total = 0u64;
    for asset in &list.audio_assets {
        let mut entry = entries.next().ok_or("The playlist audio is incomplete.")?
            .map_err(|e| format!("Could not read the playlist audio: {e}"))?;
        let expected = Path::new("audio").join(&asset.name);
        if entry.path().map_err(|e| e.to_string())?.as_ref() != expected
            || !entry.header().entry_type().is_file()
        {
            return Err("The playlist contains unexpected audio.".into());
        }
        let size = entry.size();
        total = total.checked_add(size).ok_or("The playlist audio is too large.")?;
        if size == 0 || size > MAX_AUDIO_BYTES || total > MAX_ARCHIVE_BYTES {
            return Err("Playlist audio must be at most 4 GiB per song and 64 GiB in total.".into());
        }
        let target = staging.path().join(&asset.name);
        let mut output = fs::File::create(&target).map_err(|e| format!("Could not prepare the playlist audio: {e}"))?;
        let copied = std::io::copy(&mut entry, &mut output).map_err(|e| format!("Could not read the playlist audio: {e}"))?;
        drop(output);
        if copied != size || crate::identity::content_hash(&target)? != asset.hash {
            return Err("The playlist audio is incomplete or damaged.".into());
        }
        list.audio_paths.push(AudioSource::File(target));
    }
    if entries.next().is_some() {
        return Err("The playlist contains unexpected files.".into());
    }
    list.staging = Some(staging);
    Ok(list)
}

fn track_meta(track: &TrackRow) -> TrackMeta {
    let source = track.download_source.clone().or_else(|| {
        (track.tidal_id.is_some() && track.youtube_id.is_none()).then(|| "tidal".to_string())
    });
    TrackMeta {
        title: track.title.clone(),
        artists: track.artist.clone().into_iter().collect(),
        album: track.album.clone().unwrap_or_default(),
        album_artist: track.album_artist.clone().unwrap_or_default(),
        release_date: track.year.map(|year| year.to_string()).unwrap_or_default(),
        track_number: track.track_no,
        disc_number: track.disc_no,
        genres: track.genre.clone().into_iter().collect(),
        duration_ms: Some(track.duration_ms),
        youtube_id: track.youtube_id.clone(),
        tidal_id: track.tidal_id.clone(),
        source_url: source.as_deref().filter(|source| *source == "tidal")
            .and_then(|_| track.tidal_id.as_deref())
            .and_then(crate::tidal::track_link),
        download_source: source,
        ..TrackMeta::default()
    }
}

pub(crate) fn export(
    app: &AppHandle,
    path: &Path,
    name: String,
    ids: &[String],
) -> Result<usize, String> {
    let catalog = app.state::<Catalog>();
    let list = export_list(&catalog, name, ids)?;
    write_list(app, path, &list)
}

pub(crate) fn export_playlist(app: &AppHandle, path: &Path, playlist_id: &str) -> Result<usize, String> {
    let catalog = app.state::<Catalog>();
    let list = playlist_export_list(&catalog, playlist_id)?;
    write_list(app, path, &list)
}

fn playlist_export_list(catalog: &Catalog, playlist_id: &str) -> Result<WaveList, String> {
    let playlist = catalog.playlists()?.into_iter()
        .find(|playlist| playlist.id == playlist_id)
        .ok_or("That playlist is no longer available.")?;
    export_list(catalog, playlist.name, &catalog.playlist_entries(playlist_id)?)
}

fn export_list(catalog: &Catalog, name: String, ids: &[String]) -> Result<WaveList, String> {
    let tracks = catalog.tracks_by_ids(ids)?;
    let pending: HashMap<String, PendingTrack> = catalog.playlists()?.into_iter()
        .flat_map(|playlist| playlist.pending)
        .map(|track| (track.id.clone(), track))
        .collect();
    let mut words = Vec::with_capacity(ids.len());
    let mut audio = Vec::with_capacity(ids.len());
    let mut audio_assets = Vec::new();
    let mut audio_paths = Vec::new();
    let mut audio_indices = HashMap::new();
    let mut total = 0u64;
    let mut cached: HashMap<String, Option<String>> = HashMap::new();
    let entries = ids.iter().map(|id| {
        let (meta, text) = if let Some(track) = pending.get(id) {
            (track.meta(), track.synced_lyrics.clone())
        } else if let Some(track) = tracks.get(id) {
            let text = match cached.get(id) {
                Some(text) => text.clone(),
                None => {
                    let text = lyrics::read_track(&catalog.root(), track, MAX_FILE_BYTES - total)?;
                    cached.insert(id.clone(), text.clone());
                    text
                }
            };
            (track_meta(track), text)
        } else {
            return Err(format!("A selected song is no longer in the library: {id}"));
        };
        total = total.saturating_add(text.as_ref().map_or(0, |text| text.len() as u64));
        if total > MAX_FILE_BYTES {
            return Err("The playlist lyrics are too large to export.".into());
        }
        words.push(text);
        let asset = if let Some(index) = audio_indices.get(id) {
            *index
        } else if let Some(track) = tracks.get(id) {
            let editor = catalog.editor_cuts(id)?;
            let backup = catalog.root().join(library::CONFIG_DIR).join("audio-backups").join(id);
            let edited = catalog.meta(&format!("edited-audio:{id}")).is_some()
                || fs::read_dir(backup).ok().is_some_and(|mut entries| entries.next().is_some())
                || editor.is_some();
            let index = if edited {
                let path = library::audio_file(&catalog.root(), track)?;
                let extension = path.extension().and_then(|value| value.to_str())
                    .map(str::to_lowercase)
                    .filter(|extension| library::AUDIO_EXTENSIONS.contains(&extension.as_str()))
                    .ok_or("The edited audio format is not supported.")?;
                let stamp = crate::identity::stamp_of(&path)?;
                if stamp.bytes > MAX_AUDIO_BYTES {
                    return Err("Playlist audio must be at most 4 GiB per song and 64 GiB in total.".into());
                }
                if track.missing || stamp.bytes == 0 || stamp.bytes != track.bytes
                    || stamp.modified_ms != track.modified_ms
                {
                    return Err(format!("The audio for {} is unavailable or changed. Rescan the library and try again.", track.title));
                }
                let hash = crate::identity::content_hash(&path)?;
                if let Some(record) = &editor {
                    if track.content_hash.as_deref() != Some(record.source_hash.as_str()) || record.source_hash != hash {
                        return Err(format!("The original audio for {} changed since it was cut.", track.title));
                    }
                    record.audio_cuts(track.duration_ms)?;
                }
                let index = audio_assets.len();
                audio_assets.push(AudioAsset {
                    name: format!("{index}.{extension}"),
                    hash,
                    editor,
                });
                audio_paths.push(AudioSource::Track {
                    root: catalog.root().to_path_buf(),
                    row: Box::new(track.clone()),
                });
                Some(index)
            } else {
                None
            };
            audio_indices.insert(id.clone(), index);
            index
        } else {
            None
        };
        audio.push(asset);
        Ok(meta)
    }).collect::<Result<Vec<_>, _>>()?;
    let list = WaveList {
        format: "wave-playlist".into(),
        version: if audio_assets.is_empty() { VERSION }
            else if audio_assets.iter().any(|asset| asset.editor.is_some()) { CUT_VERSION }
            else { AUDIO_VERSION },
        name,
        tracks: entries,
        lyrics: if words.iter().any(Option::is_some) { words } else { Vec::new() },
        audio: if audio_assets.is_empty() { Vec::new() } else { audio },
        audio_assets,
        audio_paths,
        staging: None,
    };
    list.validate()?;
    Ok(list)
}

fn encode_list(list: &WaveList) -> Result<Vec<u8>, String> {
    let raw = serde_json::to_vec(list).map_err(|e| e.to_string())?;
    if raw.len() as u64 > MAX_FILE_BYTES {
        return Err("The playlist export is too large to save.".into());
    }
    let mut bytes = MAGIC.to_vec();
    brotli::CompressorReader::new(raw.as_slice(), 4096, 11, 22)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not compress the playlist export: {e}"))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("The playlist export is too large to save.".into());
    }
    Ok(bytes)
}

fn write_list(_app: &AppHandle, path: &Path, list: &WaveList) -> Result<usize, String> {
    #[cfg(target_os = "android")]
    if path.to_string_lossy().starts_with("content://") {
        for audio in &list.audio_paths {
            if let AudioSource::Track { root, row } = audio {
                if library::audio_reference(root, row)?.as_deref() == path.to_str() {
                    return Err("Choose a different export file; this is edited audio in the playlist.".into());
                }
            }
        }
        let target = FilePath::from_str(&path.to_string_lossy()).map_err(|e| e.to_string())?;
        let mut options = OpenOptions::new();
        options.write(true).truncate(true);
        let mut file = _app.fs().open(target, options)
            .map_err(|e| format!("Could not save the export: {e}"))?;
        write_export(&mut file, list)?;
        return Ok(list.tracks.len());
    }
    if let Ok(target) = fs::canonicalize(path) {
        if list.audio_paths.iter().any(|audio| audio.open().and_then(|path| {
            fs::canonicalize(path).map_err(|e| e.to_string())
        }).is_ok_and(|source| source == target)) {
            return Err("Choose a different export file; this is edited audio in the playlist.".into());
        }
    }
    let parent = path.parent().filter(|parent| !parent.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let mut file = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("Could not prepare the export: {e}"))?;
    write_export(file.as_file_mut(), list)?;
    file.persist(path).map_err(|e| format!("Could not save the export: {e}"))?;
    Ok(list.tracks.len())
}

fn write_export(mut output: impl Write, list: &WaveList) -> Result<(), String> {
    if list.audio_assets.is_empty() {
        output.write_all(&encode_list(list)?).map_err(|e| format!("Could not save the export: {e}"))?;
        return Ok(());
    }
    list.validate()?;
    if list.audio_paths.len() != list.audio_assets.len() {
        return Err("The edited audio is unavailable.".into());
    }
    let raw = serde_json::to_vec(list).map_err(|e| e.to_string())?;
    if raw.len() as u64 > MAX_FILE_BYTES {
        return Err("The playlist export is too large to save.".into());
    }
    let mut compressed = Vec::new();
    brotli::CompressorReader::new(raw.as_slice(), 4096, 11, 22)
        .read_to_end(&mut compressed).map_err(|e| format!("Could not compress the playlist export: {e}"))?;
    output.write_all(if list.version == CUT_VERSION { CUT_MAGIC } else { AUDIO_MAGIC })
        .map_err(|e| format!("Could not save the export: {e}"))?;
    let mut archive = tar::Builder::new(output);
    let mut header = tar::Header::new_gnu();
    header.set_size(compressed.len() as u64);
    header.set_mode(0o600);
    header.set_cksum();
    archive.append_data(&mut header, "playlist.json.br", compressed.as_slice())
        .map_err(|e| format!("Could not save the playlist: {e}"))?;
    let mut total = 0u64;
    for (asset, source) in list.audio_assets.iter().zip(&list.audio_paths) {
        let path = source.open()?;
        let stamp = crate::identity::stamp_of(&path)?;
        total = total.checked_add(stamp.bytes).ok_or("The playlist audio is too large.")?;
        if stamp.bytes == 0 || stamp.bytes > MAX_AUDIO_BYTES || total > MAX_ARCHIVE_BYTES {
            return Err("Playlist audio must be at most 4 GiB per song and 64 GiB in total.".into());
        }
        let mut file = crate::audio_io::open(&path).map_err(|e| format!("Could not read the edited audio: {e}"))?;
        let mut header = tar::Header::new_gnu();
        header.set_size(stamp.bytes);
        header.set_mode(0o600);
        header.set_cksum();
        archive.append_data(&mut header, Path::new("audio").join(&asset.name), &mut file)
            .map_err(|e| format!("Could not save the edited audio: {e}"))?;
        if crate::identity::stamp_of(&path)? != stamp || crate::identity::content_hash(&path)? != asset.hash {
            return Err("The edited audio changed during export. Try again.".into());
        }
    }
    archive.finish().map_err(|e| format!("Could not finish the playlist export: {e}"))
}

fn staging_dir(app: &AppHandle) -> Result<import_source::DownloadStaging, String> {
    let dir = crate::profiles::cache_dir(app)?.join("transfer");
    import_source::reserve_staging(&dir)
}

fn restore_lyrics(catalog: &Catalog, id: &str, text: Option<&str>, label: &str, report: &mut Reporter) -> bool {
    match lyrics::restore(catalog, id, text) {
        Ok(saved) => saved,
        Err(error) => {
            report.fail(format!("{label}: {error}"));
            false
        }
    }
}

fn verify_audio(catalog: &Catalog, row: &TrackRow, hash: &str) -> Result<(), String> {
    let path = library::audio_file(&catalog.root(), row)?;
    let stamp = crate::identity::stamp_of(&path)
        .map_err(|_| format!("The existing audio for {} is unavailable or changed.", row.title))?;
    if row.missing || stamp.bytes != row.bytes || stamp.modified_ms != row.modified_ms
        || crate::identity::content_hash(&path)? != hash
    {
        return Err(format!("The existing audio for {} changed. Rescan the library and try again.", row.title));
    }
    Ok(())
}

fn save_audio_sources(catalog: &Catalog, id: &str, meta: &TrackMeta, new_audio: bool) -> Result<(), String> {
    if let Some(video_id) = meta.youtube_id() {
        catalog.set_youtube_id(id, &video_id)?;
    }
    if let Some(tidal_id) = meta.tidal_id().as_deref().filter(|id|
        !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()))
    {
        if !new_audio {
            catalog.preserve_unknown_source(id)?;
        }
        catalog.set_tidal_id(id, tidal_id)?;
    }
    if new_audio {
        let source = meta.download_source.as_deref().filter(|source| matches!(*source, "tidal" | "youtube" | "unknown"))
            .or_else(|| meta.wavelist_uses_tidal().then_some("tidal"))
            .or_else(|| meta.youtube_id().is_some().then_some("youtube"));
        if let Some(source) = source {
            catalog.set_download_source(id, source)?;
        }
    }
    Ok(())
}

fn fetch_transfer<T>(
    meta: &TrackMeta,
    tidal: impl FnOnce() -> Result<T, String>,
    youtube: impl FnOnce(&TrackMeta) -> Result<T, String>,
) -> Result<T, String> {
    if meta.wavelist_uses_tidal() {
        tidal()
    } else {
        let mut meta = meta.clone();
        if meta.source_url.as_deref().and_then(crate::tidal::track_id_from_link).is_some() {
            meta.source_url = None;
        }
        youtube(&meta)
    }
}

fn import_audio(
    catalog: &Catalog,
    list: &WaveList,
    mut land: impl FnMut(&Path) -> Result<import::Landed, String>,
) -> Result<(Vec<Option<String>>, ImportOutcome), String> {
    let mut ids = vec![None; list.tracks.len()];
    let mut imported: HashMap<usize, String> = HashMap::new();
    let mut outcome = ImportOutcome::default();
    for (position, index) in list.audio.iter().enumerate() {
        let Some(index) = index else { continue };
        if let Some(id) = imported.get(index) {
            save_audio_sources(catalog, id, &list.tracks[position], false)?;
            ids[position] = Some(id.clone());
            outcome.duplicates += 1;
            continue;
        }
        let asset = list.audio_assets.get(*index).ok_or("The playlist audio is unavailable.")?;
        if let Some(row) = catalog.find_by_hash(&asset.hash)?.filter(|row| !row.missing) {
            verify_audio(catalog, &row, &asset.hash)?;
            let existing = catalog.editor_cuts(&row.id)?;
            if existing.is_some() && existing != asset.editor {
                return Err(format!("{}: this audio already exists with different cuts.", import_source::track_label(&list.tracks[position])));
            }
        }
        let path = list.audio_paths.get(*index).ok_or("The edited audio is unavailable.")?.open()?;
        let song = land(&path).map_err(|e| format!("{}: {e}", import_source::track_label(&list.tracks[position])))?;
        let row = catalog.track(&song.id)?.ok_or("The imported audio is unavailable.")?;
        verify_audio(catalog, &row, &asset.hash)?;
        save_audio_sources(catalog, &song.id, &list.tracks[position], !song.duplicate)?;
        let existing = catalog.editor_cuts(&song.id)?;
        if existing.is_some() && existing != asset.editor {
            return Err(format!("{}: this audio already exists with different cuts.", import_source::track_label(&list.tracks[position])));
        }
        if let Some(editor) = &asset.editor {
            let hash = row.content_hash.ok_or("The imported audio has no content hash.")?;
            if hash != asset.hash {
                return Err("The imported audio does not match the playlist.".into());
            }
            outcome.lyrics += usize::from(lyrics::restore(catalog, &song.id, list.lyrics_at(position))?);
            if existing.is_none() {
                let mut record = editor.clone();
                record.source_hash = hash;
                catalog.set_editor_cuts(&song.id, Some(&record))?;
            }
        } else {
            catalog.set_meta(&format!("edited-audio:{}", song.id), "1")?;
        }
        outcome.songs += usize::from(!song.duplicate);
        outcome.duplicates += usize::from(song.duplicate);
        outcome.similar += usize::from(song.similar);
        outcome.images += usize::from(song.cover);
        outcome.lyrics += usize::from(song.lyrics);
        ids[position] = Some(song.id.clone());
        imported.insert(*index, song.id);
    }
    Ok((ids, outcome))
}

pub(crate) fn run(
    app: &AppHandle,
    path: &Path,
    report: &mut Reporter,
    create_playlist: bool,
) -> Result<ImportOutcome, String> {
    report.phase("resolving", "Reading the Wave playlist.");
    let catalog = app.state::<Catalog>();
    let list = read(path, &catalog.root().join(library::CONFIG_DIR))?;
    let mut existing = import_source::catalog_index(&catalog)?;

    let wanted = list
        .tracks
        .iter().enumerate()
        .any(|(position, meta)| list.audio.get(position).and_then(Option::as_ref).is_none()
            && import_source::held(&existing, meta).is_none());
    let log = if wanted {
        // A song the library already holds is never downloaded, so an import
        // with nothing left to fetch leaves the last log standing.
        download_log::begin(app, "wavelist")
    } else {
        None
    };
    if let Some(log) = &log {
        log.link(&list.name, list.tracks.len());
    }
    let mut tools: Option<Result<download::Tools, String>> = None;

    if !list.audio_assets.is_empty() {
        report.phase("resolving", "Importing edited audio.");
    }
    let (embedded, imported) = import_audio(&catalog, &list, |path| import::land(app, path))?;
    let staging = staging_dir(app)?;

    let result = (|| {
        report.phase("downloading", "Downloading missing songs.");
        report.count(list.tracks.len());

        let mut ids: Vec<Option<String>> = vec![None; list.tracks.len()];
        let mut songs = imported.songs;
        let mut images = imported.images;
        let mut lyrics = imported.lyrics;
        let mut similar = imported.similar;
        let mut duplicates = imported.duplicates;

        for (position, meta) in list.tracks.iter().enumerate() {
            let label = import_source::track_label(meta);
            report.at(position + 1, &label);

            if let Some(id) = &embedded[position] {
                lyrics += usize::from(restore_lyrics(&catalog, id, list.lyrics_at(position), &label, report));
                ids[position] = Some(id.clone());
                continue;
            }

            // A song the library already holds keeps its place without a download.
            if let Some(id) = import_source::held(&existing, meta) {
                lyrics += usize::from(restore_lyrics(&catalog, id, list.lyrics_at(position), &label, report));
                ids[position] = Some(id.clone());
                duplicates += 1;
                report.reuse(&label);
                continue;
            }

            let job = download::Job {
                key: position,
                meta,
                dir: staging.path().join(position.to_string()),
                cover: None,
            };
            let file = fetch_transfer(meta, || crate::tidal_download::fetch(app, &job), |meta| {
                let tools = tools.get_or_insert_with(|| {
                    let bundled = tools::bundled_dir(app);
                    download::resolve_tools(&read_env(app), bundled.as_deref())
                });
                match tools {
                    Ok(tools) => download::download(tools, meta, &job.dir, None),
                    Err(error) => Err(error.clone()),
                }
            });
            let file = match file {
                Ok(file) => file,
                Err(error) => {
                    report.fail(format!("{label}: {error}"));
                    continue;
                }
            };

            match import::land_download(app, &file) {
                Ok(song) => {
                    let restored = restore_lyrics(&catalog, &song.id, list.lyrics_at(position), &label, report);
                    let done = import::complete(app, &song.id);

                    songs += usize::from(!song.duplicate);
                    duplicates += usize::from(song.duplicate);
                    images += usize::from(song.cover || done.cover);
                    lyrics += usize::from(restored || song.lyrics || done.lyrics);
                    similar += usize::from(song.similar);
                    if let Some(row) = catalog.track(&song.id)? {
                        import_source::remember(&mut existing, row);
                    }
                    ids[position] = Some(song.id);
                }
                Err(error) => report.fail(format!("{label}: {error}")),
            }
        }

        let mut outcome = ImportOutcome {
            songs,
            images,
            lyrics,
            skipped: 0,
            duplicates,
            similar,
            playlist: None,
            playlist_id: None,
            track_ids: Vec::new(),
            errors: Vec::new(),
            state: PersistedState::default(),
        };

        if create_playlist {
            let (entries, pending) = playlist_entries(&list, ids);
            outcome.skipped = pending.len();
            let id = catalog.create_imported_playlist(&list.name, &entries, &pending)?;
            outcome.playlist = Some(list.name.clone());
            outcome.playlist_id = Some(id);
        }

        outcome.errors.extend_from_slice(report.failures());
        import::remember_import(app, "wavelist", &list.name, &outcome);
        library::scan(app, &catalog, false);
        outcome.refresh_state(app, &app.state::<Store>());
        Ok(outcome)
    })();

    staging.cleanup();
    result
}

#[cfg(any(target_os = "android", test))]
fn imported_entries(
    tracks: &[TrackMeta],
    words: &[Option<String>],
    existing: &import_source::TrackIndex,
    embedded: &[Option<String>],
) -> (Vec<String>, Vec<PendingTrack>, usize) {
    let mut entries = Vec::with_capacity(tracks.len());
    let mut pending = Vec::new();
    let mut matched = 0;
    for (position, meta) in tracks.iter().enumerate() {
        if let Some(id) = embedded.get(position).and_then(Option::as_ref) {
            entries.push(id.clone());
        } else if let Some(id) = import_source::held(existing, meta) {
            entries.push(id.clone());
            matched += 1;
        } else {
            let mut track = PendingTrack::from_meta(meta, "wavelist", "");
            track.synced_lyrics = words.get(position).cloned().flatten();
            entries.push(track.id.clone());
            pending.push(track);
        }
    }
    (entries, pending, matched)
}

#[cfg(target_os = "android")]
fn run_phone(app: &AppHandle, path: &str, report: &mut Reporter, create_playlist: bool) -> Result<ImportOutcome, String> {
    let guard = crate::library_work::Guard::start(app, "Importing songs");
    report.phase("resolving", "Reading the Wave playlist.");
    let selected = FilePath::from_str(path).map_err(|e| e.to_string())?;
    let mut options = OpenOptions::new();
    options.read(true);
    let file = app.fs().open(selected, options)
        .map_err(|e| format!("Could not open the export: {e}"))?;
    let catalog = app.state::<Catalog>();
    let list = read_list_in(file, &catalog.root().join(library::CONFIG_DIR))?;
    report.phase("resolving", "Matching songs in your library.");
    let existing = import_source::catalog_index(&catalog)?;
    let (embedded, imported) = import_audio(&catalog, &list, |path| import::land(app, path))?;
    if !create_playlist {
        let result = import_phone_songs(app, &catalog, &list, existing, &embedded, imported, report);
        crate::loudness::schedule(app, guard);
        return result;
    }
    let (entries, pending, matched) = imported_entries(&list.tracks, &list.lyrics, &existing, &embedded);
    let playlist_id = catalog.create_imported_playlist(&list.name, &entries, &pending)?;
    let pending_ids: std::collections::HashSet<&str> = pending.iter().map(|track| track.id.as_str()).collect();
    let restored: usize = entries.iter().enumerate().filter(|(_, id)| !pending_ids.contains(id.as_str()))
        .map(|(position, id)| {
            let label = import_source::track_label(&list.tracks[position]);
            usize::from(restore_lyrics(&catalog, id, list.lyrics_at(position), &label, report))
        }).sum();
    let mut outcome = imported;
    outcome.duplicates += matched;
    outcome.skipped = pending.len();
    outcome.lyrics += restored;
    outcome.errors = report.failures().to_vec();
    outcome.playlist = Some(list.name.clone());
    outcome.playlist_id = Some(playlist_id);
    import::remember_import(app, "wavelist", &list.name, &outcome);
    outcome.refresh_state(app, &app.state::<Store>());
    if outcome.songs > 0 {
        crate::loudness::schedule(app, guard);
    }
    Ok(outcome)
}

#[cfg(any(target_os = "android", test))]
fn import_songs(
    catalog: &Catalog,
    tracks: &[TrackMeta],
    words: &[Option<String>],
    mut known: import_source::TrackIndex,
    embedded: &[Option<String>],
    mut outcome: ImportOutcome,
    report: &mut Reporter,
    mut fetch: impl FnMut(usize, &TrackMeta) -> Result<import::Landed, String>,
    mut complete: impl FnMut(&str) -> import::Complete,
) -> Result<ImportOutcome, String> {
    report.phase("downloading", "Downloading missing songs.");
    report.count(tracks.len());
    for (position, meta) in tracks.iter().enumerate() {
        let label = import_source::track_label(meta);
        report.at(position + 1, &label);
        if let Some(id) = embedded.get(position).and_then(Option::as_ref) {
            outcome.lyrics += usize::from(restore_lyrics(
                catalog, id, words.get(position).and_then(Option::as_deref), &label, report,
            ));
            continue;
        }
        if let Some(id) = import_source::held(&known, meta) {
            outcome.lyrics += usize::from(restore_lyrics(
                catalog, id, words.get(position).and_then(Option::as_deref), &label, report,
            ));
            outcome.duplicates += 1;
            report.reuse(&label);
            continue;
        }
        match fetch(position, meta) {
            Ok(song) => {
                outcome.songs += usize::from(!song.duplicate);
                outcome.duplicates += usize::from(song.duplicate);
                outcome.similar += usize::from(song.similar);
                let restored = restore_lyrics(
                    catalog, &song.id, words.get(position).and_then(Option::as_deref), &label, report,
                );
                let done = complete(&song.id);
                outcome.images += usize::from(song.cover || done.cover);
                outcome.lyrics += usize::from(restored || song.lyrics || done.lyrics);
                if let Some(row) = catalog.track(&song.id)? {
                    import_source::remember(&mut known, row);
                }
            }
            Err(error) => report.fail(format!("{label}: {error}")),
        }
    }
    outcome.errors = report.failures().to_vec();
    Ok(outcome)
}

#[cfg(target_os = "android")]
fn import_phone_songs(
    app: &AppHandle,
    catalog: &Catalog,
    list: &WaveList,
    existing: import_source::TrackIndex,
    embedded: &[Option<String>],
    imported: ImportOutcome,
    report: &mut Reporter,
) -> Result<ImportOutcome, String> {
    let staging = staging_dir(app)?;
    let mut yt = None;
    let result = import_songs(catalog, &list.tracks, &list.lyrics, existing, embedded, imported, report, |position, meta| {
        let job = download::Job {
            key: position,
            meta,
            dir: staging.path().join(position.to_string()),
            cover: None,
        };
        let file = fetch_transfer(meta, || crate::tidal_download::fetch(app, &job), |meta| {
            if yt.is_none() {
                yt = Some(crate::youtube_phone::extractor()?);
            }
            let youtube_job = download::Job { meta, key: job.key, dir: job.dir.clone(), cover: None };
            crate::youtube_phone::fetch_matching(yt.as_ref().unwrap(), &youtube_job)
        });
        let result = file.and_then(|file| import::land_download(app, &file));
        let _ = fs::remove_dir_all(&job.dir);
        result
    }, |id| import::complete(app, id));
    staging.cleanup();
    let mut outcome = result?;
    import::remember_import(app, "wavelist", &list.name, &outcome);
    outcome.refresh_state(app, &app.state::<Store>());
    Ok(outcome)
}

pub(crate) fn resolve_imported(catalog: &Catalog) -> Result<(), String> {
    let lists = catalog.playlists()?;
    if !lists.iter().any(|list| list.pending.iter().any(|track| track.source == "wavelist" || track.source == "wavelist-tidal")) {
        return Ok(());
    }
    let existing = import_source::catalog_index(catalog)?;
    for list in lists {
        let mut matches = Vec::new();
        for track in list.pending.iter().filter(|track| track.source == "wavelist" || track.source == "wavelist-tidal") {
            if let Some(id) = import_source::held(&existing, &track.meta()) {
                lyrics::restore(catalog, id, track.synced_lyrics.as_deref())?;
                matches.push((track.id.clone(), id.clone()));
            }
        }
        if !matches.is_empty() {
            catalog.resolve_imported_pending(&list.id, &matches)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn export_wavelist(
    app: AppHandle,
    path: String,
    name: String,
    track_ids: Vec<String>,
    playlist_id: Option<String>,
) -> Result<usize, String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        match playlist_id {
            Some(id) => export_playlist(&app, Path::new(&path), &id),
            None => export(&app, Path::new(&path), name, &track_ids),
        }
    })
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_wavelist(app: AppHandle, path: String, create_playlist: bool) -> Result<ImportOutcome, String> {
    let work = crate::profiles::Work::start();
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let mut report = Reporter::new(&app, PROGRESS_EVENT, Output::Events);
        #[cfg(target_os = "android")]
        let result = run_phone(&app, &path, &mut report, create_playlist);
        #[cfg(not(target_os = "android"))]
        let result = run(&app, Path::new(&path), &mut report, create_playlist);
        match &result {
            Ok(_) => report.phase("done", "Finished."),
            Err(error) => report.phase("failed", error),
        }
        result
    }).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list() -> WaveList {
        WaveList {
            format: "wave-playlist".into(),
            version: VERSION,
            name: "A playlist".into(),
            tracks: vec![TrackMeta {
                title: "Song".into(),
                artists: vec!["Artist".into()],
                album: "Album".into(),
                genres: vec!["Rock".into()],
                ..TrackMeta::default()
            }],
            lyrics: Vec::new(),
            audio: Vec::new(),
            audio_assets: Vec::new(),
            audio_paths: Vec::new(),
            staging: None,
        }
    }

    fn write(name: &str, body: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wave-transfer-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("list.wavelist");
        fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn round_trip_keeps_the_song_list() {
        let list = read_list(encode_list(&list()).unwrap().as_slice()).unwrap();
        list.validate().unwrap();
        assert_eq!(list.tracks[0].title, "Song");
        assert_eq!(list.tracks[0].artists, vec!["Artist"]);
        assert_eq!(list.tracks[0].genres, vec!["Rock"]);
    }

    #[test]
    fn mixed_sources_survive_export_import_and_retry() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(source.path()).unwrap();
        for id in ["tidal", "youtube", "legacy-tidal", "legacy-dual"] {
            catalog.upsert_track(&TrackRow {
                id: id.into(), rel_path: format!("{id}.mp3"), title: id.into(),
                artist: Some("Artist".into()), ..TrackRow::default()
            }).unwrap();
            catalog.set_tidal_id(id, "123").unwrap();
        }
        for id in ["tidal", "youtube", "legacy-dual"] {
            catalog.set_youtube_id(id, "abcdefghijk").unwrap();
        }
        catalog.set_download_source("tidal", "tidal").unwrap();
        catalog.set_download_source("youtube", "youtube").unwrap();
        let pending = PendingTrack::from_meta(&TrackMeta {
            title: "waiting".into(), tidal_id: Some("456".into()), ..TrackMeta::default()
        }, "tidal", "");
        let entries = vec![
            "tidal".into(), "youtube".into(), "legacy-tidal".into(),
            "legacy-dual".into(), pending.id.clone(),
        ];
        let id = catalog.create_imported_playlist("Mixed", &entries, &[pending]).unwrap();
        let exported = playlist_export_list(&catalog, &id).unwrap();
        let list = read_list(encode_list(&exported).unwrap().as_slice()).unwrap();
        let routes: Vec<_> = list.tracks.iter().map(TrackMeta::wavelist_uses_tidal).collect();
        assert_eq!(routes, [true, false, true, false, true]);
        assert_eq!(list.tracks[0].source_url.as_deref(), Some("https://tidal.com/browse/track/123"));
        assert_eq!(list.tracks[4].source_url.as_deref(), Some("https://tidal.com/browse/track/456"));
        assert_eq!(list.tracks[1].download_source.as_deref(), Some("youtube"));

        let (entries, waiting) = playlist_entries(&list, vec![None; list.tracks.len()]);
        let (_, phone_waiting, _) = imported_entries(
            &list.tracks, &list.lyrics, &import_source::TrackIndex::default(), &[],
        );
        assert_eq!(phone_waiting.iter().map(|track| download::uses_tidal(&track.source)).collect::<Vec<_>>(), routes);
        let catalog = Catalog::open(destination.path()).unwrap();
        let id = catalog.create_imported_playlist("Imported", &entries, &waiting).unwrap();
        drop(catalog);
        let catalog = Catalog::open(destination.path()).unwrap();
        let restored = catalog.playlists().unwrap().into_iter().find(|list| list.id == id).unwrap();
        assert_eq!(restored.entries, entries);
        assert_eq!(restored.pending.iter().map(|track| download::uses_tidal(&track.source)).collect::<Vec<_>>(), routes);
        let again = playlist_export_list(&catalog, &id).unwrap();
        assert_eq!(again.tracks[4].tidal_id.as_deref(), Some("456"));
        assert_eq!(again.tracks[0].source_url.as_deref(), Some("https://tidal.com/browse/track/123"));
    }

    #[test]
    fn transfer_dispatch_keeps_sources_and_never_falls_back() {
        let tidal: TrackMeta = serde_json::from_value(serde_json::json!({
            "title": "Tidal", "tidalId": "123", "youtubeId": "abcdefghijk",
            "sourceUrl": "https://tidal.com/browse/track/123", "downloadSource": "tidal"
        })).unwrap();
        assert_eq!(fetch_transfer::<()>(&tidal, || Err("Tidal failed".into()), |_| {
            panic!("Tidal failures must not fall back to YouTube")
        }).unwrap_err(), "Tidal failed");

        let youtube = TrackMeta { download_source: Some("youtube".into()), youtube_id: None, ..tidal.clone() };
        assert_eq!(fetch_transfer(&youtube, || panic!("explicit YouTube source must win"), |meta| {
            assert!(meta.source_url.is_none());
            Ok("youtube")
        }).unwrap(), "youtube");
        let old_tidal: TrackMeta = serde_json::from_value(serde_json::json!({"tidalId": "123"})).unwrap();
        let old_both: TrackMeta = serde_json::from_value(serde_json::json!({
            "tidalId": "123", "youtubeId": "abcdefghijk"
        })).unwrap();
        assert!(old_tidal.wavelist_uses_tidal());
        assert!(!old_both.wavelist_uses_tidal());

        let mut index = import_source::TrackIndex::default();
        import_source::remember(&mut index, TrackRow {
            id: "held".into(), title: "Different title".into(), tidal_id: Some("123".into()),
            ..TrackRow::default()
        });
        let url_only = TrackMeta { tidal_id: None, youtube_id: None, ..tidal };
        assert_eq!(import_source::held(&index, &url_only).map(String::as_str), Some("held"));
    }

    #[test]
    fn reused_audio_keeps_unknown_provenance() {
        let catalog = Catalog::in_memory().unwrap();
        catalog.upsert_track(&TrackRow {
            id: "held".into(), rel_path: "held.wav".into(), title: "Held".into(),
            ..TrackRow::default()
        }).unwrap();
        let meta = TrackMeta { tidal_id: Some("123".into()), ..TrackMeta::default() };
        save_audio_sources(&catalog, "held", &meta, false).unwrap();
        let row = catalog.track("held").unwrap().unwrap();
        assert_eq!(row.tidal_id.as_deref(), Some("123"));
        assert_eq!(row.download_source.as_deref(), Some("unknown"));
        assert!(!track_meta(&row).wavelist_uses_tidal());
        catalog.delete_tracks(&["held".into()]).unwrap();
        assert!(catalog.meta("tidal:held").is_none());
        assert!(catalog.meta("download-source:held").is_none());
    }

    fn tagged_wav(path: &Path, sample: i16) {
        use lofty::prelude::{Accessor, TagExt};
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&38u32.to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&8000u32.to_le_bytes());
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&2u32.to_le_bytes());
        bytes.extend_from_slice(&sample.to_le_bytes());
        fs::write(path, bytes).unwrap();
        let mut tag = lofty::tag::Tag::new(lofty::tag::TagType::Id3v2);
        tag.set_title("Song".into());
        tag.set_artist("Artist".into());
        tag.save_to_path(path, lofty::config::WriteOptions::default()).unwrap();
    }

    fn cut_wav(path: &Path) {
        let samples = 32_000u32;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + samples * 2).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&8000u32.to_le_bytes());
        bytes.extend_from_slice(&16000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&(samples * 2).to_le_bytes());
        bytes.resize(bytes.len() + samples as usize * 2, 0);
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn exports_cut_audio_from_a_linked_original() {
        let root = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(root.path()).unwrap();
        let audio = root.path().join("original.wav");
        cut_wav(&audio);
        let id = crate::identity::new_id();
        let dir = library::track_dir(root.path(), &id);
        fs::create_dir_all(&dir).unwrap();
        let link = dir.join("audio.wave-link");
        fs::write(&link, serde_json::to_vec(&library::AudioLink {
            source: audio.to_string_lossy().into_owned(),
            name: "original.wav".into(),
        }).unwrap()).unwrap();
        let row = library::describe_link(root.path(), &id, &link, &audio, "original.wav", None).unwrap();
        catalog.upsert_track(&row).unwrap();
        let record: EditorCutRecord = serde_json::from_value(serde_json::json!({
            "version": 1, "sourceHash": row.content_hash,
            "cuts": [{
                "startMs": 1000, "endMs": 2000,
                "ranges": [{"startMs": 1000, "endMs": 2000}],
                "lyricRanges": [], "withLyrics": false, "removedLyrics": []
            }],
            "savedLyricIds": [], "lyricsSnapshot": null
        })).unwrap();
        catalog.set_editor_cuts(&id, Some(&record)).unwrap();
        let list = export_list(&catalog, "Cuts".into(), &[id]).unwrap();
        let mut bytes = Vec::new();
        write_export(&mut bytes, &list).unwrap();
        let restored = read_list(bytes.as_slice()).unwrap();
        assert_eq!(fs::read(restored.audio_paths[0].open().unwrap()).unwrap(), fs::read(&audio).unwrap());
        assert_eq!(restored.audio_assets[0].editor.as_ref(), Some(&record));
    }

    #[test]
    fn cut_history_and_original_audio_round_trip_without_duplicate_audio() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let original = Catalog::open(source.path()).unwrap();
        let input = source.path().join("input.wav");
        cut_wav(&input);
        let landed = import::land_at(source.path(), &original, &input).unwrap();
        let row = original.track(&landed.id).unwrap().unwrap();
        let words = "[00:01.000]Original lyrics\n";
        assert!(lyrics::restore(&original, &landed.id, Some(words)).unwrap());
        let record: EditorCutRecord = serde_json::from_value(serde_json::json!({
            "version": 1,
            "sourceHash": row.content_hash,
            "cuts": [{
                "startMs": 1000, "endMs": 2000,
                "ranges": [{"startMs": 1000, "endMs": 2000}],
                "lyricRanges": [], "withLyrics": false, "removedLyrics": []
            }],
            "savedLyricIds": [], "lyricsSnapshot": words
        })).unwrap();
        original.set_editor_cuts(&landed.id, Some(&record)).unwrap();
        let exported = export_list(&original, "Cuts".into(), &[landed.id.clone(), landed.id]).unwrap();
        assert_eq!(exported.version, CUT_VERSION);
        assert_eq!(exported.audio, [Some(0), Some(0)]);
        assert_eq!(exported.audio_assets.len(), 1);
        let mut bytes = Vec::new();
        write_export(&mut bytes, &exported).unwrap();
        assert!(bytes.starts_with(CUT_MAGIC));
        let list = read_list(bytes.as_slice()).unwrap();
        assert_eq!(fs::read(list.audio_paths[0].open().unwrap()).unwrap(), fs::read(&input).unwrap());

        let catalog = Catalog::open(destination.path()).unwrap();
        let (ids, outcome) = import_audio(&catalog, &list, |path| import::land_at(destination.path(), &catalog, path)).unwrap();
        assert_eq!((outcome.songs, outcome.duplicates), (1, 1));
        let id = ids[0].as_ref().unwrap();
        assert_eq!(ids[0], ids[1]);
        let restored = catalog.editor_cuts(id).unwrap().unwrap();
        assert_eq!(serde_json::to_value(restored).unwrap(), serde_json::to_value(&record).unwrap());
        let row = catalog.track(id).unwrap().unwrap();
        assert_eq!(lyrics::read_track(destination.path(), &row, MAX_FILE_BYTES).unwrap().as_deref(), Some(words));
        let dir = library::track_dir(destination.path(), id);
        let files = fs::read_dir(dir).unwrap().filter_map(Result::ok).filter(|entry| {
            entry.path().extension().and_then(|value| value.to_str())
                .is_some_and(|extension| library::AUDIO_EXTENSIONS.contains(&extension))
        }).count();
        assert_eq!(files, 1);

        let (again, _) = import_audio(&catalog, &list, |path| import::land_at(destination.path(), &catalog, path)).unwrap();
        assert_eq!(again, ids);

        let preimport = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(preimport.path()).unwrap();
        let held = import::land_at(preimport.path(), &catalog, &input).unwrap();
        let destination_words = "[00:01.000]Destination lyrics\n";
        assert!(lyrics::restore(&catalog, &held.id, Some(destination_words)).unwrap());
        let (ids, _) = import_audio(&catalog, &list, |path| import::land_at(preimport.path(), &catalog, path)).unwrap();
        assert_eq!(ids[0].as_deref(), Some(held.id.as_str()));
        assert_eq!(catalog.editor_cuts(&held.id).unwrap().as_ref(), Some(&record));
        let row = catalog.track(&held.id).unwrap().unwrap();
        assert_eq!(lyrics::read_track(preimport.path(), &row, MAX_FILE_BYTES).unwrap().as_deref(), Some(destination_words));
    }

    #[test]
    fn cut_import_rejects_an_existing_original_with_different_history() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let original = Catalog::open(source.path()).unwrap();
        let input = source.path().join("input.wav");
        cut_wav(&input);
        let landed = import::land_at(source.path(), &original, &input).unwrap();
        let row = original.track(&landed.id).unwrap().unwrap();
        let record: EditorCutRecord = serde_json::from_value(serde_json::json!({
            "version": 1, "sourceHash": row.content_hash,
            "cuts": [{
                "startMs": 1000, "endMs": 2000,
                "ranges": [{"startMs": 1000, "endMs": 2000}],
                "lyricRanges": [], "withLyrics": false, "removedLyrics": []
            }],
            "savedLyricIds": [], "lyricsSnapshot": null
        })).unwrap();
        original.set_editor_cuts(&landed.id, Some(&record)).unwrap();
        let exported = export_list(&original, "Cuts".into(), &[landed.id]).unwrap();
        let mut bytes = Vec::new();
        write_export(&mut bytes, &exported).unwrap();
        let list = read_list(bytes.as_slice()).unwrap();
        let catalog = Catalog::open(destination.path()).unwrap();
        let existing = import::land_at(destination.path(), &catalog, &input).unwrap();
        let mut different = record.clone();
        different.cuts[0].start_ms = 200;
        different.cuts[0].end_ms = 500;
        different.cuts[0].ranges[0].start_ms = 200;
        different.cuts[0].ranges[0].end_ms = 500;
        catalog.set_editor_cuts(&existing.id, Some(&different)).unwrap();
        let error = import_audio(&catalog, &list, |_| panic!("a conflict must be detected before landing")).err().unwrap();
        assert!(error.contains("different cuts"));
        assert_eq!(catalog.editor_cuts(&existing.id).unwrap().as_ref(), Some(&different));
        let path = destination.path().join(catalog.track(&existing.id).unwrap().unwrap().rel_path);
        assert_eq!(fs::read(&path).unwrap(), fs::read(&input).unwrap());
        fs::write(&path, b"changed audio").unwrap();
        let error = import_audio(&catalog, &list, |_| panic!("changed audio must not be landed")).err().unwrap();
        assert!(error.contains("changed"));
        assert_eq!(catalog.editor_cuts(&existing.id).unwrap().as_ref(), Some(&different));
    }

    #[test]
    fn edited_audio_round_trips_without_overwriting_a_matching_recording() {
        let source = tempfile::tempdir().unwrap();
        let destination = tempfile::tempdir().unwrap();
        let original = Catalog::open(source.path()).unwrap();
        let id = crate::identity::new_id();
        let dir = library::track_dir(source.path(), &id);
        fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("audio.wav");
        tagged_wav(&audio, 1234);
        let row = library::describe(source.path(), &id, &audio, "Song.wav", None).unwrap();
        original.upsert_track(&row).unwrap();
        original.set_tidal_id(&id, "123").unwrap();
        fs::write(library::lyrics_path(source.path(), &id), "[00:01]Edited").unwrap();
        assert_eq!(export_list(&original, "Plain".into(), &[id.clone()]).unwrap().version, VERSION);
        let backup = source.path().join(library::CONFIG_DIR).join("audio-backups").join(&id);
        fs::create_dir_all(&backup).unwrap();
        fs::write(backup.join("original.wav"), b"original").unwrap();

        let exported = export_list(&original, "Edited".into(), &[id.clone(), id.clone()]).unwrap();
        assert_eq!(exported.version, AUDIO_VERSION);
        assert_eq!(exported.audio, [Some(0), Some(0)]);
        assert_eq!(exported.audio_assets.len(), 1);
        let mut bytes = Vec::new();
        write_export(&mut bytes, &exported).unwrap();
        assert!(bytes.starts_with(AUDIO_MAGIC));
        let mut list = read_list(bytes.as_slice()).unwrap();
        assert_eq!(list.tracks[0].tidal_id.as_deref(), Some("123"));
        list.tracks[0].tidal_id = None;
        assert_eq!(fs::read(list.audio_paths[0].open().unwrap()).unwrap(), fs::read(&audio).unwrap());
        assert_eq!(list.lyrics_at(0), Some("[00:01]Edited"));

        let catalog = Catalog::open(destination.path()).unwrap();
        let other = destination.path().join("other.wav");
        tagged_wav(&other, 5678);
        let held = import::land_at(destination.path(), &catalog, &other).unwrap();
        let existing = import_source::catalog_index(&catalog).unwrap();
        let held_path = destination.path().join(catalog.track(&held.id).unwrap().unwrap().rel_path);
        let held_bytes = fs::read(&held_path).unwrap();
        let (ids, imported) = import_audio(&catalog, &list, |path| import::land_at(destination.path(), &catalog, path)).unwrap();
        let restored = ids[0].as_ref().unwrap();
        assert_eq!(catalog.track(restored).unwrap().unwrap().tidal_id.as_deref(), Some("123"));
        assert_ne!(restored, &held.id);
        assert_eq!(ids[0], ids[1]);
        assert_eq!((imported.songs, imported.duplicates), (1, 1));
        assert_eq!(fs::read(&held_path).unwrap(), held_bytes);
        let restored_path = destination.path().join(catalog.track(restored).unwrap().unwrap().rel_path);
        assert_eq!(fs::read(restored_path).unwrap(), fs::read(&audio).unwrap());
        let (entries, pending, matched) = imported_entries(&list.tracks, &list.lyrics, &existing, &ids);
        assert_eq!(entries, vec![restored.clone(), restored.clone()]);
        assert!(pending.is_empty());
        assert_eq!(matched, 0);
        let playlist = catalog.create_imported_playlist("Imported", &entries, &pending).unwrap();
        let mut report = Reporter::quiet();
        let outcome = import_songs(
            &catalog, &list.tracks, &list.lyrics, existing, &ids, imported, &mut report,
            |_, _| panic!("packaged audio must not be downloaded"),
            |_| panic!("packaged audio must not be replaced"),
        ).unwrap();
        assert_eq!(outcome.lyrics, 1);
        drop(catalog);

        let catalog = Catalog::open(destination.path()).unwrap();
        let again = playlist_export_list(&catalog, &playlist).unwrap();
        assert_eq!(again.version, AUDIO_VERSION);
        assert_eq!(again.audio, [Some(0), Some(0)]);
        let mut reexported = Vec::new();
        write_export(&mut reexported, &again).unwrap();
        let reread = read_list(reexported.as_slice()).unwrap();
        assert_eq!(fs::read(reread.audio_paths[0].open().unwrap()).unwrap(), fs::read(&audio).unwrap());

        let original_audio = fs::read(&audio).unwrap();
        let position = bytes.windows(original_audio.len())
            .position(|window| window == original_audio.as_slice()).unwrap();
        bytes[position] ^= 1;
        assert!(read_list(bytes.as_slice()).is_err());
    }

    #[test]
    fn legacy_formats_ignore_audio_fields() {
        for version in [2, 3] {
            let mut value = serde_json::to_value(list()).unwrap();
            value["version"] = version.into();
            value["audio"] = serde_json::json!([0]);
            value["audioAssets"] = serde_json::json!([{"name": "0.wav", "hash": "0".repeat(64)}]);
            let decoded = read_list(serde_json::to_vec(&value).unwrap().as_slice()).unwrap();
            assert!(decoded.audio.is_empty());
            assert!(decoded.audio_assets.is_empty());
        }
    }

    #[test]
    fn twenty_song_export_keeps_failed_entries_and_video_ids_after_restart() {
        let original = Catalog::in_memory().unwrap();
        let ids: Vec<_> = (0..20).map(|index| format!("track-{index}")).collect();
        for (index, id) in ids.iter().enumerate() {
            original.upsert_track(&TrackRow {
                id: id.clone(), rel_path: format!("{id}.mp3"), title: format!("Song {index}"),
                artist: Some("Artist".into()), ..TrackRow::default()
            }).unwrap();
            original.set_youtube_id(id, &format!("{index:011}")).unwrap();
        }
        let mut exported = export_list(&original, "Twenty".into(), &ids).unwrap();
        exported.lyrics = (0..20).map(|index| Some(format!("[00:01]Song {index}"))).collect();
        let raw = serde_json::to_string(&exported).unwrap();
        assert!(raw.contains("\"youtubeId\":\"00000000000\""));
        assert!(!raw.contains("youtube.com"));
        let list = read_list(encode_list(&exported).unwrap().as_slice()).unwrap();
        assert_eq!(list.tracks.len(), 20);

        let root = std::env::temp_dir().join(format!("wave-transfer-twenty-{}", crate::identity::new_id()));
        let catalog = Catalog::open(&root).unwrap();
        let failed = [2, 6, 14, 19];
        let mut landed = Vec::new();
        for (index, meta) in list.tracks.iter().enumerate() {
            if failed.contains(&index) {
                landed.push(None);
            } else {
                let id = format!("landed-{index}");
                catalog.upsert_track(&TrackRow {
                    id: id.clone(), rel_path: format!("{id}.mp3"), title: meta.title.clone(),
                    artist: Some("Artist".into()), ..TrackRow::default()
                }).unwrap();
                catalog.set_youtube_id(&id, meta.youtube_id.as_deref().unwrap()).unwrap();
                landed.push(Some(id));
            }
        }
        let (entries, pending) = playlist_entries(&list, landed);
        assert_eq!(entries.len(), 20);
        assert_eq!(pending.len(), 4);
        let playlist = catalog.create_imported_playlist(&list.name, &entries, &pending).unwrap();
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        let restored = catalog.playlists().unwrap().remove(0);
        assert_eq!(restored.entries, entries);
        assert_eq!(restored.track_ids.len(), 16);
        assert_eq!(restored.pending.len(), 4);
        let again = playlist_export_list(&catalog, &playlist).unwrap();
        for (index, meta) in again.tracks.iter().enumerate() {
            assert_eq!(meta.title, format!("Song {index}"));
            assert_eq!(meta.youtube_id.as_deref(), Some(format!("{index:011}").as_str()));
            if failed.contains(&index) {
                assert_eq!(again.lyrics_at(index), list.lyrics_at(index));
            }
        }
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_song_costs_a_few_hundred_bytes_and_no_more() {
        let bytes = serde_json::to_vec(&list()).unwrap();
        assert!(bytes.len() < 1024, "a song took {} bytes", bytes.len());
    }

    #[test]
    fn compresses_the_entire_playlist_and_preserves_timed_lyrics() {
        let mut original = list();
        original.tracks = (0..20).map(|index| TrackMeta {
            title: format!("Song number {index}"),
            artists: vec!["The test artist".into()],
            album: "The test album".into(),
            ..TrackMeta::default()
        }).collect();
        let text = "[ar:An artist]\r\n[offset:250]\r\n[00:01.25][00:08.50]Héllo, 世界!\r\n".repeat(20);
        original.lyrics = (0..20).map(|index| (index != 5).then(|| text.clone())).collect();
        let raw = serde_json::to_vec(&original).unwrap();
        let encoded = encode_list(&original).unwrap();
        assert!(encoded.starts_with(MAGIC));
        assert!(encoded.len() < raw.len() / 3, "{} versus {}", encoded.len(), raw.len());
        assert!(!encoded.windows(b"Song number".len()).any(|window| window == b"Song number"));
        assert!(!encoded.windows(b"offset:250".len()).any(|window| window == b"offset:250"));
        let decoded = read_list(encoded.as_slice()).unwrap();
        assert_eq!(decoded.tracks[19].title, "Song number 19");
        assert_eq!(decoded.lyrics_at(0), Some(text.as_str()));
        assert_eq!(decoded.lyrics_at(5), None);
        assert_eq!(decoded.lyrics_at(19), Some(text.as_str()));
    }

    #[test]
    fn rejects_corrupt_or_oversized_compressed_data_and_mismatched_lyrics() {
        let mut encoded = encode_list(&list()).unwrap();
        encoded.truncate(encoded.len() / 2);
        assert!(read_list(encoded.as_slice()).is_err());
        let mut compressed = Vec::new();
        brotli::CompressorReader::new(&vec![b'a'; 16_384][..], 4096, 1, 22)
            .read_to_end(&mut compressed).unwrap();
        assert!(decompress(&compressed, 1024).is_err());
        let mut invalid = list();
        invalid.lyrics = vec![None, Some("[00:01]Extra".into())];
        assert!(read_list(encode_list(&invalid).unwrap().as_slice()).is_err());
    }

    #[test]
    fn reads_the_second_json_format_without_lyrics() {
        let mut legacy = list();
        legacy.version = 2;
        let read = read_list(serde_json::to_vec(&legacy).unwrap().as_slice()).unwrap();
        assert_eq!(read.version, VERSION);
        assert_eq!(read.tracks[0].title, "Song");
        assert_eq!(read.lyrics_at(0), None);
    }

    #[test]
    fn rejects_unknown_versions_and_invalid_songs() {
        let mut list = list();
        list.version = 6;
        assert!(list.validate().is_err());
        list.version = VERSION;
        list.tracks[0].title.clear();
        assert!(list.validate().is_err());
        list.tracks.clear();
        assert!(list.validate().is_err());
    }

    #[test]
    fn reads_the_first_format_for_its_song_list_alone() {
        let path = write(
            "legacy",
            r#"{
                "format": "wave-playlist",
                "version": 1,
                "name": "Old",
                "tracks": [
                    {
                        "meta": {"title": "Song", "artists": ["Artist"]},
                        "cover": [137, 80, 78, 71],
                        "syncedLyrics": "[00:01]Words"
                    }
                ]
            }"#,
        );

        let list = read(&path, &std::env::temp_dir()).unwrap();
        assert_eq!(list.version, VERSION);
        assert_eq!(list.tracks.len(), 1);
        assert_eq!(list.tracks[0].title, "Song");
        assert_eq!(list.lyrics_at(0), Some("[00:01]Words"));
    }

    #[test]
    fn refuses_a_file_that_is_not_a_wave_playlist() {
        let path = write("foreign", r#"{"format": "something-else", "version": 2}"#);
        assert!(read(&path, &std::env::temp_dir()).is_err());
    }

    #[test]
    fn exports_all_playlist_entries_in_order_with_pending_metadata() {
        let catalog = Catalog::in_memory().unwrap();
        catalog.upsert_track(&TrackRow {
            id: "held".into(), rel_path: "held.mp3".into(), title: "Held".into(),
            artist: Some("Artist".into()), album: Some("Album".into()),
            duration_ms: 180_000, ..TrackRow::default()
        }).unwrap();
        catalog.upsert_track(&TrackRow {
            id: "missing".into(), rel_path: "missing.mp3".into(), title: "Missing audio".into(),
            missing: true, ..TrackRow::default()
        }).unwrap();
        let meta = TrackMeta {
            title: "Waiting".into(), artists: vec!["One".into(), "Two".into()],
            album: "Release".into(), album_artist: "One".into(), release_date: "2022-03-05".into(),
            track_number: Some(4), disc_number: Some(2), genres: vec!["Rock".into(), "Metal".into()],
            isrc: "USABC1234567".into(), cover_url: Some("https://example.org/cover.jpg".into()),
            duration_ms: Some(215_000), ..TrackMeta::default()
        };
        let pending = PendingTrack::from_meta(&meta, "deezer", "source");
        let ids = vec![pending.id.clone(), "held".into(), "missing".into(), pending.id.clone()];
        let id = catalog.create_generated_playlist("Mixed", &ids, &[pending]).unwrap();

        let exported = playlist_export_list(&catalog, &id).unwrap();
        let parsed = read_list(encode_list(&exported).unwrap().as_slice()).unwrap();
        assert_eq!(parsed.name, "Mixed");
        assert_eq!(parsed.tracks.iter().map(|track| track.title.as_str()).collect::<Vec<_>>(),
            ["Waiting", "Held", "Missing audio", "Waiting"]);
        assert_eq!(serde_json::to_value(&parsed.tracks[0]).unwrap(), serde_json::to_value(&meta).unwrap());
        assert_eq!(serde_json::to_value(&parsed.tracks[3]).unwrap(), serde_json::to_value(&meta).unwrap());
    }

    #[test]
    fn exports_pending_only_and_rejects_unresolvable_entries() {
        let catalog = Catalog::in_memory().unwrap();
        let pending = PendingTrack::from_meta(&list().tracks[0], "wavelist", "");
        let id = catalog.create_generated_playlist("Waiting", &[pending.id.clone()], &[pending.clone()]).unwrap();
        let exported = playlist_export_list(&catalog, &id).unwrap();
        assert_eq!(exported.tracks.len(), 1);
        assert_eq!(exported.tracks[0].title, "Song");
        assert_eq!(export_list(&catalog, "Selection".into(), &[pending.id]).unwrap().tracks.len(), 1);
        assert!(export_list(&catalog, "Selection".into(), &["unknown".into()]).is_err());
        catalog.set_playlist_entries(&id, &["unknown".into()]).unwrap();
        assert!(playlist_export_list(&catalog, &id).is_err());
        assert!(playlist_export_list(&catalog, "unknown").is_err());
    }

    #[test]
    fn exports_sidecars_and_pending_lyrics_then_restores_them_after_restart() {
        let root = std::env::temp_dir().join(format!("wave-transfer-{}", crate::identity::new_id()));
        let catalog = Catalog::open(&root).unwrap();
        let held_dir = library::track_dir(&root, "held");
        fs::create_dir_all(&held_dir).unwrap();
        let held_words = "[00:01.000]Déjà vu\r\n[00:02.500]Again\r\n";
        fs::write(held_dir.join("lyrics.lrc"), held_words).unwrap();
        catalog.upsert_track(&TrackRow {
            id: "held".into(), rel_path: "songs/held/audio.mp3".into(), title: "Held".into(),
            artist: Some("Artist".into()), ..TrackRow::default()
        }).unwrap();
        let words = vec![Some("[00:03.250]Waiting\n".to_string())];
        let missing = TrackMeta { title: "Waiting".into(), artists: vec!["Artist".into()], ..TrackMeta::default() };
        let (entries, pending, _) = imported_entries(&[missing], &words, &import_source::TrackIndex::default(), &[]);
        let ids = vec!["held".into(), entries[0].clone(), "held".into()];
        let playlist_id = catalog.create_imported_playlist("Mixed", &ids, &pending).unwrap();
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        let exported = playlist_export_list(&catalog, &playlist_id).unwrap();
        let decoded = read_list(encode_list(&exported).unwrap().as_slice()).unwrap();
        assert_eq!(decoded.lyrics_at(0), Some(held_words));
        assert_eq!(decoded.lyrics_at(1), words[0].as_deref());
        assert_eq!(decoded.lyrics_at(2), Some(held_words));

        let downloaded_dir = library::track_dir(&root, "downloaded");
        fs::create_dir_all(&downloaded_dir).unwrap();
        catalog.upsert_track(&TrackRow {
            id: "downloaded".into(), rel_path: "songs/downloaded/audio.mp3".into(),
            title: "Waiting".into(), artist: Some("Artist".into()), ..TrackRow::default()
        }).unwrap();
        resolve_imported(&catalog).unwrap();
        assert_eq!(fs::read_to_string(downloaded_dir.join("lyrics.lrc")).unwrap(), words[0].as_deref().unwrap());
        assert_eq!(catalog.track("downloaded").unwrap().unwrap().lyrics_path.as_deref(), Some("songs/downloaded/lyrics.lrc"));
        assert_eq!(catalog.playlist_entries(&playlist_id).unwrap(), ["held", "downloaded", "held"]);
        assert!(catalog.pending_tracks(&playlist_id).unwrap().is_empty());
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn songs_only_import_restores_before_completion_without_overwriting() {
        let root = std::env::temp_dir().join(format!("wave-transfer-{}", crate::identity::new_id()));
        let catalog = Catalog::open(&root).unwrap();
        for id in ["held", "downloaded"] {
            fs::create_dir_all(library::track_dir(&root, id)).unwrap();
        }
        let original = "[00:01]Destination lyrics";
        fs::write(library::lyrics_path(&root, "held"), original).unwrap();
        catalog.upsert_track(&TrackRow {
            id: "held".into(), rel_path: "songs/held/audio.mp3".into(),
            title: "Held".into(), artist: Some("Artist".into()), ..TrackRow::default()
        }).unwrap();
        let tracks = ["Held", "New"].map(|title| TrackMeta {
            title: title.into(), artists: vec!["Artist".into()], ..TrackMeta::default()
        });
        let words = [Some("[00:02]Exported held".into()), Some("[00:03]Exported new".into())];
        let mut report = Reporter::quiet();
        let outcome = import_songs(&catalog, &tracks, &words, import_source::catalog_index(&catalog).unwrap(), &[], ImportOutcome::default(), &mut report, |_, meta| {
            catalog.upsert_track(&TrackRow {
                id: "downloaded".into(), rel_path: "songs/downloaded/audio.mp3".into(),
                title: meta.title.clone(), artist: Some("Artist".into()), ..TrackRow::default()
            }).unwrap();
            Ok(import::Landed { id: "downloaded".into(), duplicate: false, similar: false, cover: false, lyrics: false })
        }, |id| {
            assert_eq!(fs::read_to_string(library::lyrics_path(&root, id)).unwrap(), "[00:03]Exported new");
            import::Complete::default()
        }).unwrap();
        assert_eq!(outcome.lyrics, 1);
        assert!(outcome.errors.is_empty());
        assert_eq!(fs::read_to_string(library::lyrics_path(&root, "held")).unwrap(), original);
        drop(catalog);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn imported_playlist_keeps_missing_tracks_and_resolves_them_in_order() {
        use crate::catalog::TrackRow;

        let catalog = Catalog::in_memory().unwrap();
        let track = |id: &str, title: &str| TrackRow {
            id: id.into(),
            rel_path: format!("songs/{id}/audio.mp3"),
            title: title.into(),
            artist: Some("Artist".into()),
            album: Some("Album".into()),
            ..TrackRow::default()
        };
        catalog.upsert_track(&track("one", "Song")).unwrap();
        let mut tracks = list().tracks;
        tracks.push(TrackMeta {
            title: "Missing".into(),
            artists: vec!["Artist".into()],
            album: "Album".into(),
            ..TrackMeta::default()
        });
        tracks.push(tracks[0].clone());
        let (entries, pending, matched) =
            imported_entries(&tracks, &[], &import_source::catalog_index(&catalog).unwrap(), &[]);
        assert_eq!(matched, 2);
        assert_eq!(entries, vec!["one", &pending[0].id, "one"]);

        let id = catalog.create_imported_playlist("Imported", &entries, &pending).unwrap();
        assert_eq!(catalog.playlists().unwrap()[0].kind, "custom");
        resolve_imported(&catalog).unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), entries);

        catalog.upsert_track(&track("two", "Missing")).unwrap();
        resolve_imported(&catalog).unwrap();
        let playlist = catalog.playlists().unwrap().remove(0);
        assert_eq!(playlist.entries, vec!["one", "two", "one"]);
        assert!(playlist.pending.is_empty());
    }

    #[test]
    fn removing_a_missing_entry_does_not_restore_it_later() {
        let catalog = Catalog::in_memory().unwrap();
        let (entries, pending, _) = imported_entries(&list().tracks, &[], &import_source::TrackIndex::default(), &[]);
        let id = catalog.create_imported_playlist("Imported", &entries, &pending).unwrap();
        catalog.remove_from_playlist(&id, &entries).unwrap();
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());
        assert!(catalog.playlist_entries(&id).unwrap().is_empty());
    }

    #[test]
    fn songs_only_import_reuses_and_downloads_without_creating_a_playlist() {
        let catalog = Catalog::in_memory().unwrap();
        catalog.upsert_track(&TrackRow {
            id: "held".into(), rel_path: "held.mp3".into(), title: "Song".into(),
            artist: Some("Artist".into()), album: Some("Album".into()), ..TrackRow::default()
        }).unwrap();
        let mut tracks = list().tracks;
        tracks.push(TrackMeta {
            title: "New".into(), artists: vec!["Artist".into()], ..TrackMeta::default()
        });
        tracks.push(tracks[1].clone());
        tracks.push(TrackMeta {
            title: "Failed".into(), artists: vec!["Artist".into()], ..TrackMeta::default()
        });
        let mut fetched = Vec::new();
        let mut report = Reporter::quiet();
        let outcome = import_songs(&catalog, &tracks, &[], import_source::catalog_index(&catalog).unwrap(), &[], ImportOutcome::default(), &mut report, |_, meta| {
            fetched.push(meta.title.clone());
            if meta.title == "Failed" {
                return Err("offline".into());
            }
            catalog.upsert_track(&TrackRow {
                id: "new".into(), rel_path: "new.mp3".into(), title: meta.title.clone(),
                artist: Some("Artist".into()), ..TrackRow::default()
            }).unwrap();
            Ok(import::Landed { id: "new".into(), duplicate: false, similar: false, cover: false, lyrics: false })
        }, |_| import::Complete::default()).unwrap();
        assert_eq!(fetched, ["New", "Failed"]);
        assert_eq!((outcome.songs, outcome.duplicates, outcome.errors.len()), (1, 2, 1));
        assert!(outcome.playlist.is_none());
        assert!(catalog.playlists().unwrap().is_empty());
    }

}
