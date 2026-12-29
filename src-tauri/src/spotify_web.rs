use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use futures::{stream, StreamExt};
use reqwest12::{Client, redirect::Policy};
use serde_json::{Value, json};
use spotapi::hash_finder::HashFinder;
use tauri::AppHandle;
use tokio::sync::OnceCell;

use crate::source::TrackMeta;
use crate::spotify::{SpotifyAccount, SpotifyPlaylist, SpotifyPlaylistSummary};

static HASHES: OnceCell<HashFinder> = OnceCell::const_new();
const PAGE_SIZE: usize = 100;

pub struct WebClient {
    http: Client,
    access_token: String,
    client_token: String,
    version: String,
    renewed_cookie: Option<String>,
}

fn renewed_cookie(headers: &reqwest12::header::HeaderMap, previous: Option<&str>) -> Option<String> {
    let previous = previous?;
    headers.get_all(reqwest12::header::SET_COOKIE).iter().filter_map(|header| {
        let cookie = cookie::Cookie::parse(header.to_str().ok()?).ok()?;
        let domain_matches = cookie.domain().is_none_or(|domain| {
            domain.eq_ignore_ascii_case("spotify.com") || domain.eq_ignore_ascii_case("open.spotify.com")
        });
        let path_matches = cookie.path().is_none_or(|path| {
            path == "/" || path == "/api" || path == "/api/token"
        });
        let not_expired = match cookie.max_age() {
            Some(age) => age.whole_seconds() > 0,
            None => cookie.expires_datetime().is_none_or(|expiry| {
                expiry.unix_timestamp() > (crate::source::now_ms() / 1000) as i64
            }),
        };
        (cookie.name() == "sp_dc" && !cookie.value().is_empty()
            && cookie.value() != previous && domain_matches && path_matches && not_expired)
            .then(|| cookie.value().to_string())
    }).last()
}

impl WebClient {
    pub async fn new(cookie: Option<&str>) -> Result<Self, String> {
        Self::build(cookie, None).await
    }

    pub async fn from_saved(app: &AppHandle, revision: u64, cookie: &str) -> Result<Self, String> {
        Self::build(Some(cookie), Some((app.clone(), revision))).await
    }

    pub fn renewed_cookie(&self) -> Option<&str> {
        self.renewed_cookie.as_deref()
    }

