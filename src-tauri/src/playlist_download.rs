use std::collections::HashMap;
#[cfg(any(target_os = "android", test))]
use std::collections::HashSet;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

use crate::catalog::Catalog;
use crate::download;
use crate::download_log;
use crate::import::{self, ImportOutcome};
use crate::import_source::{self, PROGRESS_EVENT};
use crate::lyrics;
use crate::progress::{Output, Reporter};
use crate::source::{read_env, TrackMeta};
use crate::state::{PendingTrack, PersistedState, Store};
use crate::tools;

/// Where the downloads wait while they are being fetched, so nothing lands in
/// the library until it is known what it is.
const STAGING: &str = "playlist";

struct Wanted {
    place: usize,
    id: String,
    meta: TrackMeta,
    cover: Option<PathBuf>,
    synced_lyrics: Option<String>,
    tidal: bool,
}

pub fn run(
    app: &AppHandle,
    playlist_id: &str,
    entry_ids: &[String],
    output: Output,
) -> Result<ImportOutcome, String> {
    let mut report = Reporter::new(app, PROGRESS_EVENT, output);
    let outcome = run_inner(app, playlist_id, entry_ids, &mut report);

    match &outcome {
        Ok(_) => report.phase("done", "Finished."),
        Err(error) => report.phase("failed", error),
    }

    outcome
}

fn run_inner(
    app: &AppHandle,
    playlist_id: &str,
    entry_ids: &[String],
    report: &mut Reporter,
) -> Result<ImportOutcome, String> {
    let catalog = app.state::<Catalog>();
    let store = app.state::<Store>();

    let entries = catalog.playlist_entries(playlist_id)?;
    let waiting = catalog.pending_tracks(playlist_id)?;

    // An empty list means every song the playlist is waiting on.
    let chosen: Vec<PendingTrack> = waiting
        .iter()
        .filter(|track| entry_ids.is_empty() || entry_ids.contains(&track.id))
        .filter(|track| entries.contains(&track.id))
        .cloned()
        .collect();
    if chosen.is_empty() {
        return Err("nothing in that playlist is waiting to be downloaded".to_string());
    }

    let name = playlist_name(&catalog, playlist_id);
    download_log::begin(app, "playlist");
    let tools = if chosen.iter().any(|track| download::uses_tidal(&track.source)) {
        None
    } else {
        let bundled = tools::bundled_dir(app);
        Some(download::resolve_tools(&read_env(app), bundled.as_deref())?)
    };
    if let Some(log) = download_log::current() {
        log.link(&name, chosen.len());
    }
    let known = import_source::catalog_index(&catalog)?;
    let staging = staging_dir(app, playlist_id)?;

    // The waiting id -> the library track it became.
    let mut landed: HashMap<String, String> = HashMap::new();

    let mut wanted: Vec<Wanted> = Vec::new();
    let mut reused: Vec<String> = Vec::new();
    let mut already_checked = 0usize;
    let mut restored_lyrics = 0usize;

    for (place, track) in chosen.iter().enumerate() {
        let meta = track.meta();
        let label = import_source::track_label(&meta);

        match import_source::held(&known, &meta) {
            Some(id) => {
                already_checked += 1;
                match lyrics::restore(&catalog, id, track.synced_lyrics.as_deref()) {
                    Ok(saved) => restored_lyrics += usize::from(saved),
                    Err(error) => {
                        report.fail(format!("{label}: {error}"));
                        continue;
                    }
                }
                landed.insert(track.id.clone(), id.clone());
                reused.push(label);
            }
            None => wanted.push(Wanted {
                place,
                id: track.id.clone(),
                cover: track.cover_path.as_deref().map(PathBuf::from),
                synced_lyrics: track.synced_lyrics.clone(),
                tidal: download::uses_tidal(&track.source),
                meta,
            }),
        }
    }

    let jobs: Vec<download::Job> = wanted
        .iter()
        .enumerate()
        .map(|(position, want)| download::Job {
            key: position,
            meta: &want.meta,
            dir: staging.path().join(want.place.to_string()),
            cover: want.cover.clone(),
        })
        .collect();

    report.count(chosen.len());
    report.phase(
        "downloading",
        &download_message(
            chosen.len(),
            jobs.len(),
            reused.len(),
            already_checked - reused.len(),
        ),
    );
    for label in &reused {
        report.reuse(label);
    }
    if already_checked > 0 {
        report.at(already_checked, reused.last().map(String::as_str).unwrap_or(""));
    }

    let mut songs = 0usize;
    let mut images = 0usize;
    let mut lyrics = restored_lyrics;
    let mut similar = 0usize;
    let mut duplicates = reused.len();
    let mut handled = 0usize;

    let keep = |fetched: download::Fetched| {
        let want = &wanted[fetched.key];
        let label = import_source::track_label(&want.meta);
        handled += 1;

        match fetched.file.and_then(|file| import::land_download(app, &file)) {
            Ok(song) => {
                let restored = match lyrics::restore(&catalog, &song.id, want.synced_lyrics.as_deref()) {
                    Ok(saved) => saved,
                    Err(error) => {
                        report.fail(format!("{label}: {error}"));
                        report.at(handled, &label);
                        return;
                    }
                };
                let done = import::complete(app, &song.id);

                songs += usize::from(!song.duplicate);
                duplicates += usize::from(song.duplicate);
                images += usize::from(song.cover || done.cover);
                lyrics += usize::from(restored || song.lyrics || done.lyrics);
                similar += usize::from(song.similar);
                landed.insert(want.id.clone(), song.id);
            }
            Err(error) => report.fail(format!("{label}: {error}")),
        }

        report.at(already_checked + handled, &label);
    };
    if let Some(tools) = &tools {
        download::fetch_all(tools, &jobs, keep);
    } else {
        download::fetch_all_routed(app, &jobs, |key| wanted[key].tidal, keep);
    }

    let outcome = ImportOutcome {
        songs,
        images,
        lyrics,
        skipped: 0,
        duplicates,
        similar,
        playlist: Some(playlist_id.to_string()),
        playlist_id: None,
        track_ids: Vec::new(),
        errors: report.failures().to_vec(),
        state: PersistedState::default(),
    };

    let done: Vec<(String, String)> = landed.into_iter().collect();
    if !done.is_empty() {
        catalog.resolve_pending(playlist_id, &done)?;
    }

    import::remember_import(app, "playlist", &name, &outcome);
    let mut outcome = outcome;
    if outcome.errors.is_empty() {
        staging.cleanup();
    }
    outcome.refresh_state(app, &store);
    Ok(outcome)
}

