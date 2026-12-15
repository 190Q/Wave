use std::path::Path;
use std::sync::atomic::{AtomicU8, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::catalog::{Catalog, TrackRow};
use crate::library;
use crate::loudness::AudioMatch;
use crate::source::TrackMeta;

const VERSION_KEY: &str = "library-update-version";
const LATEST_VERSION: u32 = 2;
const MATCH_REVISION: u32 = 2;
const PROGRESS_EVENT: &str = "library-update-progress";
const IDLE: u8 = 0;
const RUNNING: u8 = 1;
const CANCELLING: u8 = 2;
static UPDATE_STATE: AtomicU8 = AtomicU8::new(IDLE);

struct Running;

impl Drop for Running {
    fn drop(&mut self) {
        UPDATE_STATE.store(IDLE, Ordering::Release);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    version: u32,
    latest_version: u32,
    linked: usize,
    eligible: usize,
    pending: usize,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    done: usize,
    total: usize,
    found: usize,
    title: String,
    started_at: u64,
}

#[derive(Serialize)]
struct UpdateError {
    title: String,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOutcome {
    found: usize,
    unresolved: usize,
    failed: usize,
    errors: Vec<UpdateError>,
    cancelled: bool,
    status: UpdateStatus,
}

fn eligible(row: &TrackRow) -> bool {
    !row.missing && row.youtube_id.is_none()
        && row.download_source.as_deref() != Some("tidal")
        && (row.tidal_id.is_none() || row.download_source.as_deref() == Some("youtube"))
        && row.duration_ms > 0
        && !row.title.trim().is_empty()
        && row.artist.as_deref().is_some_and(|artist| !artist.trim().is_empty())
}

fn version(catalog: &Catalog) -> u32 {
    catalog.meta(VERSION_KEY).and_then(|value| value.parse().ok()).unwrap_or(1)
}

fn check_stamp(row: &TrackRow) -> String {
    serde_json::to_string(&(LATEST_VERSION, MATCH_REVISION, &row.rel_path, row.bytes, row.modified_ms,
        &row.content_hash, &row.title, &row.artist, &row.album, row.duration_ms))
        .expect("song details can be serialised")
}

fn pending_rows(catalog: &Catalog) -> Result<(UpdateStatus, Vec<TrackRow>, Vec<TrackRow>), String> {
    let tracks = catalog.tracks()?;
    let linked = tracks.iter().filter(|row| row.youtube_id.is_some()).count();
    let rows: Vec<_> = tracks.into_iter().filter(eligible).collect();
    let checks = catalog.library_source_checks()?;
    let pending: Vec<_> = rows.iter()
        .filter(|row| checks.get(&row.id).is_none_or(|value| *value != check_stamp(row)))
        .cloned().collect();
    let status = UpdateStatus {
        version: version(catalog),
        latest_version: LATEST_VERSION,
        linked,
        eligible: rows.len(),
        pending: pending.len(),
    };
    Ok((status, rows, pending))
}

fn status(catalog: &Catalog) -> Result<UpdateStatus, String> {
    pending_rows(catalog).map(|(status, _, _)| status)
}

pub(crate) fn initialise(catalog: &Catalog) -> Result<(), String> {
    let songs = catalog.root().join(library::SONGS_DIR);
    if catalog.meta(VERSION_KEY).is_none()
        && catalog.rows_by_id()?.is_empty()
        && std::fs::read_dir(songs).is_ok_and(|mut entries| entries.next().is_none())
    {
        catalog.set_meta(VERSION_KEY, &LATEST_VERSION.to_string())?;
    }
    Ok(())
}

#[tauri::command(async)]
pub fn library_update_status(catalog: State<'_, Catalog>) -> Result<UpdateStatus, String> {
    let _work = crate::profiles::Work::try_start()?;
    status(&catalog)
}

#[tauri::command]
pub async fn update_library(app: AppHandle, retry_checked: bool) -> Result<UpdateOutcome, String> {
    let work = crate::profiles::Work::try_start()?;
    if UPDATE_STATE.compare_exchange(IDLE, RUNNING, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return Err("A library update is already running.".to_string());
    }
    let running = Running;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let _running = running;
        run(&app, retry_checked)
    }).await.map_err(|error| format!("The library update stopped unexpectedly: {error}"))?
}

#[tauri::command]
pub fn cancel_library_update() -> bool {
    UPDATE_STATE.compare_exchange(RUNNING, CANCELLING, Ordering::AcqRel, Ordering::Acquire).is_ok()
}

fn cancelled() -> bool {
    UPDATE_STATE.load(Ordering::Acquire) == CANCELLING
}

pub(crate) fn checkpoint() -> Result<(), String> {
    if cancelled() { Err("The library update was cancelled.".to_string()) } else { Ok(()) }
}

fn workers() -> usize {
    #[cfg(target_os = "android")]
    { 4 }
    #[cfg(not(target_os = "android"))]
    {
        std::thread::available_parallelism().map_or(4, |count| count.get().saturating_mul(2).clamp(4, 24))
    }
}

fn check_in_parallel<T: Send>(
    total: usize,
    concurrency: usize,
    stopped: impl Fn() -> bool + Sync,
    check: impl Fn(usize) -> T + Sync,
    mut keep: impl FnMut(T),
) {
    crate::download::in_parallel_with(total, concurrency, |position| {
        if stopped() { None } else { Some(check(position)) }
    }, |result| {
        if let Some(result) = result {
            keep(result);
        }
    });
}

fn matching_id(
    candidates: &[String],
    mut compare: impl FnMut(&str) -> Result<AudioMatch, String>,
) -> Result<Option<String>, String> {
    let mut matches = Vec::new();
    let mut failed = Vec::new();
    for id in candidates {
        match compare(id) {
            Ok(quality) => {
                matches.push((id.clone(), quality));
                if quality == AudioMatch::Exact
                    && matches.iter().filter(|(_, quality)| *quality == AudioMatch::Exact).count() > 1
                {
                    return Ok(None);
                }
            }
            Err(_) => failed.push(id),
        }
    }
    let mut failure = None;
    for id in failed {
        match compare(id) {
            Ok(quality) => matches.push((id.clone(), quality)),
            Err(error) if failure.is_none() => failure = Some(error),
            Err(_) => {}
        }
    }
    if matches.iter().filter(|(_, quality)| *quality == AudioMatch::Exact).count() > 1 {
        return Ok(None);
    }
    if let Some(error) = failure {
        return Err(format!("Could not check every possible source, so no link was saved. {error}"));
    }
    let best = matches.iter().map(|(_, quality)| *quality).max().unwrap_or(AudioMatch::Different);
    if best == AudioMatch::Different {
        return Ok(None);
    }
    let mut matching = matches.into_iter().filter(|(_, quality)| *quality == best);
    let first = matching.next().map(|(id, _)| id);
    Ok(if matching.next().is_none() { first } else { None })
}

fn run(app: &AppHandle, retry_checked: bool) -> Result<UpdateOutcome, String> {
    #[cfg(target_os = "android")]
    let _work = crate::library_work::Guard::start(app, "Updating the library");
    let catalog = app.state::<Catalog>();
    let (initial, eligible, pending) = pending_rows(&catalog)?;
    let retry = retry_checked && initial.pending == 0 && initial.version >= LATEST_VERSION;
    let rows = if retry { eligible } else { pending };
    let mut progress = Progress {
        done: 0, total: rows.len(), found: 0, title: String::new(), started_at: crate::source::now_ms(),
    };
    let mut errors = Vec::new();
    let mut unresolved = 0;
    let mut failed = 0;
    let _ = app.emit(PROGRESS_EVENT, &progress);

    if !rows.is_empty() && !cancelled() {
        #[cfg(not(target_os = "android"))]
        let tools = {
            let bundled = crate::tools::bundled_dir(app);
            crate::download::resolve_tools(&crate::source::read_env(app), bundled.as_deref())?
        };
        #[cfg(target_os = "android")]
        let tools = crate::youtube_phone::extractor()?;
        let cache = crate::profiles::cache_dir(app)
            .map_err(|error| format!("Could not find the temporary audio folder: {error}"))?;
        std::fs::create_dir_all(&cache)
            .map_err(|error| format!("Could not prepare the temporary audio folder: {error}"))?;
        let temporary = tempfile::Builder::new().prefix("wave-source-recovery-").tempdir_in(cache)
            .map_err(|error| format!("Could not prepare temporary audio: {error}"))?;

        if retry && !cancelled() {
            catalog.clear_library_source_checks()?;
        }
        check_in_parallel(rows.len(), workers(), cancelled, |position| {
            let row = &rows[position];
            #[cfg(not(target_os = "android"))]
            let details = std::cell::RefCell::new(std::collections::HashMap::new());
            let result = recover(&catalog, row, temporary.path(), checkpoint, |meta| {
                #[cfg(not(target_os = "android"))]
                { crate::download::recovery_candidates(&tools, meta, &mut details.borrow_mut()) }
                #[cfg(target_os = "android")]
                { crate::youtube_phone::recovery_candidates(&tools, meta) }
            }, |id, meta, dir| {
                #[cfg(not(target_os = "android"))]
                {
                    let _ = meta;
                    crate::download::recovery_download(&tools, id, &dir.join("audio.mp3"),
                        details.borrow().get(id))
                }
                #[cfg(target_os = "android")]
                { crate::youtube_phone::recovery_download(&tools, id, meta, dir) }
            });
            (position, result)
        }, |(position, result)| {
            let row = &rows[position];
            match result {
                Ok(Some(updated)) => {
                    progress.found += 1;
                    let _ = app.emit(crate::import::LANDED_EVENT, vec![library::to_track(&updated, &catalog.root())]);
                }
                Ok(None) => unresolved += 1,
                Err(_) if cancelled() => return,
                Err(error) => {
                    failed += 1;
                    if errors.len() < 20 {
                        errors.push(UpdateError { title: row.title.clone(), message: error });
                    }
                }
            }
            progress.done += 1;
            progress.title = row.title.clone();
            let _ = app.emit(PROGRESS_EVENT, &progress);
        });
    }

    let cancelled = cancelled();
    if !cancelled && failed == 0 && version(&catalog) < LATEST_VERSION {
        catalog.set_meta(VERSION_KEY, &LATEST_VERSION.to_string())?;
    }
    Ok(UpdateOutcome { found: progress.found, unresolved, failed, errors, cancelled, status: status(&catalog)? })
}

fn recover(
    catalog: &Catalog,
    row: &TrackRow,
    temporary: &Path,
    mut checkpoint: impl FnMut() -> Result<(), String>,
    mut search: impl FnMut(&TrackMeta) -> Result<Vec<String>, String>,
    mut download: impl FnMut(&str, &TrackMeta, &Path) -> Result<std::path::PathBuf, String>,
) -> Result<Option<TrackRow>, String> {
    checkpoint()?;
    let audio = library::audio_file(&catalog.root(), row)?;
    let stamp = crate::identity::stamp_of(&audio)?;
    if stamp.bytes != row.bytes || stamp.modified_ms != row.modified_ms {
        return Err("The saved audio changed since the last scan. Rescan the library, then try again.".to_string());
    }
    let saved = crate::loudness::audio_signature_with(&audio, &mut checkpoint)
        .map_err(|error| format!("Could not read the saved audio: {error}"))?;
    let meta = TrackMeta {
        title: row.title.clone(),
        artists: row.artist.as_deref().unwrap_or_default().split([',', ';'])
            .map(str::trim).filter(|artist| !artist.is_empty()).map(str::to_string).collect(),
        album: row.album.clone().unwrap_or_default(),
        duration_ms: Some(row.duration_ms),
        ..TrackMeta::default()
    };
    checkpoint()?;
    let candidates = match search(&meta) {
        Ok(candidates) => candidates,
        Err(_) => {
            checkpoint()?;
            search(&meta).map_err(|error| format!("Could not search YouTube: {error}"))?
        }
    };
    checkpoint()?;
    let id = matching_id(&candidates, |id| {
        checkpoint()?;
        let dir = tempfile::Builder::new().prefix("candidate-").tempdir_in(temporary)
            .map_err(|error| format!("Could not prepare temporary audio: {error}"))?;
        let path = download(id, &meta, dir.path())
            .map_err(|error| format!("Could not download a possible source: {error}"))?;
        crate::loudness::audio_signature_with(&path, &mut checkpoint)
            .map(|candidate| saved.compare(&candidate))
            .map_err(|error| format!("Could not read the downloaded audio: {error}"))
    })?;
    checkpoint()?;
    let _operation = catalog.library_operation();
    let current = catalog.track(&row.id)?.filter(eligible)
        .ok_or("The song changed while it was being checked. Rescan the library, then try again.")?;
    if current.rel_path != row.rel_path || current.bytes != row.bytes || current.modified_ms != row.modified_ms
        || current.title != row.title || current.artist != row.artist || current.album != row.album
        || current.content_hash != row.content_hash || current.duration_ms != row.duration_ms
        || crate::identity::stamp_of(&audio)? != stamp
    {
        return Err("The song changed while it was being checked. Rescan the library, then try again.".to_string());
    }
    checkpoint()?;
    let Some(id) = id else {
        catalog.set_meta(&format!("library-source-check:{}", row.id), &check_stamp(row))?;
        return Ok(None);
    };
    catalog.set_youtube_id(&row.id, &id)?;
    let current = catalog.track(&row.id)?;
    if current.as_ref().and_then(|row| row.youtube_id.as_deref()) != Some(id.as_str()) {
        return Err("the song's source changed while it was being checked".to_string());
    }
    Ok(current)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lofty::config::WriteOptions;
    use lofty::prelude::{Accessor, TagExt};
    use lofty::tag::{Tag, TagType};

    fn wav(path: &Path, offset: i16) {
        let mut bytes = Vec::new();
        let length = 16_000u32;
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(length + 36).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&8_000u32.to_le_bytes());
        bytes.extend_from_slice(&16_000u32.to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&length.to_le_bytes());
        for index in 0..8_000i16 {
            bytes.extend_from_slice(&(index.wrapping_mul(31).wrapping_add(offset)).to_le_bytes());
        }
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn checks_run_concurrently_and_cancel_before_starting_more() {
        use std::sync::Barrier;
        use std::sync::atomic::{AtomicBool, AtomicUsize};

        let barrier = Barrier::new(4);
        let stopped = AtomicBool::new(false);
        let started = AtomicUsize::new(0);
        let mut completed = Vec::new();
        check_in_parallel(40, 4, || stopped.load(Ordering::Acquire), |position| {
            started.fetch_add(1, Ordering::Relaxed);
            barrier.wait();
            if position == 0 {
                stopped.store(true, Ordering::Release);
            }
            barrier.wait();
            position
        }, |position| completed.push(position));
        completed.sort_unstable();
        assert_eq!(started.load(Ordering::Relaxed), 4);
        assert_eq!(completed, [0, 1, 2, 3]);
    }

    #[test]
    fn concurrent_recovery_saves_each_result() {
        fn assert_sync<T: Sync>() {}
        assert_sync::<crate::youtube_phone::PhoneYoutube>();

        let root = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(root.path()).unwrap();
        let rows: Vec<_> = (0..6).map(|index| {
            let id = crate::identity::new_id();
            let dir = library::track_dir(root.path(), &id);
            std::fs::create_dir_all(&dir).unwrap();
            let audio = dir.join("audio.wav");
            wav(&audio, index);
            let mut row = library::describe(root.path(), &id, &audio, "Artist - Song.wav", None).unwrap();
            row.title = format!("Song {index}");
            row.artist = Some("Artist".into());
            catalog.upsert_track(&row).unwrap();
            row
        }).collect();
        let mut results = Vec::new();
        check_in_parallel(rows.len(), 4, || false, |position| {
            let row = &rows[position];
            recover(&catalog, row, root.path(), || Ok(()), |_| Ok(vec!["abcdefghijk".into()]),
                |_, _, _| Ok(root.path().join(&row.rel_path)))
        }, |result| results.push(result.unwrap()));
        assert_eq!(results.len(), rows.len());
        assert!(results.iter().all(Option::is_some));
        assert_eq!(status(&catalog).unwrap().linked, rows.len());
        assert_eq!(status(&catalog).unwrap().pending, 0);
    }

    #[test]
    fn only_one_matching_candidate_can_be_saved() {
        let candidates = vec!["first".into(), "second".into()];
        assert_eq!(matching_id(&candidates, |id| Ok(if id == "first" { AudioMatch::Recording } else { AudioMatch::Different })).unwrap(), Some("first".into()));
        assert_eq!(matching_id(&candidates, |_| Ok(AudioMatch::Recording)).unwrap(), None);
        assert_eq!(matching_id(&candidates, |id| Ok(if id == "first" { AudioMatch::Recording } else { AudioMatch::Exact })).unwrap(), Some("second".into()));
        assert_eq!(matching_id(&candidates, |_| Ok(AudioMatch::Exact)).unwrap(), None);
        assert!(matching_id(&candidates, |id| if id == "first" { Ok(AudioMatch::Exact) } else { Err("unavailable".into()) }).is_err());
        let mut checked = Vec::new();
        let candidates = vec!["first".into(), "second".into(), "third".into()];
        assert_eq!(matching_id(&candidates, |id| {
            checked.push(id.to_string());
            Ok(AudioMatch::Exact)
        }).unwrap(), None);
        assert_eq!(checked, ["first", "second"]);
        let candidates = vec!["first".into(), "second".into()];
        let mut checked = Vec::new();
        let result = matching_id(&candidates, |id| {
            checked.push(id.to_string());
            if id == "first" && checked.len() == 1 { Err("unavailable".into()) }
            else if id == "first" { Ok(AudioMatch::Recording) } else { Ok(AudioMatch::Different) }
        }).unwrap();
        assert_eq!(checked, ["first", "second", "first"]);
        assert_eq!(result.as_deref(), Some("first"));
    }

    #[test]
    fn version_and_eligibility_are_independent_of_storage_layout() {
        let catalog = Catalog::in_memory().unwrap();
        let row = TrackRow { id: "one".into(), rel_path: "one".into(), title: "Song".into(),
            artist: Some("Artist".into()), duration_ms: 200_000, ..TrackRow::default() };
        catalog.upsert_track(&row).unwrap();
        assert_eq!(status(&catalog).unwrap().version, 1);
        assert_eq!(status(&catalog).unwrap().eligible, 1);
        assert_eq!(status(&catalog).unwrap().pending, 1);
        catalog.set_youtube_id("one", "abcdefghijk").unwrap();
        assert_eq!(status(&catalog).unwrap().eligible, 0);
        assert_eq!(status(&catalog).unwrap().pending, 0);
        assert_eq!(status(&catalog).unwrap().linked, 1);
        catalog.set_meta(VERSION_KEY, "2").unwrap();
        assert_eq!(status(&catalog).unwrap().version, 2);
    }

    #[cfg(desktop)]
    #[test]
    fn mp3_tags_do_not_change_the_audio_digest() {
        let Some(ffmpeg) = crate::tools::find_tool("ffmpeg") else { return };
        let root = tempfile::tempdir().unwrap();
        let input = root.path().join("audio.wav");
        let original = root.path().join("original.mp3");
        let tagged = root.path().join("tagged.mp3");
        wav(&input, 0);
        let status = std::process::Command::new(ffmpeg)
            .args(["-nostdin", "-loglevel", "error", "-i"])
            .arg(&input)
            .args(["-c:a", "libmp3lame", "-b:a", "192k"])
            .arg(&original)
            .status().unwrap();
        assert!(status.success());
        std::fs::copy(&original, &tagged).unwrap();
        let mut tag = Tag::new(TagType::Id3v2);
        tag.set_title("Different tags".into());
        tag.save_to_path(&tagged, WriteOptions::default()).unwrap();
        assert_eq!(crate::loudness::audio_digest(&original).unwrap(), crate::loudness::audio_digest(&tagged).unwrap());
    }

    #[test]
    fn recovery_compares_audio_without_changing_files_or_existing_sources() {
        let root = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(root.path()).unwrap();
        let id = crate::identity::new_id();
        let dir = library::track_dir(root.path(), &id);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("audio.wav");
        wav(&audio, 0);
        let mut row = library::describe(root.path(), &id, &audio, "Artist - Song.wav", None).unwrap();
        row.title = "Song".into();
        row.artist = Some("Artist; Another Artist".into());
        catalog.upsert_track(&row).unwrap();
        let original = std::fs::read(&audio).unwrap();
        let tagged = root.path().join("tagged.wav");
        std::fs::copy(&audio, &tagged).unwrap();
        let mut tag = Tag::new(TagType::Id3v2);
        tag.set_title("Different tags".into());
        tag.save_to_path(&tagged, WriteOptions::default()).unwrap();
        assert_eq!(crate::loudness::audio_digest(&audio).unwrap(), crate::loudness::audio_digest(&tagged).unwrap());

        let found = recover(&catalog, &row, root.path(), || Ok(()), |meta| {
            assert_eq!(meta.duration_ms, Some(row.duration_ms));
            assert_eq!(meta.artists, ["Artist", "Another Artist"]);
            Ok(vec!["abcdefghijk".into()])
        }, |_, _, _| Ok(tagged.clone())).unwrap().unwrap();
        assert_eq!(found.youtube_id.as_deref(), Some("abcdefghijk"));
        assert_eq!(std::fs::read(&audio).unwrap(), original);
        assert_eq!(status(&catalog).unwrap().eligible, 0);

        let different = root.path().join("different.wav");
        wav(&different, 1);
        assert_ne!(crate::loudness::audio_digest(&audio).unwrap(), crate::loudness::audio_digest(&different).unwrap());
        assert!(recover(&catalog, &found, root.path(), || Ok(()), |_| Ok(vec!["lmnopqrstuv".into()]),
            |_, _, _| Ok(tagged.clone())).is_err());
        assert_eq!(catalog.track(&id).unwrap().unwrap().youtube_id.as_deref(), Some("abcdefghijk"));
    }

    #[test]
    fn cancellation_is_limited_to_the_running_update() {
        assert!(!cancel_library_update());
        UPDATE_STATE.compare_exchange(IDLE, RUNNING, Ordering::AcqRel, Ordering::Acquire).unwrap();
        let running = Running;
        assert!(cancel_library_update());
        assert!(checkpoint().is_err());
        drop(running);
        assert!(checkpoint().is_ok());
        assert!(!cancel_library_update());
    }

    #[test]
    fn cancelled_checks_remain_pending_and_completed_checks_resume() {
        let root = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(root.path()).unwrap();
        let id = crate::identity::new_id();
        let dir = library::track_dir(root.path(), &id);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("audio.wav");
        wav(&audio, 0);
        let mut row = library::describe(root.path(), &id, &audio, "Artist - Song.wav", None).unwrap();
        row.title = "Song".into();
        row.artist = Some("Artist".into());
        catalog.upsert_track(&row).unwrap();
        let stopped = std::cell::Cell::new(false);
        let check = || if stopped.get() { Err("cancelled".into()) } else { Ok(()) };
        let attempts = std::cell::Cell::new(0);
        assert!(recover(&catalog, &row, root.path(), check, |_| {
            attempts.set(attempts.get() + 1);
            stopped.set(true);
            Err("temporary search failure".into())
        }, |_, _, _| panic!("cancelled before downloading")).is_err());
        assert_eq!(attempts.get(), 1);
        assert_eq!(status(&catalog).unwrap().pending, 1);

        stopped.set(false);
        assert!(recover(&catalog, &row, root.path(), check, |_| {
            stopped.set(true);
            Ok(vec!["abcdefghijk".into()])
        }, |_, _, _| panic!("cancelled before downloading")).is_err());
        assert_eq!(status(&catalog).unwrap().pending, 1);

        stopped.set(false);
        assert!(recover(&catalog, &row, root.path(), check, |_| Ok(vec!["abcdefghijk".into()]),
            |_, _, _| {
                stopped.set(true);
                Ok(audio.clone())
            }).is_err());
        assert_eq!(status(&catalog).unwrap().pending, 1);
        assert!(catalog.track(&id).unwrap().unwrap().youtube_id.is_none());

        let error = recover(&catalog, &row, root.path(), || Ok(()), |_| Ok(vec!["abcdefghijk".into(), "lmnopqrstuv".into()]),
            |candidate, _, _| if candidate == "abcdefghijk" { Err("unavailable".into()) } else { Ok(audio.clone()) }).unwrap_err();
        assert!(error.contains("unavailable"));
        assert_eq!(status(&catalog).unwrap().pending, 1);
        assert!(catalog.track(&id).unwrap().unwrap().youtube_id.is_none());

        assert!(recover(&catalog, &row, root.path(), || Ok(()), |_| Ok(Vec::new()),
            |_, _, _| panic!("no candidates")).unwrap().is_none());
        assert_eq!(status(&catalog).unwrap().eligible, 1);
        assert_eq!(status(&catalog).unwrap().pending, 0);
        assert!(pending_rows(&catalog).unwrap().2.is_empty());
        assert_eq!(status(&Catalog::open(root.path()).unwrap()).unwrap().pending, 0);

        let old_stamp = serde_json::to_string(&(LATEST_VERSION, &row.rel_path, row.bytes, row.modified_ms,
            &row.content_hash, &row.title, &row.artist, &row.album, row.duration_ms)).unwrap();
        catalog.set_meta(&format!("library-source-check:{}", row.id), &old_stamp).unwrap();
        assert_eq!(status(&catalog).unwrap().pending, 1);

        row.title = "Changed song".into();
        catalog.upsert_track(&row).unwrap();
        assert_eq!(status(&catalog).unwrap().pending, 1);
        catalog.clear_library_source_checks().unwrap();
        assert!(catalog.library_source_checks().unwrap().is_empty());
    }

    #[test]
    fn recovery_retries_search_and_failed_candidates_in_the_same_run() {
        let root = tempfile::tempdir().unwrap();
        let catalog = Catalog::open(root.path()).unwrap();
        let id = crate::identity::new_id();
        let dir = library::track_dir(root.path(), &id);
        std::fs::create_dir_all(&dir).unwrap();
        let audio = dir.join("audio.wav");
        wav(&audio, 0);
        let mut row = library::describe(root.path(), &id, &audio, "Artist - Song.wav", None).unwrap();
        row.title = "Song".into();
        row.artist = Some("Artist".into());
        catalog.upsert_track(&row).unwrap();
        let mut searches = 0;
        let mut downloads = Vec::new();
        let found = recover(&catalog, &row, root.path(), || Ok(()), |_| {
            searches += 1;
            if searches == 1 { Err("temporary search failure".into()) }
            else { Ok(vec!["abcdefghijk".into(), "lmnopqrstuv".into()]) }
        }, |candidate, _, dir| {
            downloads.push(candidate.to_string());
            if candidate == "abcdefghijk" && downloads.len() == 1 {
                Err("temporary download failure".into())
            } else if candidate == "abcdefghijk" {
                Ok(audio.clone())
            } else {
                let other = dir.join("different.wav");
                wav(&other, 1);
                Ok(other)
            }
        }).unwrap().unwrap();
        assert_eq!(searches, 2);
        assert_eq!(downloads, ["abcdefghijk", "lmnopqrstuv", "abcdefghijk"]);
        assert_eq!(found.youtube_id.as_deref(), Some("abcdefghijk"));
    }
}