    async fn build(cookie: Option<&str>, saved: Option<(AppHandle, u64)>) -> Result<Self, String> {
        let http = Client::builder()
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
            .timeout(Duration::from_secs(20))
            .redirect(Policy::none())
            .build()
            .map_err(|_| "Could not prepare the Spotify connection.")?;
        let html = http.get("https://open.spotify.com").send().await
            .map_err(|_| "Could not reach the Spotify web player.")?
            .text().await.map_err(|_| "Could not read the Spotify web player.")?;
        let encoded = html.split_once("<script id=\"appServerConfig\" type=\"text/plain\">")
            .and_then(|(_, rest)| rest.split_once("</script>").map(|(value, _)| value))
            .ok_or("Spotify changed its web-player configuration.")?;
        let config = STANDARD.decode(encoded)
            .ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .ok_or("Could not read Spotify's web-player configuration.")?;
        let version = config["clientVersion"].as_str()
            .filter(|value| !value.is_empty())
            .ok_or("Spotify returned no web-player version.")?.to_string();
        let (totp, totp_version) = spotapi::auth::generate_totp(&http).await
            .map_err(|_| "Could not prepare Spotify web-player authorisation.")?;
        let mut request = http.get("https://open.spotify.com/api/token").query(&[
            ("reason", "init"),
            ("productType", "web-player"),
            ("totp", totp.as_str()),
            ("totpServer", totp.as_str()),
            ("totpVer", &totp_version.to_string()),
        ]);
        if let Some(cookie) = cookie {
            let value = reqwest12::header::HeaderValue::from_str(&format!("sp_dc={cookie}"))
                .map_err(|_| "The saved Spotify session is invalid. Sign in again.")?;
            request = request.header(reqwest12::header::COOKIE, value);
        }
        let response = request.send().await
            .map_err(|_| "Could not reach Spotify to start a session.")?;
        if !response.status().is_success() {
            return Err("Spotify could not start a web-player session.".to_string());
        }
        let renewed_cookie = renewed_cookie(response.headers(), cookie);
        let session: Value = response.json().await
            .map_err(|_| "Spotify returned an unreadable web-player session.")?;
        if cookie.is_some() && session["isAnonymous"].as_bool() != Some(false) {
            return Err("Your Spotify sign-in has expired. Sign in again.".to_string());
        }
        let access_token = session["accessToken"].as_str()
            .filter(|value| !value.is_empty())
            .ok_or("Spotify returned no web-player access token.")?.to_string();
        let client_id = session["clientId"].as_str()
            .filter(|value| !value.is_empty())
            .ok_or("Spotify returned no web-player client ID.")?;
        if let (Some((app, revision)), Some(previous), Some(renewed)) =
            (saved, cookie, renewed_cookie.as_ref())
        {
            let previous = previous.to_string();
            let renewed = renewed.clone();
            tauri::async_runtime::spawn_blocking(move || {
                crate::spotify_web_auth::save_renewed_cookie(&app, revision, &previous, &renewed)
            }).await.map_err(|_| "Could not save the renewed Spotify session.")??;
        }
        let response = http.post("https://clienttoken.spotify.com/v1/clienttoken")
            .header("accept", "application/json")
            .json(&json!({
                "client_data": {
                    "client_version": version,
                    "client_id": client_id,
                    "js_sdk_data": {
                        "device_brand": "unknown", "device_model": "unknown",
                        "os": "windows", "os_version": "NT 10.0",
                        "device_id": uuid::Uuid::new_v4().simple().to_string(),
                        "device_type": "computer"
                    }
                }
            }))
            .send().await.map_err(|_| "Could not reach Spotify for a client token.")?;
        if !response.status().is_success() {
            return Err("Spotify could not create a web-player client token.".to_string());
        }
        let body: Value = response.json().await
            .map_err(|_| "Spotify returned an unreadable client token.")?;
        let client_token = body["granted_token"]["token"].as_str()
            .filter(|value| !value.is_empty())
            .ok_or("Spotify returned no web-player client token.")?.to_string();
        Ok(Self { http, access_token, client_token, version, renewed_cookie })
    }

    async fn query(&self, operation: &str, variables: Value) -> Result<Value, String> {
        let hashes = HASHES.get_or_try_init(|| async {
            let mut finder = HashFinder::new();
            finder.get_sha256_hash(&self.http).await
                .map_err(|_| "Could not read Spotify's web-player queries.".to_string())?;
            Ok::<_, String>(finder)
        }).await?;
        let hash = hashes.part_hash(operation)
            .map_err(|_| format!("Spotify's web-player query {operation} is unavailable."))?;
        let response = self.http.post("https://api-partner.spotify.com/pathfinder/v1/query")
            .bearer_auth(&self.access_token)
            .header("client-token", &self.client_token)
            .header("spotify-app-version", &self.version)
            .header("app-platform", "WebPlayer")
            .header("content-length", "0")
            .query(&[
                ("operationName", operation.to_string()),
                ("variables", variables.to_string()),
                ("extensions", json!({"persistedQuery": {"version": 1, "sha256Hash": hash}}).to_string()),
            ])
            .send().await.map_err(|_| "Could not reach Spotify for metadata.")?;
        if !response.status().is_success() {
            return Err(format!("Spotify refused the metadata request ({}).", response.status().as_u16()));
        }
        let body: Value = response.json().await
            .map_err(|_| "Spotify returned unreadable metadata.")?;
        if body.get("errors").and_then(Value::as_array).is_some_and(|errors| !errors.is_empty()) {
            return Err("Spotify could not read this item. It may be private or unavailable; try signing in.".to_string());
        }
        Ok(body)
    }

    async fn playlist_page(&self, id: &str, offset: usize) -> Result<Value, String> {
        self.query("fetchPlaylist", json!({
            "uri": format!("spotify:playlist:{id}"), "offset": offset,
            "limit": PAGE_SIZE, "enableWatchFeedEntrypoint": false
        })).await
    }