fn playlist_name(catalog: &Catalog, id: &str) -> String {
    catalog
        .playlists()
        .ok()
        .and_then(|lists| {
            lists
                .into_iter()
                .find(|list| list.id == id)
                .map(|list| list.name)
        })
        .unwrap_or_else(|| "Generated playlist".to_string())
}

fn download_message(selected: usize, downloading: usize, reused: usize, unprepared: usize) -> String {
    if downloading == 0 && reused == selected && unprepared == 0 {
        let noun = if reused == 1 { "song" } else { "songs" };
        return format!("{reused} {noun} already in your library.");
    }
    let noun = if selected == 1 { "song" } else { "songs" };
    let mut message = if reused == 0 && unprepared == 0 {
        let downloading_noun = if downloading == 1 { "song" } else { "songs" };
        format!("Downloading {downloading} {downloading_noun}.")
    } else {
        format!("Downloading {downloading} of {selected} {noun}.")
    };
    if reused > 0 {
        message.push_str(&format!(" {reused} already in your library."));
    }
    if unprepared > 0 {
        message.push_str(&format!(" {unprepared} could not be prepared."));
    }
    message
}

#[cfg(any(target_os = "android", test))]
fn fill_phone(
    catalog: &Catalog,
    playlist_id: &str,
    entry_ids: &[String],
    report: &mut Reporter,
    mut fetch: impl FnMut(usize, &PendingTrack) -> Result<import::Landed, String>,
    mut complete: impl FnMut(&str) -> import::Complete,
    mut updated: impl FnMut(),
) -> Result<ImportOutcome, String> {
    let entries = catalog.playlist_entries(playlist_id)?;
    let waiting: HashMap<String, PendingTrack> = catalog.pending_tracks(playlist_id)?
        .into_iter().map(|track| (track.id.clone(), track)).collect();
    let selected: HashSet<&str> = entry_ids.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let chosen: Vec<&PendingTrack> = entries.iter()
        .filter(|id| selected.is_empty() || selected.contains(id.as_str()))
        .filter(|id| seen.insert(id.as_str()))
        .filter_map(|id| waiting.get(id))
        .collect();
    if chosen.is_empty() {
        return Ok(ImportOutcome {
            playlist: Some(playlist_id.to_string()),
            skipped: waiting.len(),
            ..ImportOutcome::default()
        });
    }

    let mut known = import_source::catalog_index(catalog)?;
    let mut outcome = ImportOutcome {
        playlist: Some(playlist_id.to_string()),
        ..ImportOutcome::default()
    };
    report.phase(
        "downloading",
        &download_message(chosen.len(), chosen.len(), 0, 0),
    );
    report.count(chosen.len());

    for (position, track) in chosen.iter().enumerate() {
        if !catalog.is_pending_entry(playlist_id, &track.id)? {
            continue;
        }
        let meta = track.meta();
        let label = import_source::track_label(&meta);
        report.at(position + 1, &label);
        let mut downloaded = None;
        let id = if let Some(id) = import_source::held(&known, &meta) {
            outcome.duplicates += 1;
            report.reuse(&label);
            id.clone()
        } else {
            match fetch(position, track) {
                Ok(song) => {
                    outcome.songs += usize::from(!song.duplicate);
                    outcome.duplicates += usize::from(song.duplicate);
                    outcome.similar += usize::from(song.similar);
                    if let Some(row) = catalog.track(&song.id)? {
                        import_source::remember(&mut known, row);
                    }
                    downloaded = Some((song.id.clone(), song.cover, song.lyrics));
                    song.id
                }
                Err(error) => {
                    report.fail(format!("{label}: {error}"));
                    continue;
                }
            }
        };
        let restored = match lyrics::restore(catalog, &id, track.synced_lyrics.as_deref()) {
            Ok(saved) => saved,
            Err(error) => {
                report.fail(format!("{label}: {error}"));
                continue;
            }
        };
        catalog.resolve_pending(playlist_id, &[(track.id.clone(), id)])?;
        updated();
        if let Some((id, cover, lyrics)) = downloaded {
            let done = complete(&id);
            outcome.images += usize::from(cover || done.cover);
            outcome.lyrics += usize::from(restored || lyrics || done.lyrics);
        } else {
            outcome.lyrics += usize::from(restored);
        }
    }
    outcome.errors = report.failures().to_vec();
    outcome.skipped = catalog.pending_tracks(playlist_id)?.len();
    Ok(outcome)
}

