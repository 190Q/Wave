use std::sync::atomic::{AtomicU8, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::catalog::{Catalog, TrackRow};
use crate::library;
use crate::source::TrackMeta;

const VERSION_KEY: &str = "library-update-version";
const LATEST_VERSION: u32 = 2;
const MATCH_REVISION: u32 = 3;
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

const WORKERS: usize = 2;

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
        if retry && !cancelled() {
            catalog.clear_library_source_checks()?;
        }
        check_in_parallel(rows.len(), WORKERS, cancelled, |position| {
            let row = &rows[position];
            let result = recover(&catalog, row, checkpoint, |meta| {
                #[cfg(not(target_os = "android"))]
                { crate::download::library_match(&tools, meta) }
                #[cfg(target_os = "android")]
                { crate::youtube_phone::library_match(&tools, meta) }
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
    mut checkpoint: impl FnMut() -> Result<(), String>,
    mut search: impl FnMut(&TrackMeta) -> Result<Option<String>, String>,
) -> Result<Option<TrackRow>, String> {
    checkpoint()?;
    let audio = library::audio_file(&catalog.root(), row)?;
    let stamp = crate::identity::stamp_of(&audio)?;
    if stamp.bytes != row.bytes || stamp.modified_ms != row.modified_ms {
        return Err("The saved audio changed since the last scan. Rescan the library, then try again.".to_string());
    }
    let meta = TrackMeta {
        title: row.title.clone(),
        artists: row.artist.as_deref().unwrap_or_default().split([',', ';'])
            .map(str::trim).filter(|artist| !artist.is_empty()).map(str::to_string).collect(),
        album: row.album.clone().unwrap_or_default(),
        duration_ms: Some(row.duration_ms),
        ..TrackMeta::default()
    };
    checkpoint()?;
    let id = match search(&meta) {
        Ok(id) => id,
        Err(_) => {
            checkpoint()?;
            search(&meta).map_err(|error| format!("Could not search YouTube: {error}"))?
        }
    };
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
    use std::path::Path;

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

        let barrier = Barrier::new(WORKERS);
        let stopped = AtomicBool::new(false);
        let started = AtomicUsize::new(0);
        let mut completed = Vec::new();
        check_in_parallel(40, WORKERS, || stopped.load(Ordering::Acquire), |position| {
            started.fetch_add(1, Ordering::Relaxed);
            barrier.wait();
            if position == 0 {
                stopped.store(true, Ordering::Release);
            }
            barrier.wait();
            position
        }, |position| completed.push(position));
        completed.sort_unstable();
        assert_eq!(started.load(Ordering::Relaxed), WORKERS);
        assert_eq!(completed, [0, 1]);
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
        check_in_parallel(rows.len(), WORKERS, || false, |position| {
            let row = &rows[position];
            recover(&catalog, row, || Ok(()), |_| Ok(Some("abcdefghijk".into())))
        }, |result| results.push(result.unwrap()));
        assert_eq!(results.len(), rows.len());
        assert!(results.iter().all(Option::is_some));
        assert_eq!(status(&catalog).unwrap().linked, rows.len());
        assert_eq!(status(&catalog).unwrap().pending, 0);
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

    #[test]
    fn recovery_matches_metadata_without_changing_audio_or_existing_sources() {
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
        let found = recover(&catalog, &row, || Ok(()), |meta| {
            assert_eq!(meta.title, "Song");
            assert_eq!(meta.duration_ms, Some(row.duration_ms));
            assert_eq!(meta.artists, ["Artist", "Another Artist"]);
            Ok(Some("abcdefghijk".into()))
        }).unwrap().unwrap();
        assert_eq!(found.youtube_id.as_deref(), Some("abcdefghijk"));
        assert_eq!(std::fs::read(&audio).unwrap(), original);
        assert_eq!(status(&catalog).unwrap().eligible, 0);

        assert!(recover(&catalog, &found, || Ok(()), |_| Ok(Some("lmnopqrstuv".into()))).is_err());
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
        assert!(recover(&catalog, &row, check, |_| {
            attempts.set(attempts.get() + 1);
            stopped.set(true);
            Err("temporary search failure".into())
        }).is_err());
        assert_eq!(attempts.get(), 1);
        assert_eq!(status(&catalog).unwrap().pending, 1);

        stopped.set(false);
        assert!(recover(&catalog, &row, check, |_| {
            stopped.set(true);
            Ok(Some("abcdefghijk".into()))
        }).is_err());
        assert_eq!(status(&catalog).unwrap().pending, 1);

        stopped.set(false);
        let error = recover(&catalog, &row, || Ok(()), |_| Err("unavailable".into())).unwrap_err();
        assert!(error.contains("unavailable"));
        assert_eq!(status(&catalog).unwrap().pending, 1);
        assert!(catalog.track(&id).unwrap().unwrap().youtube_id.is_none());

        assert!(recover(&catalog, &row, || Ok(()), |_| Ok(None)).unwrap().is_none());
        assert_eq!(status(&catalog).unwrap().eligible, 1);
        assert_eq!(status(&catalog).unwrap().pending, 0);
        assert!(pending_rows(&catalog).unwrap().2.is_empty());
        assert_eq!(status(&Catalog::open(root.path()).unwrap()).unwrap().pending, 0);

        let old_stamp = serde_json::to_string(&(LATEST_VERSION, 2, &row.rel_path, row.bytes, row.modified_ms,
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
    fn recovery_retries_search_in_the_same_run() {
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
        let found = recover(&catalog, &row, || Ok(()), |_| {
            searches += 1;
            if searches == 1 { Err("temporary search failure".into()) }
            else { Ok(Some("abcdefghijk".into())) }
        }).unwrap().unwrap();
        assert_eq!(searches, 2);
        assert_eq!(found.youtube_id.as_deref(), Some("abcdefghijk"));
    }
}