    pub async fn playlist(&self, id: &str) -> Result<(String, Vec<TrackMeta>), String> {
        self.read_playlist(id, false).await
    }

    pub async fn playlist_for_refresh(&self, id: &str) -> Result<(String, Vec<TrackMeta>), String> {
        self.read_playlist(id, true).await
    }

    async fn read_playlist(&self, id: &str, strict: bool) -> Result<(String, Vec<TrackMeta>), String> {
        let mut offset = 0;
        let mut tracks = Vec::new();
        let mut name = String::new();
        let mut previous_total = None;
        loop {
            let body = self.playlist_page(id, offset).await?;
            let playlist = &body["data"]["playlistV2"];
            if name.is_empty() {
                name = playlist["name"].as_str().filter(|value| !value.is_empty())
                    .ok_or("Spotify could not find that playlist. Sign in if it is private.")?.to_string();
            }
            match append_playlist_page(&playlist["content"], offset, strict, &mut previous_total, &mut tracks)? {
                Some(next) => offset = next,
                None => return Ok((name, tracks)),
            }
        }
    }

    async fn liked_songs_page(&self, offset: usize) -> Result<Value, String> {
        self.query("fetchLibraryTracks", json!({
            "uri": crate::spotify::LIKED_SONGS_URI, "offset": offset, "limit": 50
        })).await
    }

    pub async fn liked_songs(&self) -> Result<Vec<TrackMeta>, String> {
        let mut offset = 0;
        let mut total = None;
        let mut tracks = Vec::new();
        loop {
            let body = self.liked_songs_page(offset).await?;
            match append_liked_songs_page(&body["data"]["me"]["library"]["tracks"], offset, &mut total, &mut tracks)? {
                Some(next) => offset = next,
                None => return Ok(tracks),
            }
        }
    }

    async fn playlist_summary(&self, id: &str) -> Result<PlaylistSummary, String> {
        let mut summary = PlaylistSummary::default();
        let mut offset = 0;
        loop {
            let body = self.playlist_page(id, offset).await?;
            match summary.append_page(&body["data"]["playlistV2"]["content"], offset, "itemV2")? {
                Some(next) => offset = next,
                None => return Ok(summary),
            }
        }
    }

    async fn liked_songs_summary(&self) -> Result<PlaylistSummary, String> {
        let mut summary = PlaylistSummary::default();
        let mut offset = 0;
        loop {
            let body = self.liked_songs_page(offset).await?;
            match summary.append_page(&body["data"]["me"]["library"]["tracks"], offset, "track")? {
                Some(next) => offset = next,
                None => return Ok(summary),
            }
        }
    }

    pub async fn track(&self, id: &str) -> Result<TrackMeta, String> {
        let body = self.query("getTrack", json!({"uri": format!("spotify:track:{id}")})).await?;
        normalise_track(&body["data"]["trackUnion"])
            .ok_or_else(|| "Spotify could not find that track or its metadata.".to_string())
    }

    pub async fn account_id(&self) -> Result<String, String> {
        let body = self.query("profileAttributes", json!({})).await?;
        profile_id(&body["data"]["me"]["profile"]).map(str::to_string)
    }

