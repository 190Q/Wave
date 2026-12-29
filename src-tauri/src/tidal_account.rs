use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::import_source::{Kind, Link};
use crate::source::TrackMeta;
use crate::tidal::Skipped;
use crate::tidal_auth::{self, Session};
use crate::tidal_download;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    id: String,
    name: String,
    playlists: Vec<Playlist>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Playlist {
    id: String,
    name: String,
    owner: String,
    tracks: Option<u64>,
    duration_ms: Option<u64>,
}

fn pages(mut get: impl FnMut(usize) -> Result<Value, String>) -> Result<Vec<Value>, String> {
    let mut offset = 0usize;
    let mut result = Vec::new();
    let mut previous_total = None;
    loop {
        let page = get(offset)?;
        let items = page["items"].as_array().ok_or("Tidal returned an incomplete list.")?;
        let total = page["totalNumberOfItems"].as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .ok_or("Tidal did not provide the list size.")?;
        if previous_total.is_some_and(|previous| previous != total) {
            return Err("The Tidal list changed while it was being read. Try again.".to_string());
        }
        previous_total = Some(total);
        let next = offset.checked_add(items.len()).ok_or("Tidal returned an invalid list.")?;
        if next > total || (items.is_empty() && next < total) {
            return Err("Tidal returned an incomplete list. Try again.".to_string());
        }
        result.extend(items.iter().cloned());
        if next >= total {
            return Ok(result);
        }
        offset = next;
    }
}