#[cfg(target_os = "android")]
pub(crate) fn run_phone(app: &AppHandle, playlist_id: &str, entry_ids: &[String]) -> Result<ImportOutcome, String> {
    use tauri::Emitter;
    static DOWNLOAD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _download = DOWNLOAD.try_lock().map_err(|_| "Another playlist is already downloading.")?;
    let guard = crate::library_work::Guard::start(app, "Downloading playlist");
    let catalog = app.state::<Catalog>();
    let store = app.state::<Store>();
    let staging = staging_dir(app, playlist_id)?;
    let mut report = Reporter::new(app, PROGRESS_EVENT, Output::Events);
    let mut last_update: Option<std::time::Instant> = None;
    let mut yt = None;
    let result = fill_phone(&catalog, playlist_id, entry_ids, &mut report, |position, track| {
        let meta = track.meta();
        let job = download::Job {
            key: position,
            meta: &meta,
            dir: staging.path().join(position.to_string()),
            cover: track.cover_path.as_deref().map(PathBuf::from),
        };
        let file = if download::uses_tidal(&track.source) {
            crate::tidal_download::fetch(app, &job)
        } else {
            if yt.is_none() {
                yt = Some(crate::youtube_phone::extractor()?);
            }
            crate::youtube_phone::fetch_matching(yt.as_ref().unwrap(), &job)
        };
        let result = file
            .and_then(|file| import::land_download(app, &file));
        let _ = std::fs::remove_dir_all(&job.dir);
        result
    }, |id| import::complete(app, id), || {
        if last_update.is_none_or(|last| last.elapsed() >= std::time::Duration::from_millis(250)) {
            last_update = Some(std::time::Instant::now());
            let _ = app.emit(crate::state::STATE_CHANGED_EVENT, ());
        }
    });
    staging.cleanup();
    crate::loudness::schedule(app, guard);
    let _ = app.emit(crate::state::STATE_CHANGED_EVENT, ());
    match result {
        Ok(mut outcome) => {
            import::remember_import(app, "playlist", &playlist_name(&catalog, playlist_id), &outcome);
            outcome.refresh_state(app, &store);
            report.phase("done", "Finished.");
            Ok(outcome)
        }
        Err(error) => {
            report.phase("failed", &error);
            Err(error)
        }
    }
}