    pub async fn account(&self) -> Result<SpotifyAccount, String> {
        let body = self.query("profileAttributes", json!({})).await?;
        let profile = &body["data"]["me"]["profile"];
        let id = profile_id(profile)?.to_string();
        let name = profile["name"].as_str().filter(|value| !value.is_empty()).unwrap_or(&id).to_string();
        let avatar_url = profile_avatar(profile);
        let mut playlists = Vec::new();
        let mut offset = 0;
        loop {
            let body = self.query("libraryV3", json!({
                "filters": ["Playlists"], "order": null, "textFilter": "", "features": [],
                "limit": PAGE_SIZE, "offset": offset, "flatten": true, "expandedFolders": [],
                "folderUri": null, "includeFoldersWhenFlattening": false, "withCuration": false
            })).await?;
            let page = &body["data"]["me"]["libraryV3"];
            match append_library_page(page, offset, &mut playlists)? {
                Some(next) => offset = next,
                None => break,
            };
        }
        let ids = playlists.iter().map(|playlist| playlist.id.clone()).collect::<Vec<_>>();
        let playlist_summaries = stream::iter(ids.into_iter().enumerate())
            .map(|(index, id)| async move { (index, self.playlist_summary(&id).await) })
            .buffer_unordered(4).collect::<Vec<_>>();
        let (summaries, liked_songs) = futures::join!(playlist_summaries, self.liked_songs_summary());
        for (index, summary) in summaries {
            if let Ok(summary) = summary {
                playlists[index].tracks = summary.tracks;
                playlists[index].duration_ms = summary.duration_ms;
            }
        }
        let liked_songs = liked_songs.ok().map(|summary| SpotifyPlaylistSummary {
            tracks: summary.tracks,
            duration_ms: summary.duration_ms,
        });
        Ok(SpotifyAccount { id, name, avatar_url, liked_songs, playlists })
    }
}

fn profile_id(profile: &Value) -> Result<&str, String> {
    profile["username"].as_str().filter(|value| !value.is_empty())
        .ok_or_else(|| "Spotify returned no account name. Sign in again.".to_string())
}

fn append_playlist_page(
    page: &Value,
    offset: usize,
    strict: bool,
    previous_total: &mut Option<usize>,
    tracks: &mut Vec<TrackMeta>,
) -> Result<Option<usize>, String> {
    let items = page["items"].as_array().ok_or("Spotify returned an incomplete playlist.")?;
    let total = page["totalCount"].as_u64().and_then(|value| usize::try_from(value).ok())
        .ok_or("Spotify did not provide the playlist size.")?;
    if strict && previous_total.is_some_and(|previous| previous != total) {
        return Err("Spotify playlist changed while it was being read. Try again.".to_string());
    }
    *previous_total = Some(total);
    let next = offset.checked_add(items.len()).ok_or("Invalid Spotify playlist page.")?;
    if (strict && next > total) || (items.is_empty() && next < total) {
        return Err("Spotify returned an incomplete playlist. Try again.".to_string());
    }
    for item in items {
        let wrapper = &item["itemV2"];
        let data = &wrapper["data"];
        let uri = data["uri"].as_str()
            .or_else(|| if strict { wrapper["_uri"].as_str() } else { None })
            .unwrap_or_default();
        if uri.starts_with("spotify:track:") {
            tracks.push(normalise_track(data)
                .ok_or("Spotify returned incomplete track metadata. Try again.")?);
        } else if strict && !uri.starts_with("spotify:episode:") && !uri.starts_with("spotify:local:") {
            return Err("Spotify returned an unavailable playlist item. Try again later.".to_string());
        }
    }
    Ok((next < total).then_some(next))
}

fn append_liked_songs_page(
    page: &Value,
    offset: usize,
    previous_total: &mut Option<usize>,
    tracks: &mut Vec<TrackMeta>,
) -> Result<Option<usize>, String> {
    let items = page["items"].as_array().ok_or("Spotify returned incomplete liked songs.")?;
    let total = page["totalCount"].as_u64().and_then(|value| usize::try_from(value).ok())
        .ok_or("Spotify did not provide the liked songs count.")?;
    if previous_total.is_some_and(|previous| previous != total) {
        return Err("Spotify liked songs changed while they were being read. Try again.".to_string());
    }
    *previous_total = Some(total);
    let next = offset.checked_add(items.len()).ok_or("Invalid Spotify liked songs page.")?;
    if next > total || (items.is_empty() && next < total) {
        return Err("Spotify returned incomplete liked songs. Try again.".to_string());
    }
    for item in items {
        let wrapper = &item["track"];
        let data = &wrapper["data"];
        let uri = data["uri"].as_str().or_else(|| wrapper["_uri"].as_str()).unwrap_or_default();
        if uri.starts_with("spotify:local:") {
            continue;
        }
        if !uri.starts_with("spotify:track:") {
            return Err("Spotify returned incomplete liked song metadata. Try again.".to_string());
        }
        tracks.push(normalise_track(data)
            .ok_or("Spotify returned incomplete liked song metadata. Try again.")?);
    }
    Ok((next < total).then_some(next))
}

