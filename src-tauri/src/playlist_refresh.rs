use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::catalog::{Catalog, TrackRow};
use crate::import::ImportOutcome;
use crate::import_source::{self, Link, TrackIndex};
use crate::progress::{Output, Reporter};
use crate::state::{PendingTrack, Playlist, Store};

const PLAN_LIFETIME: Duration = Duration::from_secs(600);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshPlan {
    token: String,
    playlist_name: String,
    legacy_match: bool,
    added: Vec<String>,
    removed: Vec<String>,
    reordered: bool,
    waiting: usize,
}

struct CachedPlan {
    created: Instant,
    profile_id: String,
    spotify_revision: Option<u64>,
    playlist_id: String,
    source: String,
    expected_source: Option<String>,
    expected: Vec<String>,
    entries: Vec<String>,
    pending: Vec<PendingTrack>,
    download: Vec<String>,
}

fn plans() -> &'static Mutex<HashMap<String, CachedPlan>> {
    static PLANS: OnceLock<Mutex<HashMap<String, CachedPlan>>> = OnceLock::new();
    PLANS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn source_key(id: &str) -> String {
    format!("playlist-source:{id}")
}

fn playlist_candidates(catalog: &Catalog) -> Result<Vec<(Playlist, Option<String>)>, String> {
    Ok(catalog.playlists()?.into_iter().map(|playlist| {
        let source = catalog.meta(&source_key(&playlist.id));
        (playlist, source)
    }).collect())
}

fn match_playlist(
    lists: &[(Playlist, Option<String>)],
    source: &str,
    name: &str,
) -> Result<Option<(Playlist, bool)>, String> {
    let linked: Vec<_> = lists.iter().filter(|(_, saved)| {
        saved.as_deref() == Some(source)
    }).collect();
    match linked.as_slice() {
        [(playlist, _)] => return Ok(Some((playlist.clone(), false))),
        [] => {}
        _ => return Err("More than one Wave playlist is linked to this source. Remove the extra import first.".to_string()),
    }
    if source.starts_with("spotify:liked-songs-") {
        let legacy: Vec<_> = lists.iter().filter(|(_, saved)| saved.as_deref() == Some("spotify:liked-songs")).collect();
        match legacy.as_slice() {
            [(playlist, _)] => return Ok(Some((playlist.clone(), true))),
            [] => {}
            _ => return Err("More than one Wave playlist is linked to liked songs. Remove the extra import first.".to_string()),
        }
    }
    let candidates: Vec<_> = lists.iter().filter(|(list, saved)| {
        list.kind == crate::state::CUSTOM_KIND
            && import_source::fold(&list.name) == import_source::fold(name)
            && saved.is_none()
    }).collect();
    match candidates.as_slice() {
        [(playlist, _)] => Ok(Some((playlist.clone(), true))),
        [] => Ok(None),
        _ => Err("More than one unlinked Wave playlist has this name. Rename the extra playlists first.".to_string()),
    }
}

fn find_playlist(catalog: &Catalog, source: &str, name: &str) -> Result<(Playlist, bool), String> {
    match_playlist(&playlist_candidates(catalog)?, source, name)?
        .ok_or_else(|| "No matching Wave playlist was found. Import this playlist first.".to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistReference {
    id: String,
    name: String,
    account_id: Option<String>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum PlaylistAction {
    Download,
    Refresh,
    Ambiguous,
}

fn playlist_actions(
    catalog: &Catalog,
    service: &str,
    playlists: &[PlaylistReference],
) -> Result<Vec<PlaylistAction>, String> {
    if !matches!(service, "spotify" | "tidal") {
        return Err("That playlist service is not supported.".to_string());
    }
    let candidates = playlist_candidates(catalog)?;
    playlists.iter().map(|playlist| {
        let id = if service == "spotify" && playlist.id == crate::spotify::LIKED_SONGS_ID {
            let account = playlist.account_id.as_deref().filter(|id| !id.is_empty())
                .ok_or("The Spotify account is missing. Refresh the account and try again.")?;
            crate::spotify::liked_songs_source_id(account)
        } else {
            playlist.id.clone()
        };
        Ok(match match_playlist(&candidates, &format!("{service}:{id}"), &playlist.name) {
            Ok(Some(_)) => PlaylistAction::Refresh,
            Ok(None) => PlaylistAction::Download,
            Err(_) => PlaylistAction::Ambiguous,
        })
    }).collect()
}

#[tauri::command]
pub async fn playlist_import_actions(
    app: AppHandle,
    service: String,
    playlists: Vec<PlaylistReference>,
) -> Result<Vec<PlaylistAction>, String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        playlist_actions(&app.state::<Catalog>(), &service, &playlists)
    }).await.map_err(|error| format!("Could not check the playlists: {error}"))?
}