fn account_with(mut get: impl FnMut(&str, &[(&str, &str)]) -> Result<Value, String>) -> Result<Account, String> {
    let session = get("/sessions", &[])?;
    let id = session["userId"].as_u64().filter(|id| *id > 0)
        .ok_or("Tidal returned no account ID. Sign in again.")?.to_string();
    let profile = get(&format!("/users/{id}"), &[]).unwrap_or(Value::Null);
    let name = ["nickname", "username", "firstName"].into_iter()
        .find_map(|key| profile[key].as_str().filter(|value| !value.trim().is_empty()))
        .unwrap_or("Tidal account").to_string();
    let path = format!("/users/{id}/playlistsAndFavoritePlaylists");
    let items = pages(|offset| get(&path, &[("limit", "50"), ("offset", &offset.to_string())]))?;
    let mut playlists = Vec::new();
    for item in items {
        let playlist = &item["playlist"];
        let playlist_id = playlist["uuid"].as_str()
            .filter(|id| valid_id(id)).ok_or("Tidal returned a playlist without a valid ID.")?;
        let title = playlist["title"].as_str().filter(|title| !title.trim().is_empty())
            .ok_or("Tidal returned a playlist without a name.")?;
        let owner = playlist["creator"]["name"].as_str().unwrap_or_else(|| {
            if playlist["creator"]["id"].as_u64().is_some_and(|owner| owner.to_string() == id) {
                "You"
            } else {
                ""
            }
        });
        let duration_ms = (playlist["numberOfVideos"].as_u64() == Some(0))
            .then(|| playlist["duration"].as_u64().and_then(|value| value.checked_mul(1000)))
            .flatten();
        playlists.push(Playlist {
            id: playlist_id.to_string(),
            name: title.to_string(),
            owner: owner.to_string(),
            tracks: playlist["numberOfTracks"].as_u64(),
            duration_ms,
        });
    }
    Ok(Account { id, name, playlists })
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn track(item: &Value) -> Result<TrackMeta, String> {
    let id = item["id"].as_u64().filter(|id| *id > 0).ok_or("Tidal returned a track without an ID.")?;
    let title = item["title"].as_str().filter(|title| !title.trim().is_empty())
        .ok_or("Tidal returned a track without a title.")?;
    let version = item["version"].as_str().unwrap_or_default().trim();
    let title = if version.is_empty() || title.to_lowercase().contains(&version.to_lowercase()) {
        title.to_string()
    } else {
        format!("{title} ({version})")
    };
    let artists: Vec<String> = item["artists"].as_array().into_iter().flatten()
        .filter_map(|artist| artist["name"].as_str())
        .filter(|name| !name.trim().is_empty()).map(str::to_string).collect();
    let artists = if artists.is_empty() {
        item["artist"]["name"].as_str().filter(|name| !name.trim().is_empty())
            .map(|name| vec![name.to_string()]).unwrap_or_default()
    } else {
        artists
    };
    if artists.is_empty() {
        return Err("Tidal returned a track without an artist.".to_string());
    }
    let album = &item["album"];
    let cover_url = album["cover"].as_str().filter(|id| valid_id(id))
        .map(|id| format!("https://resources.tidal.com/images/{}/640x640.jpg", id.replace('-', "/")));
    Ok(TrackMeta {
        title,
        artists,
        album: album["title"].as_str().unwrap_or_default().to_string(),
        album_artist: album["artist"]["name"].as_str().unwrap_or_default().to_string(),
        release_date: album["releaseDate"].as_str().unwrap_or_default().to_string(),
        track_number: item["trackNumber"].as_u64().and_then(|value| u32::try_from(value).ok()),
        disc_number: item["volumeNumber"].as_u64().and_then(|value| u32::try_from(value).ok()),
        track_total: album["numberOfTracks"].as_u64().and_then(|value| u32::try_from(value).ok()),
        isrc: item["isrc"].as_str().unwrap_or_default().to_string(),
        duration_ms: item["duration"].as_u64().and_then(|value| value.checked_mul(1000)),
        cover_url,
        tidal_id: Some(id.to_string()),
        ..TrackMeta::default()
    })
}

fn playlist_with(id: &str, allow_empty: bool, mut get: impl FnMut(&str, &[(&str, &str)]) -> Result<Value, String>) -> Result<(Link, Skipped), String> {
    if !valid_id(id) {
        return Err("That Tidal playlist has an invalid ID.".to_string());
    }
    let path = format!("/playlists/{id}");
    let info = get(&path, &[])?;
    let name = info["title"].as_str().filter(|name| !name.trim().is_empty())
        .ok_or("Tidal returned a playlist without a name.")?.to_string();
    let items = pages(|offset| get(&format!("{path}/items"), &[("limit", "100"), ("offset", &offset.to_string())]))?;
    let mut tracks = Vec::new();
    let mut skipped = Skipped::default();
    for item in items {
        if item["type"].as_str().is_some_and(|kind| kind.eq_ignore_ascii_case("track")) {
            match track(&item["item"]) {
                Ok(track) => tracks.push(track),
                Err(_) => skipped.unavailable += 1,
            }
        } else if item["type"].as_str().is_some_and(|kind| kind.eq_ignore_ascii_case("video")) || !allow_empty {
            skipped.non_track += 1;
        } else {
            skipped.unavailable += 1;
        }
    }
    if tracks.is_empty() && !allow_empty {
        return Err("That Tidal playlist has no tracks available to import.".to_string());
    }
    Ok((Link { kind: Kind::Collection, id: id.to_string(), name, tracks }, skipped))
}

pub(crate) fn playlist(session: &Session, id: &str) -> Result<(Link, Skipped), String> {
    playlist_with(id, false, |path, params| tidal_download::get(session, path, params))
}

pub(crate) fn playlist_for_refresh(session: &Session, id: &str) -> Result<Link, String> {
    let (link, skipped) = playlist_with(id, true, |path, params| tidal_download::get(session, path, params))?;
    if skipped.unavailable > 0 {
        return Err("Tidal returned unavailable playlist songs. Try again later.".to_string());
    }
    Ok(link)
}

#[tauri::command]
pub async fn tidal_account(app: AppHandle) -> Result<Account, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let session = tidal_auth::session(&app)?;
        account_with(|path, params| tidal_download::get(&session, path, params))
    }).await.map_err(|_| "Could not load the Tidal account.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn account_includes_private_and_saved_playlists_across_pages() {
        let account = account_with(|path, params| match path {
            "/sessions" => Ok(json!({"userId": 42})),
            "/users/42" => Ok(json!({"username": "Listener"})),
            "/users/42/playlistsAndFavoritePlaylists" => {
                let offset = params.iter().find(|(key, _)| *key == "offset").unwrap().1;
                let playlist = if offset == "0" {
                    json!({"uuid": "private-1", "title": "Private", "creator": {"id": 42},
                        "numberOfTracks": 2, "numberOfVideos": 0, "duration": 300})
                } else {
                    json!({"uuid": "saved-2", "title": "Saved", "creator": {"name": "Artist"},
                        "numberOfTracks": 4, "numberOfVideos": 1, "duration": 600})
                };
                Ok(json!({"totalNumberOfItems": 2, "items": [{"playlist": playlist}]}))
            }
            _ => panic!("unexpected path {path}"),
        }).unwrap();
        assert_eq!(account.name, "Listener");
        assert_eq!(account.playlists.len(), 2);
        assert_eq!(account.playlists[0].owner, "You");
        assert_eq!(account.playlists[0].duration_ms, Some(300_000));
        assert_eq!(account.playlists[1].id, "saved-2");
        assert_eq!(account.playlists[1].duration_ms, None);
        assert!(pages(|_| Ok(json!({"totalNumberOfItems": 1, "items": []}))).is_err());
        assert!(pages(|offset| Ok(if offset == 0 {
            json!({"totalNumberOfItems": 2, "items": [1]})
        } else {
            json!({"totalNumberOfItems": 1, "items": []})
        })).is_err());
    }

    #[test]
    fn playlist_preserves_order_and_duplicates_and_skips_videos() {
        let song = json!({"type": "track", "item": {
            "id": 123, "title": "Song", "version": "Live", "artists": [{"name": "Artist"}],
            "album": {"title": "Album", "cover": "abc-def"},
            "duration": 180, "trackNumber": 2, "isrc": "GB123"
        }});
        let (link, skipped) = playlist_with("private-1", false, |path, params| {
            if path == "/playlists/private-1" {
                return Ok(json!({"title": "Private"}));
            }
            assert_eq!(path, "/playlists/private-1/items");
            let offset = params.iter().find(|(key, _)| *key == "offset").unwrap().1;
            Ok(if offset == "0" {
                json!({"totalNumberOfItems": 4, "items": [song, {"type": "video"}]})
            } else {
                json!({"totalNumberOfItems": 4, "items": [song, {"type": "track", "item": null}]})
            })
        }).unwrap();
        assert_eq!(link.name, "Private");
        assert_eq!(link.tracks.len(), 2);
        assert_eq!(skipped.non_track, 1);
        assert_eq!(skipped.unavailable, 1);
        assert_eq!(link.tracks[0].title, "Song (Live)");
        assert_eq!(link.tracks[0].tidal_id.as_deref(), Some("123"));
        assert_eq!(link.tracks[0].duration_ms, Some(180_000));
        assert_eq!(link.tracks[0].cover_url.as_deref(), Some("https://resources.tidal.com/images/abc/def/640x640.jpg"));
        assert!(playlist_with("../bad", false, |_, _| panic!("invalid IDs must not be requested")).is_err());
    }

    #[test]
    fn refresh_can_read_empty_playlists_but_marks_unknown_items_unavailable() {
        let (empty, skipped) = playlist_with("private-1", true, |path, _| {
            Ok(if path == "/playlists/private-1" { json!({"title": "Empty"}) }
                else { json!({"totalNumberOfItems": 0, "items": []}) })
        }).unwrap();
        assert!(empty.tracks.is_empty());
        assert_eq!(skipped.unavailable, 0);
        let (_, skipped) = playlist_with("private-1", true, |path, _| {
            Ok(if path == "/playlists/private-1" { json!({"title": "Private"}) }
                else { json!({"totalNumberOfItems": 1, "items": [{}]}) })
        }).unwrap();
        assert_eq!(skipped.unavailable, 1);
    }
}