fn append_library_page(page: &Value, offset: usize, playlists: &mut Vec<SpotifyPlaylist>) -> Result<Option<usize>, String> {
    let items = page["items"].as_array().ok_or("Spotify returned an incomplete library.")?;
    let total = page["totalCount"].as_u64().ok_or("Spotify did not provide the library size.")? as usize;
    for item in items {
        let wrapper = &item["item"];
        let data = &wrapper["data"];
        let uri = data["uri"].as_str().or_else(|| wrapper["_uri"].as_str()).unwrap_or_default();
        let Some(id) = uri.strip_prefix("spotify:playlist:")
            .filter(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric())) else {
            continue;
        };
        playlists.push(SpotifyPlaylist {
            id: id.to_string(),
            name: data["name"].as_str().unwrap_or("Playlist").to_string(),
            owner: data["ownerV2"]["data"]["name"].as_str()
                .or_else(|| data["ownerV2"]["data"]["username"].as_str())
                .unwrap_or_default().to_string(),
            tracks: None,
            duration_ms: None,
        });
    }
    let next = offset + items.len();
    if next >= total {
        Ok(None)
    } else if items.is_empty() {
        Err("Spotify returned an incomplete library. Try again.".to_string())
    } else {
        Ok(Some(next))
    }
}

fn profile_avatar(profile: &Value) -> Option<String> {
    profile["avatar"]["sources"].as_array()?.iter()
        .filter_map(|source| source["url"].as_str())
        .find(|value| reqwest12::Url::parse(value).is_ok_and(|url| {
            url.scheme() == "https" && url.host_str().is_some()
                && url.username().is_empty() && url.password().is_none()
        }))
        .map(str::to_string)
}

struct PlaylistSummary {
    tracks: Option<u64>,
    duration_ms: Option<u64>,
    total: Option<usize>,
}

impl Default for PlaylistSummary {
    fn default() -> Self {
        Self { tracks: Some(0), duration_ms: Some(0), total: None }
    }
}

impl PlaylistSummary {
    fn append_page(&mut self, content: &Value, offset: usize, wrapper_key: &str) -> Result<Option<usize>, String> {
        let items = content["items"].as_array().ok_or("Spotify returned an incomplete playlist.")?;
        let total = content["totalCount"].as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .ok_or("Spotify did not provide the playlist size.")?;
        if self.total.is_some_and(|previous| previous != total) {
            return Err("Spotify playlist changed while it was being read.".to_string());
        }
        self.total = Some(total);
        let next = offset.checked_add(items.len()).ok_or("Invalid Spotify playlist page.")?;
        if next > total || (items.is_empty() && next < total) {
            return Err("Spotify returned an incomplete playlist.".to_string());
        }
        for item in items {
            let wrapper = &item[wrapper_key];
            let data = &wrapper["data"];
            let uri = data["uri"].as_str().or_else(|| wrapper["_uri"].as_str()).unwrap_or_default();
            if uri.starts_with("spotify:episode:") {
                continue;
            }
            if !uri.starts_with("spotify:track:") && !uri.starts_with("spotify:local:")
                && data["__typename"].as_str() != Some("Track") {
                self.tracks = None;
                self.duration_ms = None;
                continue;
            }
            self.tracks = self.tracks.and_then(|count| count.checked_add(1));
            let duration = data["trackDuration"]["totalMilliseconds"].as_u64()
                .or_else(|| data["duration"]["totalMilliseconds"].as_u64());
            self.duration_ms = self.duration_ms.zip(duration)
                .and_then(|(sum, duration)| sum.checked_add(duration));
        }
        Ok((next < total).then_some(next))
    }
}