fn pending_row(track: &PendingTrack) -> TrackRow {
    let meta = track.meta();
    TrackRow {
        id: track.id.clone(),
        title: track.title.clone(),
        artist: Some(track.artists.join(", ")),
        album: Some(track.album.clone()),
        album_artist: Some(track.album_artist.clone()),
        track_no: track.track_number,
        disc_no: track.disc_number,
        year: track.release_date.split('-').next().and_then(|year| year.parse().ok()),
        duration_ms: track.duration_ms.unwrap_or_default(),
        tidal_id: meta.tidal_id(),
        youtube_id: meta.youtube_id(),
        ..TrackRow::default()
    }
}

fn index_row(row: TrackRow) -> TrackIndex {
    let mut index = TrackIndex::default();
    import_source::remember(&mut index, row);
    index
}

fn compare(
    catalog: &Catalog,
    playlist: &Playlist,
    link: &Link,
    source: &str,
    current: &[String],
) -> Result<(Vec<String>, Vec<PendingTrack>, Vec<String>, Vec<String>, Vec<String>, bool), String> {
    let rows = catalog.tracks_by_ids(current)?;
    let waiting: HashMap<String, PendingTrack> = catalog.pending_tracks(&playlist.id)?
        .into_iter().map(|track| (track.id.clone(), track)).collect();
    let candidates: Vec<_> = current.iter().map(|id| {
        waiting.get(id).map(pending_row)
            .or_else(|| rows.get(id).filter(|row| !row.missing).cloned())
            .map(index_row)
    }).collect();
    let library = import_source::catalog_index(catalog)?;
    let mut matched = vec![false; current.len()];
    let mut entries = Vec::new();
    let mut pending = Vec::new();
    let mut new_pending = TrackIndex::default();
    let mut added = Vec::new();
    let mut download = HashSet::new();
    let mut last_match = None;
    let mut reordered = false;
    for meta in &link.tracks {
        let existing = candidates.iter().enumerate().find_map(|(index, candidate)| {
            (!matched[index] && candidate.as_ref().is_some_and(|candidate| import_source::held(candidate, meta).is_some()))
                .then_some(index)
        });
        let id = if let Some(index) = existing {
            matched[index] = true;
            reordered |= last_match.is_some_and(|last| index < last);
            last_match = Some(index);
            let id = current[index].clone();
            if let Some(track) = waiting.get(&id) {
                download.insert(id.clone());
                import_source::remember(&mut new_pending, pending_row(track));
            }
            id
        } else {
            added.push(import_source::track_label(meta));
            if let Some(id) = import_source::held(&library, meta).or_else(|| import_source::held(&new_pending, meta)) {
                id.clone()
            } else {
                let track = PendingTrack::from_meta(meta, source, "");
                let id = track.id.clone();
                import_source::remember(&mut new_pending, pending_row(&track));
                download.insert(id.clone());
                pending.push(track);
                id
            }
        };
        entries.push(id);
    }
    let removed = current.iter().enumerate().filter(|(index, _)| !matched[*index]).map(|(_, id)| {
        waiting.get(id).map(|track| import_source::track_label(&track.meta()))
            .or_else(|| rows.get(id).map(|row| format!("{} - {}", row.artist.as_deref().unwrap_or("Unknown artist"), row.title)))
            .unwrap_or_else(|| "Unavailable song".to_string())
    }).collect();
    Ok((entries, pending, download.into_iter().collect(), added, removed, reordered))
}