fn staging_dir_at(root: &Path, playlist_id: &str) -> Result<import_source::DownloadStaging, String> {
    import_source::reserve_staging(&root.join(STAGING).join(playlist_id))
}

fn staging_dir(app: &AppHandle, playlist_id: &str) -> Result<import_source::DownloadStaging, String> {
    let root = crate::profiles::data_dir(app)?;
    staging_dir_at(&root, playlist_id)
}

#[tauri::command]
pub async fn download_playlist(
    app: AppHandle,
    playlist_id: String,
    entry_ids: Vec<String>,
) -> Result<ImportOutcome, String> {
    let work = crate::profiles::Work::try_start()?;
    #[cfg(target_os = "android")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            run_phone(&app, &playlist_id, &entry_ids)
        })
        .await
        .map_err(|e| format!("the download stopped unexpectedly: {e}"))?;
    }

    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, playlist_id, entry_ids);
        return Err(import_source::NOT_ON_ANDROID.to_string());
    }

    #[cfg(desktop)]
    {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            run(&handle, &playlist_id, &entry_ids, Output::Events)
        })
        .await
        .map_err(|e| format!("the download stopped unexpectedly: {e}"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tidal_import_and_transfer_retries_keep_their_source() {
        let meta = TrackMeta {
            title: "Song".into(), tidal_id: Some("123".into()),
            youtube_id: Some("abcdefghijk".into()), ..TrackMeta::default()
        };
        let tidal = PendingTrack::from_meta(&meta, "tidal", "");
        assert!(download::uses_tidal(&tidal.source));
        assert_eq!(tidal.meta().tidal_id.as_deref(), Some("123"));

        let transfer = PendingTrack::from_meta(&meta, "wavelist", "");
        assert!(!download::uses_tidal(&transfer.source));
        assert_eq!(transfer.meta().youtube_id.as_deref(), Some("abcdefghijk"));
        let without_video = PendingTrack::from_meta(&TrackMeta {
            youtube_id: None, ..meta.clone()
        }, "wavelist", "");
        assert!(download::uses_tidal(&without_video.source));
        let preferred = PendingTrack::from_meta(&TrackMeta {
            download_source: Some("tidal".into()), ..meta
        }, "wavelist", "");
        assert!(download::uses_tidal(&preferred.source));
        assert_eq!(preferred.meta().source_url.as_deref(), Some("https://tidal.com/browse/track/123"));
        for source in ["spotify", "deezer", "youtube", "wavelist"] {
            assert!(!download::uses_tidal(source));
        }
    }

    fn pending(title: &str) -> PendingTrack {
        PendingTrack::from_meta(&TrackMeta {
            title: title.to_string(),
            artists: vec!["Artist".to_string()],
            duration_ms: Some(180_000),
            ..TrackMeta::default()
        }, "wavelist", "")
    }

    fn add_song(catalog: &Catalog, id: &str, title: &str) -> import::Landed {
        catalog.upsert_track(&crate::catalog::TrackRow {
            id: id.into(),
            rel_path: format!("songs/{id}/audio.m4a"),
            title: title.into(),
            artist: Some("Artist".into()),
            duration_ms: 180_000,
            ..crate::catalog::TrackRow::default()
        }).unwrap();
        import::Landed {
            id: id.into(), duplicate: false, similar: false, cover: true, lyrics: false,
        }
    }

    #[test]
    fn phone_downloads_resolve_in_order_reuse_duplicates_and_retry_failures() {
        let catalog = Catalog::in_memory().unwrap();
        add_song(&catalog, "held", "Existing");
        let waiting = vec![pending("First"), pending("Existing"), pending("First"), pending("Failed")];
        let entries: Vec<_> = waiting.iter().map(|track| track.id.clone()).collect();
        let id = catalog.create_imported_playlist("Imported", &entries, &waiting).unwrap();
        let mut fetched = Vec::new();
        let mut updates = 0;
        let mut report = Reporter::quiet();
        let result = fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            fetched.push(track.title.clone());
            if track.title == "Failed" {
                Err("offline".into())
            } else {
                Ok(add_song(&catalog, "first", &track.title))
            }
        }, |_| import::Complete::default(), || updates += 1).unwrap();
        assert_eq!(fetched, ["First", "Failed"]);
        assert_eq!(result.songs, 1);
        assert_eq!(result.duplicates, 2);
        assert_eq!(result.images, 1);
        assert_eq!(result.skipped, 1);
        assert_eq!(updates, 3);
        assert!(result.errors[0].contains("offline"));
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["first", "held", "first", &entries[3]]);

        let mut report = Reporter::quiet();
        let result = fill_phone(&catalog, &id, &[entries[3].clone()], &mut report, |_, track| {
            Ok(add_song(&catalog, "last", &track.title))
        }, |_| import::Complete::default(), || {}).unwrap();
        assert_eq!(result.songs, 1);
        assert_eq!(result.skipped, 0);
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["first", "held", "first", "last"]);
    }

    #[test]
    fn phone_retries_mixed_sources_without_changing_failed_entries() {
        let catalog = Catalog::in_memory().unwrap();
        let tidal = PendingTrack::from_meta(&TrackMeta {
            title: "Tidal song".into(), tidal_id: Some("123".into()),
            download_source: Some("tidal".into()), ..TrackMeta::default()
        }, "wavelist", "");
        let youtube = PendingTrack::from_meta(&TrackMeta {
            title: "YouTube song".into(), youtube_id: Some("abcdefghijk".into()),
            ..TrackMeta::default()
        }, "wavelist", "");
        let entries = vec![tidal.id.clone(), youtube.id.clone()];
        let id = catalog.create_imported_playlist("Mixed", &entries, &[tidal, youtube]).unwrap();
        let mut report = Reporter::quiet();
        let outcome = fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            if download::uses_tidal(&track.source) {
                Err("Tidal unavailable".into())
            } else {
                assert_eq!(track.meta().youtube_id.as_deref(), Some("abcdefghijk"));
                Ok(add_song(&catalog, "youtube", &track.title))
            }
        }, |_| import::Complete::default(), || {}).unwrap();
        assert_eq!((outcome.songs, outcome.skipped), (1, 1));
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec![entries[0].clone(), "youtube".into()]);
        let waiting = catalog.pending_tracks(&id).unwrap().remove(0);
        assert!(download::uses_tidal(&waiting.source));
        assert_eq!(waiting.meta().tidal_id.as_deref(), Some("123"));

        let mut report = Reporter::quiet();
        let outcome = fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            assert!(download::uses_tidal(&track.source));
            Ok(add_song(&catalog, "tidal", &track.title))
        }, |_| import::Complete::default(), || {}).unwrap();
        assert_eq!((outcome.songs, outcome.skipped), (1, 0));
        assert_eq!(catalog.playlist_entries(&id).unwrap(), ["tidal", "youtube"]);
    }

    #[test]
    fn phone_retry_passes_the_saved_youtube_id_to_the_downloader() {
        let root = std::env::temp_dir().join(format!("wave-pending-source-{}", crate::identity::new_id()));
        let catalog = Catalog::open(&root).unwrap();
        let track = PendingTrack::from_meta(&TrackMeta {
            title: "Waiting".into(),
            youtube_id: Some("abcdefghijk".into()),
            ..TrackMeta::default()
        }, "wavelist", "");
        let id = catalog.create_imported_playlist("Imported", &[track.id.clone()], &[track]).unwrap();
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        let mut report = Reporter::quiet();
        let outcome = fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            assert_eq!(track.meta().youtube_id.as_deref(), Some("abcdefghijk"));
            Ok(add_song(&catalog, "downloaded", &track.title))
        }, |_| import::Complete::default(), || {}).unwrap();
        assert_eq!(outcome.songs, 1);
        assert!(outcome.errors.is_empty());
        assert_eq!(catalog.playlist_entries(&id).unwrap(), ["downloaded"]);
        drop(catalog);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn phone_download_resolves_before_completing_metadata() {
        let catalog = Catalog::in_memory().unwrap();
        let track = pending("First");
        let id = catalog.create_imported_playlist("Imported", &[track.id.clone()], &[track]).unwrap();
        let notified = std::cell::Cell::new(false);
        let mut report = Reporter::quiet();
        let outcome = fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            Ok(add_song(&catalog, "first", &track.title))
        }, |song_id| {
            assert!(notified.get());
            assert_eq!(catalog.playlist_entries(&id).unwrap(), [song_id]);
            import::Complete { lyrics: true, ..import::Complete::default() }
        }, || notified.set(true)).unwrap();
        assert_eq!(outcome.images, 1);
        assert_eq!(outcome.lyrics, 1);
    }

    #[test]
    fn phone_download_restores_pending_lyrics_before_completion() {
        let root = std::env::temp_dir().join(format!("wave-pending-{}", crate::identity::new_id()));
        let catalog = Catalog::open(&root).unwrap();
        let mut track = pending("First");
        track.synced_lyrics = Some("[00:01.250]Saved words\r\n".into());
        let id = catalog.create_imported_playlist("Imported", &[track.id.clone()], &[track]).unwrap();
        let mut report = Reporter::quiet();
        let outcome = fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            std::fs::create_dir_all(crate::library::track_dir(&root, "first")).unwrap();
            Ok(add_song(&catalog, "first", &track.title))
        }, |song_id| {
            let text = std::fs::read_to_string(crate::library::lyrics_path(&root, song_id)).unwrap();
            assert_eq!(text, "[00:01.250]Saved words\r\n");
            import::Complete::default()
        }, || {}).unwrap();
        assert_eq!(outcome.lyrics, 1);
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());
        assert!(outcome.errors.is_empty());
        drop(catalog);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn phone_download_does_not_restore_an_entry_removed_during_fetch() {
        let catalog = Catalog::in_memory().unwrap();
        let track = pending("Removed");
        let id = catalog.create_imported_playlist("Imported", &[track.id.clone()], &[track.clone()]).unwrap();
        let mut report = Reporter::quiet();
        fill_phone(&catalog, &id, &[], &mut report, |_, item| {
            catalog.remove_from_playlist(&id, &[item.id.clone()]).unwrap();
            Ok(add_song(&catalog, "song", &item.title))
        }, |_| import::Complete::default(), || {}).unwrap();
        assert!(catalog.playlist_entries(&id).unwrap().is_empty());
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());
    }

    #[test]
    fn phone_download_skips_entries_removed_before_their_turn() {
        let catalog = Catalog::in_memory().unwrap();
        let first = pending("First");
        let second = pending("Second");
        let id = catalog.create_imported_playlist(
            "Imported", &[first.id.clone(), second.id.clone()], &[first, second.clone()],
        ).unwrap();
        let mut report = Reporter::quiet();
        let mut fetched = Vec::new();
        fill_phone(&catalog, &id, &[], &mut report, |_, track| {
            fetched.push(track.title.clone());
            catalog.remove_from_playlist(&id, &[second.id.clone()]).unwrap();
            Ok(add_song(&catalog, "first", &track.title))
        }, |_| import::Complete::default(), || {}).unwrap();
        assert_eq!(fetched, ["First"]);
        assert_eq!(catalog.playlist_entries(&id).unwrap(), ["first"]);
    }

    #[test]
    fn phone_download_allows_entries_already_resolved_by_a_scan() {
        let catalog = Catalog::in_memory().unwrap();
        let id = catalog.create_imported_playlist("Imported", &[], &[]).unwrap();
        let mut report = Reporter::quiet();
        let outcome = fill_phone(&catalog, &id, &[], &mut report, |_, _| {
            panic!("nothing should be downloaded")
        }, |_| import::Complete::default(), || {}).unwrap();
        assert_eq!(outcome.skipped, 0);
    }

    #[test]
    fn concurrent_playlist_downloads_do_not_share_job_files() {
        let root = std::env::temp_dir().join(format!("wave-playlist-staging-{}", crate::identity::new_id()));
        let first = staging_dir_at(&root, "same-playlist").unwrap();
        let second = staging_dir_at(&root, "same-playlist").unwrap();
        assert_ne!(first.path(), second.path());
        for (stage, contents) in [(&first, b"first"), (&second, b"other")] {
            std::fs::create_dir(stage.path().join("0")).unwrap();
            std::fs::write(stage.path().join("0").join("audio.mp3"), contents).unwrap();
        }
        first.cleanup();
        assert_eq!(std::fs::read(second.path().join("0").join("audio.mp3")).unwrap(), b"other");
        let retained = second.path().to_path_buf();
        drop(second);
        assert!(retained.join("0").join("audio.mp3").is_file());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn says_how_many_songs_it_is_fetching() {
        assert_eq!(download_message(1, 1, 0, 0), "Downloading 1 song.");
        assert_eq!(download_message(9, 5, 4, 0), "Downloading 5 of 9 songs. 4 already in your library.");
        assert_eq!(download_message(9, 0, 9, 0), "9 songs already in your library.");
        assert_eq!(download_message(1, 0, 1, 0), "1 song already in your library.");
        assert_eq!(download_message(9, 8, 0, 1), "Downloading 8 of 9 songs. 1 could not be prepared.");
    }
}