fn normalise_track(track: &Value) -> Option<TrackMeta> {
    let title = track["name"].as_str()?.trim();
    let artists: Vec<String> = track["artists"]["items"].as_array()
        .or_else(|| track["firstArtist"]["items"].as_array())?.iter()
        .filter_map(|artist| artist["profile"]["name"].as_str().or_else(|| artist["name"].as_str()))
        .filter(|name| !name.is_empty()).map(str::to_string).collect();
    if title.is_empty() || artists.is_empty() {
        return None;
    }
    let album = &track["albumOfTrack"];
    let album_artist = album["artists"]["items"].as_array().into_iter().flatten()
        .filter_map(|artist| artist["profile"]["name"].as_str())
        .collect::<Vec<_>>().join(", ");
    Some(TrackMeta {
        title: title.to_string(),
        artists,
        album: album["name"].as_str().unwrap_or_default().to_string(),
        album_artist,
        release_date: album["date"]["isoString"].as_str().unwrap_or_default().to_string(),
        track_number: track["trackNumber"].as_u64().map(|value| value as u32),
        disc_number: track["discNumber"].as_u64().map(|value| value as u32),
        duration_ms: track["trackDuration"]["totalMilliseconds"].as_u64()
            .or_else(|| track["duration"]["totalMilliseconds"].as_u64()),
        cover_url: album["coverArt"]["sources"].as_array()
            .and_then(|sources| sources.first())
            .and_then(|source| source["url"].as_str()).map(str::to_string),
        ..TrackMeta::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_valid_replacement_session_cookies_are_used() {
        let mut headers = reqwest12::header::HeaderMap::new();
        headers.append(reqwest12::header::SET_COOKIE, "other=ignored; Path=/".parse().unwrap());
        headers.append(reqwest12::header::SET_COOKIE, "sp_dc=new; Domain=.spotify.com; Path=/; Max-Age=3600".parse().unwrap());
        assert_eq!(renewed_cookie(&headers, Some("old")).as_deref(), Some("new"));
        assert!(renewed_cookie(&headers, None).is_none());
        assert!(renewed_cookie(&headers, Some("new")).is_none());
        for value in [
            "sp_dc=; Path=/",
            "sp_dc=deleted; Max-Age=0",
            "sp_dc=expired; Expires=Wed, 21 Oct 2015 07:28:00 GMT",
            "sp_dc=wrong; Domain=example.com",
            "sp_dc=wrong; Path=/other",
        ] {
            let mut headers = reqwest12::header::HeaderMap::new();
            headers.append(reqwest12::header::SET_COOKIE, value.parse().unwrap());
            assert!(renewed_cookie(&headers, Some("old")).is_none());
        }
    }

    #[test]
    fn web_track_metadata_is_normalised() {
        let track = normalise_track(&json!({
            "name": "Song", "artists": {"items": [{"profile": {"name": "Artist"}}]},
            "trackDuration": {"totalMilliseconds": 123000},
            "albumOfTrack": {"name": "Album", "coverArt": {"sources": [{"url": "https://example.com/cover"}]}}
        })).unwrap();
        assert_eq!(track.title, "Song");
        assert_eq!(track.artists, ["Artist"]);
        assert_eq!(track.duration_ms, Some(123000));
        assert_eq!(track.cover_url.as_deref(), Some("https://example.com/cover"));
        assert!(normalise_track(&json!({"name": "No artist"})).is_none());
    }

    #[test]
    fn refresh_playlist_pages_reject_incomplete_and_changing_results() {
        let first = json!({"totalCount": 2, "items": [
            {"itemV2": {"_uri": "spotify:track:one", "data": {
                "name": "Song", "artists": {"items": [{"profile": {"name": "Artist"}}]}
            }}}
        ]});
        let last = json!({"totalCount": 2, "items": [{"itemV2": {"_uri": "spotify:episode:two"}}]});
        let mut total = None;
        let mut tracks = Vec::new();
        assert_eq!(append_playlist_page(&first, 0, true, &mut total, &mut tracks).unwrap(), Some(1));
        assert_eq!(append_playlist_page(&last, 1, true, &mut total, &mut tracks).unwrap(), None);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].title, "Song");
        assert!(append_playlist_page(&json!({"totalCount": 3, "items": []}), 1, true, &mut total, &mut tracks).is_err());
        assert!(append_playlist_page(&json!({"totalCount": 2, "items": []}), 1, true, &mut total, &mut tracks).is_err());
        assert!(append_playlist_page(&json!({"totalCount": 1, "items": [{}]}), 0, true, &mut None, &mut Vec::new()).is_err());
        assert!(append_playlist_page(&json!({"totalCount": 0, "items": [{}]}), 0, true, &mut None, &mut Vec::new()).is_err());
        assert_eq!(append_playlist_page(&json!({"totalCount": 0, "items": []}), 0, true, &mut None, &mut Vec::new()).unwrap(), None);

        let mut imported = Vec::new();
        append_playlist_page(&first, 0, false, &mut None, &mut imported).unwrap();
        assert!(imported.is_empty());
    }

    #[test]
    fn account_library_pages_keep_playlists_and_detect_missing_pages() {
        let mut playlists = Vec::new();
        let page = json!({"totalCount": 3, "items": [
            {"item": {"_uri": "spotify:collection:tracks"}},
            {"item": {"data": {"uri": "spotify:playlist:abc123", "name": "Private",
                "ownerV2": {"data": {"name": "Listener"}}}}}
        ]});
        assert_eq!(append_library_page(&page, 0, &mut playlists).unwrap(), Some(2));
        let last = json!({"totalCount": 3, "items": [
            {"item": {"_uri": "spotify:playlist:def456", "data": {"name": "Followed"}}}
        ]});
        assert_eq!(append_library_page(&last, 2, &mut playlists).unwrap(), None);
        assert_eq!(playlists.len(), 2);
        assert_eq!(playlists[0].id, "abc123");
        assert_eq!(playlists[0].owner, "Listener");
        assert_eq!(playlists[1].id, "def456");
        assert!(append_library_page(&json!({"totalCount": 4, "items": []}), 3, &mut playlists).is_err());
    }

    #[test]
    fn liked_song_pages_are_normalised_and_incomplete_pages_are_rejected() {
        let mut tracks = Vec::new();
        let mut total = None;
        let first = json!({"totalCount": 2, "items": [
            {"track": {"_uri": "spotify:track:one", "data": {
                "name": "Song", "artists": {"items": [{"profile": {"name": "Artist"}}]},
                "duration": {"totalMilliseconds": 123000},
                "albumOfTrack": {"name": "Album", "coverArt": {"sources": [{"url": "https://example.com/cover"}]}}
            }}}
        ]});
        let last = json!({"totalCount": 2, "items": [
            {"track": {"_uri": "spotify:track:two", "data": {
                "name": "Another", "artists": {"items": [{"profile": {"name": "Artist"}}]}
            }}}
        ]});
        assert_eq!(append_liked_songs_page(&first, 0, &mut total, &mut tracks).unwrap(), Some(1));
        assert_eq!(append_liked_songs_page(&last, 1, &mut total, &mut tracks).unwrap(), None);
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].title, "Song");
        assert_eq!(tracks[0].duration_ms, Some(123000));
        assert_eq!(tracks[0].cover_url.as_deref(), Some("https://example.com/cover"));
        assert!(append_liked_songs_page(&json!({"totalCount": 2, "items": []}), 1, &mut total, &mut tracks).is_err());
        assert!(append_liked_songs_page(&json!({"totalCount": 3, "items": []}), 1, &mut total, &mut tracks).is_err());
        assert_eq!(append_liked_songs_page(&json!({"totalCount": 0, "items": []}), 0, &mut None, &mut Vec::new()).unwrap(), None);
        let local = json!({"totalCount": 1, "items": [{"track": {"_uri": "spotify:local:one"}}]});
        assert_eq!(append_liked_songs_page(&local, 0, &mut None, &mut Vec::new()).unwrap(), None);
        let missing = json!({"totalCount": 1, "items": [{"track": {"_uri": "spotify:track:one", "data": {}}}]});
        assert!(append_liked_songs_page(&missing, 0, &mut None, &mut Vec::new()).is_err());
    }

    #[test]
    fn profile_artwork_and_playlist_summaries_are_read_safely() {
        let profile = json!({"avatar": {"sources": [
            {"url": "http://example.com/unsafe"}, {"url": "https://example.com/avatar"}
        ]}});
        assert_eq!(profile_avatar(&profile).as_deref(), Some("https://example.com/avatar"));
        assert!(profile_avatar(&json!({})).is_none());

        let mut summary = PlaylistSummary::default();
        let first = json!({"totalCount": 3, "items": [
            {"itemV2": {"data": {"uri": "spotify:track:one", "trackDuration": {"totalMilliseconds": 120000}}}},
            {"itemV2": {"data": {"uri": "spotify:episode:two"}}}
        ]});
        let last = json!({"totalCount": 3, "items": [
            {"itemV2": {"data": {"uri": "spotify:track:three", "duration": {"totalMilliseconds": 60000}}}}
        ]});
        assert_eq!(summary.append_page(&first, 0, "itemV2").unwrap(), Some(2));
        assert_eq!(summary.append_page(&last, 2, "itemV2").unwrap(), None);
        assert_eq!((summary.tracks, summary.duration_ms), (Some(2), Some(180000)));

        let mut missing = PlaylistSummary::default();
        missing.append_page(&json!({"totalCount": 1, "items": [
            {"itemV2": {"data": {"uri": "spotify:track:one"}}}
        ]}), 0, "itemV2").unwrap();
        assert_eq!((missing.tracks, missing.duration_ms), (Some(1), None));
        assert!(PlaylistSummary::default().append_page(&json!({"totalCount": 1, "items": []}), 0, "itemV2").is_err());
        let mut empty = PlaylistSummary::default();
        assert_eq!(empty.append_page(&json!({"totalCount": 0, "items": []}), 0, "itemV2").unwrap(), None);
        assert_eq!((empty.tracks, empty.duration_ms), (Some(0), Some(0)));
        let mut unknown = PlaylistSummary::default();
        unknown.append_page(&json!({"totalCount": 1, "items": [{}]}), 0, "itemV2").unwrap();
        assert_eq!((unknown.tracks, unknown.duration_ms), (None, None));
    }

    #[test]
    fn liked_songs_summary_uses_library_track_pages() {
        let first = json!({"totalCount": 3, "items": [
            {"track": {"_uri": "spotify:track:one", "data": {"duration": {"totalMilliseconds": 120000}}}},
            {"track": {"_uri": "spotify:local:two", "data": {"trackDuration": {"totalMilliseconds": 60000}}}}
        ]});
        let last = json!({"totalCount": 3, "items": [
            {"track": {"data": {"uri": "spotify:track:three", "duration": {"totalMilliseconds": 30000}}}}
        ]});
        let mut summary = PlaylistSummary::default();
        assert_eq!(summary.append_page(&first, 0, "track").unwrap(), Some(2));
        assert_eq!(summary.append_page(&last, 2, "track").unwrap(), None);
        assert_eq!((summary.tracks, summary.duration_ms), (Some(3), Some(210000)));

        let mut missing_duration = PlaylistSummary::default();
        missing_duration.append_page(&json!({"totalCount": 1, "items": [
            {"track": {"_uri": "spotify:track:one"}}
        ]}), 0, "track").unwrap();
        assert_eq!((missing_duration.tracks, missing_duration.duration_ms), (Some(1), None));
    }

    #[test]
    #[ignore = "requires network access"]
    fn public_playlist_and_track_work_without_credentials() {
        tauri::async_runtime::block_on(async {
            let client = WebClient::new(None).await.unwrap();
            let (_, tracks) = client.playlist("37i9dQZF1DX6ujZpAN0v9r").await.unwrap();
            assert!(tracks.len() > PAGE_SIZE);
            let summary = client.playlist_summary("37i9dQZF1DX6ujZpAN0v9r").await.unwrap();
            assert_eq!(summary.tracks, Some(tracks.len() as u64));
            assert!(summary.duration_ms.is_some_and(|duration| duration > 0));
            let track = client.track("4cOdK2wGLETKBW3PvgPWqT").await.unwrap();
            assert!(!track.title.is_empty());
        });
    }
}