fn prepare_plan(app: &AppHandle, source: &str, link: Link, spotify_revision: Option<u64>) -> Result<RefreshPlan, String> {
    let catalog = app.state::<Catalog>();
    let source_id = format!("{source}:{}", link.id);
    let (playlist, legacy_match) = find_playlist(&catalog, &source_id, &link.name)?;
    let expected_source = catalog.meta(&source_key(&playlist.id));
    let expected_match = if legacy_match {
        expected_source.is_none() || (source_id.starts_with("spotify:liked-songs-")
            && expected_source.as_deref() == Some("spotify:liked-songs"))
    } else {
        expected_source.as_deref() == Some(source_id.as_str())
    };
    if !expected_match {
        return Err("The playlist source changed while it was being checked. Try again.".to_string());
    }
    let expected = catalog.playlist_entries(&playlist.id)?;
    let (entries, pending, download, added, removed, reordered) = compare(&catalog, &playlist, &link, source, &expected)?;
    let token = crate::identity::new_id();
    let waiting = download.len().saturating_sub(pending.len());
    let plan = CachedPlan {
        created: Instant::now(),
        profile_id: crate::profiles::active_id(app),
        spotify_revision,
        playlist_id: playlist.id.clone(),
        source: source_id,
        expected_source,
        expected,
        entries,
        pending,
        download,
    };
    let mut cache = plans().lock().unwrap_or_else(|error| error.into_inner());
    cache.retain(|_, plan| plan.created.elapsed() < PLAN_LIFETIME);
    cache.insert(token.clone(), plan);
    Ok(RefreshPlan { token, playlist_name: playlist.name, legacy_match, added, removed, reordered, waiting })
}

#[tauri::command]
pub async fn plan_playlist_refresh(
    app: AppHandle,
    service: String,
    id: String,
    account_id: Option<String>,
) -> Result<RefreshPlan, String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        if id.is_empty() || !id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
            return Err("That playlist has an invalid ID.".to_string());
        }
        let mut report = Reporter::new(&app, import_source::PROGRESS_EVENT, Output::Events);
        report.phase("resolving", "Checking the playlist for changes.");
        let (link, spotify_revision) = match service.as_str() {
            "spotify" => {
                tauri::async_runtime::block_on(async {
                    let (revision, client) = crate::spotify_web_auth::saved_client(&app).await?
                        .ok_or("Connect your Spotify account to refresh playlists.")?;
                    if id == crate::spotify::LIKED_SONGS_ID {
                        let account = client.account_id().await?;
                        if account_id.as_deref() != Some(account.as_str()) {
                            return Err("The Spotify account changed. Refresh the account and try again.".to_string());
                        }
                        let tracks = client.liked_songs().await?;
                        if !crate::spotify_web_auth::session_is_current(revision) {
                            return Err("The Spotify account changed. Refresh the account and try again.".to_string());
                        }
                        Ok((Link {
                            kind: import_source::Kind::Collection,
                            id: crate::spotify::liked_songs_source_id(&account),
                            name: "Liked Songs".to_string(),
                            tracks,
                        }, Some(revision)))
                    } else {
                        let (name, tracks) = client.playlist_for_refresh(&id).await?;
                        Ok((Link { kind: import_source::Kind::Collection, id, name, tracks }, None))
                    }
                })?
            }
            "tidal" => {
                let session = crate::tidal_auth::session(&app)?;
                (crate::tidal_account::playlist_for_refresh(&session, &id)?, None)
            }
            _ => return Err("That playlist service is not supported.".to_string()),
        };
        prepare_plan(&app, &service, link, spotify_revision)
    }).await.map_err(|error| format!("Could not check the playlist: {error}"))?
}

#[tauri::command]
pub async fn apply_playlist_refresh(app: AppHandle, token: String) -> Result<ImportOutcome, String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let plan = plans().lock().unwrap_or_else(|error| error.into_inner()).remove(&token)
            .filter(|plan| plan.created.elapsed() < PLAN_LIFETIME)
            .ok_or("The refresh has expired. Check the playlist again.")?;
        if plan.profile_id != crate::profiles::active_id(&app) {
            return Err("The active profile changed. Check the playlist again.".to_string());
        }
        if plan.spotify_revision.is_some_and(|revision| !crate::spotify_web_auth::session_is_current(revision)) {
            return Err("The Spotify account changed. Check the playlist again.".to_string());
        }
        let catalog = app.state::<Catalog>();
        catalog.refresh_playlist_entries(
            &plan.playlist_id, &plan.expected, &plan.entries, &plan.pending,
            plan.expected_source.as_deref(), &plan.source,
        )?;
        let store = app.state::<Store>();
        if plan.download.is_empty() {
            let mut outcome = ImportOutcome::default();
            outcome.playlist = Some(plan.playlist_id);
            outcome.refresh_state(&app, &store);
            return Ok(outcome);
        }
        #[cfg(target_os = "android")]
        let result = crate::playlist_download::run_phone(&app, &plan.playlist_id, &plan.download);
        #[cfg(not(target_os = "android"))]
        let result = crate::playlist_download::run(&app, &plan.playlist_id, &plan.download, Output::Events);
        match result {
            Ok(outcome) => Ok(outcome),
            Err(error) => {
                let mut outcome = ImportOutcome::default();
                outcome.playlist = Some(plan.playlist_id);
                outcome.errors.push(format!("The playlist was updated, but its waiting songs could not be downloaded: {error}"));
                outcome.refresh_state(&app, &store);
                Ok(outcome)
            }
        }
    }).await.map_err(|error| format!("Could not refresh the playlist: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::import_source::Kind;
    use crate::source::TrackMeta;

    fn song(title: &str) -> TrackMeta {
        TrackMeta { title: title.into(), artists: vec!["Artist".into()], ..TrackMeta::default() }
    }

    fn add_song(catalog: &Catalog, id: &str, title: &str) {
        catalog.upsert_track(&TrackRow {
            id: id.into(), rel_path: format!("{id}/audio.m4a"), title: title.into(),
            artist: Some("Artist".into()), ..TrackRow::default()
        }).unwrap();
    }

    #[test]
    fn refresh_reuses_songs_preserves_duplicates_and_keeps_removed_audio() {
        let catalog = Catalog::in_memory().unwrap();
        add_song(&catalog, "kept", "Kept");
        add_song(&catalog, "removed", "Removed");
        add_song(&catalog, "reused", "Reused");
        let old = vec!["kept".into(), "removed".into()];
        let id = catalog.create_imported_playlist("Mix", &old, &[]).unwrap();
        let playlist = catalog.playlists().unwrap().remove(0);
        let link = Link {
            kind: Kind::Collection, id: "source".into(), name: "Mix".into(),
            tracks: vec![song("Reused"), song("Kept"), song("New"), song("New")],
        };
        let (entries, pending, download, added, removed, reordered) =
            compare(&catalog, &playlist, &link, "spotify", &old).unwrap();
        assert_eq!(added, ["Artist - Reused", "Artist - New", "Artist - New"]);
        assert_eq!(removed, ["Artist - Removed"]);
        assert!(!reordered);
        assert_eq!(pending.len(), 1);
        assert_eq!(download, [pending[0].id.clone()]);
        assert_eq!(entries, ["reused", "kept", &pending[0].id, &pending[0].id]);
        catalog.refresh_playlist_entries(&id, &old, &entries, &pending, None, "spotify:source").unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), entries);
        assert!(catalog.track("removed").unwrap().is_some());
        assert_eq!(catalog.meta(&source_key(&id)).as_deref(), Some("spotify:source"));

        let playlist = catalog.playlists().unwrap().remove(0);
        let (_, pending_again, download_again, added_again, removed_again, _) =
            compare(&catalog, &playlist, &link, "spotify", &entries).unwrap();
        assert!(pending_again.is_empty());
        assert_eq!(download_again.len(), 1);
        assert!(added_again.is_empty());
        assert!(removed_again.is_empty());

        let mut expanded = link.clone();
        expanded.tracks.push(song("New"));
        let (expanded_entries, pending_again, download_again, added_again, _, _) =
            compare(&catalog, &playlist, &expanded, "spotify", &entries).unwrap();
        assert!(pending_again.is_empty());
        assert_eq!(download_again.len(), 1);
        assert_eq!(added_again, ["Artist - New"]);
        assert_eq!(expanded_entries.last(), Some(&entries[2]));
    }

    #[test]
    fn source_matching_and_stale_changes_are_safe() {
        let catalog = Catalog::in_memory().unwrap();
        add_song(&catalog, "one", "One");
        add_song(&catalog, "two", "Two");
        let first = catalog.create_imported_playlist("Mix", &["one".into()], &[]).unwrap();
        assert!(find_playlist(&catalog, "tidal:source", "Mix").unwrap().1);
        let second = catalog.create_imported_playlist("Mix", &["two".into()], &[]).unwrap();
        assert!(find_playlist(&catalog, "tidal:source", "Mix").is_err());
        catalog.set_meta(&source_key(&first), "tidal:source").unwrap();
        assert_eq!(find_playlist(&catalog, "tidal:source", "Renamed remotely").unwrap().0.id, first);
        assert!(catalog.refresh_playlist_entries(
            &first, &["two".into()], &[], &[], Some("tidal:source"), "tidal:source",
        ).is_err());
        assert!(catalog.refresh_playlist_entries(
            &first, &["one".into()], &[], &[], None, "spotify:other",
        ).is_err());
        assert_eq!(catalog.playlist_entries(&first).unwrap(), ["one"]);
        catalog.delete_playlist(&second).unwrap();
    }

    #[test]
    fn playlist_actions_follow_source_and_unambiguous_legacy_matches() {
        let catalog = Catalog::in_memory().unwrap();
        let linked = catalog.create_playlist("Local name").unwrap();
        catalog.set_meta(&source_key(&linked), "spotify:one").unwrap();
        let legacy = catalog.create_playlist("Café Mix").unwrap();
        let references = vec![
            PlaylistReference { id: "one".into(), name: "Renamed".into(), account_id: None },
            PlaylistReference { id: "two".into(), name: "Cafe Mix".into(), account_id: None },
            PlaylistReference { id: "three".into(), name: "New".into(), account_id: None },
        ];
        assert_eq!(playlist_actions(&catalog, "spotify", &references).unwrap(), [
            PlaylistAction::Refresh, PlaylistAction::Refresh, PlaylistAction::Download,
        ]);
        let duplicate = catalog.create_playlist("Cafe Mix").unwrap();
        assert_eq!(playlist_actions(&catalog, "spotify", &references).unwrap()[1], PlaylistAction::Ambiguous);
        catalog.delete_playlist(&duplicate).unwrap();
        catalog.delete_playlist(&legacy).unwrap();
        assert_eq!(playlist_actions(&catalog, "spotify", &references).unwrap()[1], PlaylistAction::Download);
        assert_eq!(playlist_actions(&catalog, "tidal", &references).unwrap()[0], PlaylistAction::Download);
    }

    #[test]
    fn liked_songs_match_the_account_and_migrate_older_sources() {
        let catalog = Catalog::in_memory().unwrap();
        let reference = |account: &str| PlaylistReference {
            id: crate::spotify::LIKED_SONGS_ID.into(), name: "Liked Songs".into(), account_id: Some(account.into()),
        };
        let source = |account: &str| format!("spotify:{}", crate::spotify::liked_songs_source_id(account));
        assert_eq!(playlist_actions(&catalog, "spotify", &[reference("first")]).unwrap(), [PlaylistAction::Download]);
        let id = catalog.create_playlist("Liked Songs").unwrap();
        catalog.set_meta(&source_key(&id), "spotify:liked-songs").unwrap();
        assert!(find_playlist(&catalog, &source("first"), "Liked Songs").unwrap().1);
        assert_eq!(playlist_actions(&catalog, "spotify", &[reference("first")]).unwrap(), [PlaylistAction::Refresh]);
        catalog.refresh_playlist_entries(&id, &[], &[], &[], Some("spotify:liked-songs"), &source("first")).unwrap();
        assert!(!find_playlist(&catalog, &source("first"), "Liked Songs").unwrap().1);
        assert_eq!(playlist_actions(&catalog, "spotify", &[reference("first"), reference("second")]).unwrap(), [
            PlaylistAction::Refresh, PlaylistAction::Download,
        ]);
        assert_ne!(source("first"), source("second"));
    }

    #[test]
    fn refresh_handles_ordering_and_an_empty_source() {
        let catalog = Catalog::in_memory().unwrap();
        add_song(&catalog, "one", "One");
        add_song(&catalog, "two", "Two");
        let waiting = PendingTrack::from_meta(&song("Waiting"), "tidal", "123");
        let original = vec!["one".into(), "two".into(), waiting.id.clone()];
        let id = catalog.create_imported_playlist("Mix", &original, &[waiting]).unwrap();
        let playlist = catalog.playlists().unwrap().remove(0);
        let link = Link {
            kind: Kind::Collection, id: "source".into(), name: "Mix".into(),
            tracks: vec![song("Two"), song("One"), song("Waiting")],
        };
        let (_, _, _, added, removed, reordered) =
            compare(&catalog, &playlist, &link, "tidal", &original).unwrap();
        assert!(added.is_empty() && removed.is_empty() && reordered);
        let changed = Link { tracks: vec![song("Two"), song("One"), song("New")], ..link.clone() };
        let (_, _, _, added, removed, reordered) =
            compare(&catalog, &playlist, &changed, "tidal", &original).unwrap();
        assert_eq!(added.len(), 1);
        assert_eq!(removed.len(), 1);
        assert!(reordered);
        let empty = Link { tracks: vec![], ..link };
        let (entries, pending, _, added, removed, _) =
            compare(&catalog, &playlist, &empty, "tidal", &original).unwrap();
        assert!(entries.is_empty() && pending.is_empty() && added.is_empty());
        assert_eq!(removed.len(), 3);
        catalog.refresh_playlist_entries(&id, &original, &entries, &pending, None, "tidal:source").unwrap();
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());
        assert!(catalog.track("one").unwrap().is_some());
    }
}
