use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use reqwest::Url;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::import::ImportOutcome;
#[cfg(any(desktop, target_os = "android"))]
use crate::import_source::Service;
use crate::import_source::{self, ImportPlan, Kind, Link};
#[cfg(any(desktop, target_os = "android"))]
use crate::progress::Output;
use crate::progress::Reporter;
use crate::source::{Env, TrackMeta, client_builder, env_path, read_env, retry_after, wait_phrase};
use crate::tools;

const API: &str = "https://openapi.tidal.com/v2/";
const TOKEN_URL: &str = "https://auth.tidal.com/v1/oauth2/token";
const TRACK_INCLUDES: &str = "artists,albums,albums.artists,albums.coverArt";
const BATCH: usize = 20;

pub(crate) fn client() -> Result<&'static reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            client_builder()
                .redirect(reqwest::redirect::Policy::none())
                .user_agent("Wave/0.1")
                .build()
                .map_err(|error| format!("Could not set up the Tidal connection: {error}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RefKind {
    Track,
    Album,
    Playlist,
    AccountPlaylist,
}

#[derive(Debug)]
struct Reference {
    kind: RefKind,
    id: String,
}

#[derive(Debug, Default)]
pub(crate) struct Skipped {
    pub(crate) non_track: usize,
    pub(crate) unavailable: usize,
}

fn reference(input: &str) -> Result<Reference, String> {
    let input = input.trim();
    let parts: Vec<String> = if let Some(uri) = input.strip_prefix("tidal:") {
        if uri.starts_with("//") {
            let url = Url::parse(input).map_err(|_| "Could not read that Tidal link.")?;
            std::iter::once(url.host_str().unwrap_or_default().to_string())
                .chain(
                    url.path_segments()
                        .into_iter()
                        .flatten()
                        .map(str::to_string),
                )
                .collect()
        } else {
            uri.split(':').map(str::to_string).collect()
        }
    } else {
        let url = Url::parse(input).map_err(|_| "Could not read that Tidal link.")?;
        if url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || !matches!(
                url.host_str(),
                Some(
                    "tidal.com"
                        | "www.tidal.com"
                        | "listen.tidal.com"
                        | "desktop.tidal.com"
                        | "embed.tidal.com"
                )
            )
        {
            return Err("Paste a Tidal track, album or playlist link.".to_string());
        }
        url.path_segments()
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
            .map(str::to_string)
            .collect()
    };
    let parts: Vec<&str> = parts
        .iter()
        .map(String::as_str)
        .filter(|part| !part.is_empty())
        .collect();
    let parts = match parts.as_slice() {
        ["browse" | "share", rest @ ..] => rest,
        rest => rest,
    };
    let [kind, id] = parts else {
        return Err("Paste a Tidal track, album or playlist link.".to_string());
    };
    let kind = match *kind {
        "track" | "tracks" => RefKind::Track,
        "album" | "albums" => RefKind::Album,
        "playlist" | "playlists" => RefKind::Playlist,
        "account-playlist" if input.starts_with("tidal:account-playlist:") => RefKind::AccountPlaylist,
        _ => return Err("Tidal links must point to a track, album or playlist.".to_string()),
    };
    if id.is_empty()
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("That Tidal link has an invalid ID.".to_string());
    }
    Ok(Reference {
        kind,
        id: (*id).to_string(),
    })
}

pub(crate) fn track_id_from_link(input: &str) -> Option<String> {
    let reference = reference(input).ok()?;
    (reference.kind == RefKind::Track).then_some(reference.id)
}

pub(crate) fn track_link(id: &str) -> Option<String> {
    let id = id.parse::<u64>().ok().filter(|id| *id > 0)?;
    Some(format!("https://tidal.com/browse/track/{id}"))
}

fn country(env: &Env) -> Result<String, String> {
    let value = env.tidal_country_code.trim();
    if value.is_empty() {
        return Ok("US".to_string());
    }
    if value.len() != 2 || !value.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        return Err("TIDAL_COUNTRY_CODE must be a two-letter country code.".to_string());
    }
    Ok(value.to_ascii_uppercase())
}

fn token(env: &Env) -> Result<String, String> {
    if !env.tidal_complete() {
        return Err("Add TIDAL_CLIENT_ID and TIDAL_CLIENT_SECRET to the config .env.".to_string());
    }
    let response = client()?
        .post(TOKEN_URL)
        .timeout(std::time::Duration::from_secs(15))
        .basic_auth(
            env.tidal_client_id.trim(),
            Some(env.tidal_client_secret.trim()),
        )
        .form(&[("grant_type", "client_credentials")])
        .send()
        .map_err(|error| format!("Could not reach Tidal: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(match status.as_u16() {
            400 | 401 | 403 => format!(
                "Tidal refused the developer credentials ({}).",
                status.as_u16()
            ),
            429 => limited(retry_after(&response)),
            code => format!("Tidal could not issue an access token ({code})."),
        });
    }
    response
        .json::<Value>()
        .ok()
        .and_then(|body| body["access_token"].as_str().map(str::to_string))
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Tidal returned no access token.".to_string())
}

fn check_setup(env: &Env, authenticate: impl FnOnce(&Env) -> Result<(), String>) -> Result<(), String> {
    if !env.tidal_complete() {
        return Err("Add TIDAL_CLIENT_ID and TIDAL_CLIENT_SECRET to the config .env.".to_string());
    }
    country(env)?;
    authenticate(env)
}

fn limited(retry: Option<u64>) -> String {
    let wait = retry
        .map(wait_phrase)
        .unwrap_or_else(|| "in a few minutes".to_string());
    format!("Tidal is limiting requests. Try again {wait}.")
}

fn retry_wait(attempt: u32, retry: Option<u64>) -> Option<u64> {
    if attempt >= 3 {
        return None;
    }
    let seconds = retry.unwrap_or(1 << attempt).max(1);
    (seconds <= 30).then_some(seconds)
}

struct Catalogue {
    token: String,
    country: String,
}

impl Catalogue {
    fn url(&self, path: &str) -> Result<Url, String> {
        let mut url = Url::parse(API)
            .unwrap()
            .join(path)
            .map_err(|_| "Invalid Tidal API path.")?;
        url.query_pairs_mut()
            .append_pair("countryCode", &self.country);
        Ok(url)
    }

    fn get(&self, url: &Url) -> Result<Value, String> {
        if url.scheme() != "https"
            || url.host_str() != Some("openapi.tidal.com")
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
            || !url.path().starts_with("/v2/")
        {
            return Err("Tidal returned an invalid pagination link.".to_string());
        }
        let mut attempt = 0;
        loop {
            let response = client()?
                .get(url.clone())
                .bearer_auth(&self.token)
                .header(reqwest::header::ACCEPT, "application/vnd.api+json")
                .send()
                .map_err(|error| format!("Could not reach Tidal: {error}"))?;
            let status = response.status();
            if status.as_u16() == 429 {
                let retry = retry_after(&response);
                if let Some(seconds) = retry_wait(attempt, retry) {
                    std::thread::sleep(std::time::Duration::from_secs(seconds));
                    attempt += 1;
                    continue;
                }
                return Err(limited(retry));
            }
            if !status.is_success() {
                return Err(match status.as_u16() {
                    401 | 403 => "Tidal did not grant access to this content. Check the developer app's access and make sure the playlist is public.".to_string(),
                    404 => "Tidal could not find this content in the selected country, or it is not public.".to_string(),
                    code => format!("Tidal could not read this link ({code})."),
                });
            }
            return response
                .json()
                .map_err(|_| "Tidal returned an unreadable response.".to_string());
        }
    }
}

fn next_url(current: &Url, page: &Value) -> Result<Option<Url>, String> {
    let next = &page["links"]["next"];
    let link = next.as_str().or_else(|| next["href"].as_str());
    link.filter(|value| !value.is_empty())
        .map(|value| {
            let mut url = current
                .join(value)
                .map_err(|_| "Tidal returned an invalid pagination link.".to_string())?;
            if url.origin() == current.origin()
                && current.path().strip_prefix("/v2") == Some(url.path())
            {
                url.set_path(current.path());
            }
            if url.origin() == current.origin() && url.path() == current.path() {
                for key in ["countryCode", "filter[id]", "include"] {
                    if !url.query_pairs().any(|(name, _)| name == key) {
                        if let Some((_, value)) =
                            current.query_pairs().find(|(name, _)| name == key)
                        {
                            url.query_pairs_mut().append_pair(key, &value);
                        }
                    }
                }
            }
            Ok(url)
        })
        .transpose()
}

fn pages(
    first: Url,
    mut get: impl FnMut(&Url) -> Result<Value, String>,
) -> Result<Vec<Value>, String> {
    let mut current = Some(first);
    let mut seen = HashSet::new();
    let mut found = Vec::new();
    while let Some(url) = current {
        if !seen.insert(url.to_string()) {
            return Err("Tidal returned a repeated pagination link.".to_string());
        }
        let page = get(&url)?;
        current = next_url(&url, &page)?;
        found.push(page);
    }
    Ok(found)
}

fn resources<'a>(page: &'a Value) -> HashMap<(&'a str, &'a str), &'a Value> {
    page["included"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(page["data"].as_array().into_iter().flatten())
        .filter_map(|item| Some(((item["type"].as_str()?, item["id"].as_str()?), item)))
        .collect()
}

fn related<'a>(item: &Value, name: &str, all: &HashMap<(&str, &str), &'a Value>) -> Vec<&'a Value> {
    let data = &item["relationships"][name]["data"];
    data.as_array()
        .into_iter()
        .flatten()
        .filter_map(|link| {
            all.get(&(link["type"].as_str()?, link["id"].as_str()?))
                .copied()
        })
        .collect()
}

fn text(value: &Value, key: &str) -> String {
    value["attributes"][key]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn title(value: &Value) -> String {
    let title = text(value, "title");
    let version = text(value, "version");
    if title.is_empty()
        || version.is_empty()
        || title.to_lowercase().contains(&version.to_lowercase())
    {
        title
    } else {
        format!("{title} ({version})")
    }
}

fn album_artist(album: &Value, all: &HashMap<(&str, &str), &Value>) -> String {
    related(album, "artists", all)
        .iter()
        .map(|artist| text(artist, "name"))
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

fn album_cover(album: &Value, all: &HashMap<(&str, &str), &Value>) -> Option<String> {
    related(album, "coverArt", all)
        .into_iter()
        .next()
        .and_then(|art| art["attributes"]["files"].as_array())
        .and_then(|files| {
            files
                .iter()
                .filter(|file| file["href"].as_str().is_some())
                .max_by_key(|file| file["meta"]["width"].as_u64().unwrap_or(0))
        })
        .and_then(|file| file["href"].as_str())
        .map(str::to_string)
}

fn duration(value: &str) -> Option<u64> {
    let mut rest = value.strip_prefix("PT")?;
    let mut seconds = 0.0;
    while !rest.is_empty() {
        let end = rest.find(|character: char| character.is_ascii_alphabetic())?;
        let amount: f64 = rest[..end].parse().ok()?;
        seconds += amount
            * match &rest[end..end + 1] {
                "H" => 3600.0,
                "M" => 60.0,
                "S" => 1.0,
                _ => return None,
            };
        rest = &rest[end + 1..];
    }
    (seconds.is_finite() && seconds > 0.0).then_some((seconds * 1000.0).round() as u64)
}

fn track(
    item: &Value,
    all: &HashMap<(&str, &str), &Value>,
    position: &Value,
) -> Result<TrackMeta, String> {
    let track_title = title(item);
    let artists: Vec<String> = related(item, "artists", all)
        .iter()
        .map(|artist| text(artist, "name"))
        .filter(|name| !name.is_empty())
        .collect();
    if track_title.is_empty() || artists.is_empty() {
        return Err("Tidal returned a track without its title or artists.".to_string());
    }
    let album = related(item, "albums", all).into_iter().next();
    Ok(TrackMeta {
        title: track_title,
        artists,
        album: album.map(title).unwrap_or_default(),
        album_artist: album
            .map(|album| album_artist(album, all))
            .unwrap_or_default(),
        release_date: album
            .map(|album| text(album, "releaseDate"))
            .unwrap_or_default(),
        track_number: position["trackNumber"]
            .as_u64()
            .and_then(|number| u32::try_from(number).ok()),
        disc_number: position["volumeNumber"]
            .as_u64()
            .and_then(|number| u32::try_from(number).ok()),
        track_total: album
            .and_then(|album| album["attributes"]["numberOfItems"].as_u64())
            .and_then(|number| u32::try_from(number).ok()),
        isrc: text(item, "isrc"),
        duration_ms: item["attributes"]["duration"].as_str().and_then(duration),
        cover_url: album.and_then(|album| album_cover(album, all)),
        tidal_id: item["id"].as_str().map(str::to_string),
        ..TrackMeta::default()
    })
}

fn resolve_with(
    reference: &Reference,
    api: &Catalogue,
    mut get: impl FnMut(&Url) -> Result<Value, String>,
) -> Result<(Link, Skipped), String> {
    let group = match reference.kind {
        RefKind::Track => "tracks",
        RefKind::Album => "albums",
        RefKind::Playlist => "playlists",
        RefKind::AccountPlaylist => return Err("Use the Tidal subscriber account to read this playlist.".to_string()),
    };
    let mut url = api.url(&format!("{group}/{}", reference.id))?;
    if reference.kind == RefKind::Track {
        url.query_pairs_mut().append_pair("include", TRACK_INCLUDES);
        let page = get(&url)?;
        let mut all = resources(&page);
        let item = &page["data"];
        let item_type = item["type"].as_str().unwrap_or("tracks");
        let item_id = item["id"].as_str().unwrap_or(&reference.id);
        all.insert((item_type, item_id), item);
        let meta = track(item, &all, &Value::Null)?;
        return Ok((
            Link {
                kind: Kind::Single,
                id: reference.id.clone(),
                name: import_source::track_label(&meta),
                tracks: vec![meta],
            },
            Skipped::default(),
        ));
    }

    if reference.kind == RefKind::Album {
        url.query_pairs_mut()
            .append_pair("include", "artists,coverArt");
    }
    let info = get(&url)?;
    let name = if reference.kind == RefKind::Playlist {
        text(&info["data"], "name")
    } else {
        title(&info["data"])
    };
    if name.is_empty() {
        return Err("Tidal returned a collection without a name.".to_string());
    }
    let page_url = api.url(&format!("{group}/{}/relationships/items", reference.id))?;
    let listing = pages(page_url, &mut get)?;
    let mut entries = Vec::new();
    let mut skipped = Skipped::default();
    for page in listing {
        let items = page["data"]
            .as_array()
            .ok_or("Tidal returned an unreadable collection.")?;
        for item in items {
            if item["type"].as_str() != Some("tracks") {
                skipped.non_track += 1;
                continue;
            }
            let id = item["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or("Tidal returned a track without an ID.")?;
            entries.push((id.to_string(), item["meta"].clone()));
        }
    }
    let mut tracks = HashMap::new();
    let mut seen = HashSet::new();
    let unique: Vec<String> = entries
        .iter()
        .map(|(id, _)| id.clone())
        .filter(|id| seen.insert(id.clone()))
        .collect();
    for batch in unique.chunks(BATCH) {
        let mut url = api.url("tracks")?;
        url.query_pairs_mut()
            .append_pair("filter[id]", &batch.join(","))
            .append_pair("include", TRACK_INCLUDES);
        for page in pages(url, &mut get)? {
            let all = resources(&page);
            for item in page["data"]
                .as_array()
                .ok_or("Tidal returned an unreadable track list.")?
            {
                let id = item["id"]
                    .as_str()
                    .ok_or("Tidal returned a track without an ID.")?;
                tracks.insert(id.to_string(), track(item, &all, &Value::Null)?);
            }
        }
    }
    let album_resources = resources(&info);
    let mut ordered = Vec::new();
    for (id, position) in entries {
        let Some(mut meta) = tracks.get(&id).cloned() else {
            skipped.unavailable += 1;
            continue;
        };
        if reference.kind == RefKind::Album {
            let album = &info["data"];
            meta.album = name.clone();
            let artist = album_artist(album, &album_resources);
            if !artist.is_empty() {
                meta.album_artist = artist;
            }
            let release = text(album, "releaseDate");
            if !release.is_empty() {
                meta.release_date = release;
            }
            meta.track_total = album["attributes"]["numberOfItems"]
                .as_u64()
                .and_then(|number| u32::try_from(number).ok())
                .or(meta.track_total);
            meta.cover_url = album_cover(album, &album_resources).or(meta.cover_url);
            meta.track_number = position["trackNumber"]
                .as_u64()
                .and_then(|number| u32::try_from(number).ok());
            meta.disc_number = position["volumeNumber"]
                .as_u64()
                .and_then(|number| u32::try_from(number).ok());
        }
        ordered.push(meta);
    }
    if ordered.is_empty() {
        return Err(
            "That Tidal link has no tracks available to import in the selected country."
                .to_string(),
        );
    }
    Ok((
        Link {
            kind: Kind::Collection,
            id: reference.id.clone(),
            name,
            tracks: ordered,
        },
        skipped,
    ))
}

pub(crate) fn resolve(app: &AppHandle, input: &str, report: &mut Reporter) -> Result<Link, String> {
    let reference = reference(input)?;
    if reference.kind == RefKind::AccountPlaylist {
        report.phase("authorising", "Checking the Tidal subscriber sign-in.");
        let session = crate::tidal_auth::session(app)?;
        report.phase("resolving", "Reading the playlist from your Tidal account.");
        let (link, skipped) = crate::tidal_account::playlist(&session, &reference.id)?;
        if skipped.non_track > 0 {
            report.fail(format!("{} non-track items in the Tidal playlist could not be imported.", skipped.non_track));
        }
        if skipped.unavailable > 0 {
            report.fail(format!("{} tracks in the Tidal playlist had incomplete metadata and could not be imported.", skipped.unavailable));
        }
        return Ok(link);
    }
    let env = read_env(app);
    report.phase("authorising", "Checking the Tidal developer credentials.");
    let api = Catalogue {
        token: token(&env)?,
        country: country(&env)?,
    };
    report.phase("resolving", "Reading the link from Tidal.");
    let (link, skipped) = resolve_with(&reference, &api, |url| api.get(url))?;
    if skipped.non_track > 0 {
        report.fail(format!(
            "{} non-track items in the Tidal collection could not be imported.",
            skipped.non_track
        ));
    }
    if skipped.unavailable > 0 {
        report.fail(format!(
            "{} tracks in the Tidal collection were unavailable in the selected country.",
            skipped.unavailable
        ));
    }
    Ok(link)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TidalStatus {
    env_path: String,
    configured: bool,
    accepted: bool,
    yt_dlp: bool,
    yt_dlp_source: String,
    ffmpeg: bool,
    deno: bool,
    deno_source: String,
    message: String,
}

#[tauri::command]
pub async fn tidal_status(app: AppHandle) -> Result<TidalStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::source::ensure_env_file(&app)?;
        let env = read_env(&app);
        let bundled = tools::bundled_dir(&app);
        let found = tools::status(&env, bundled.as_deref());
        let checked = check_setup(&env, |env| token(env).map(|_| ()));
        let accepted = checked.is_ok();
        let message = checked.err()
            .unwrap_or_else(|| "Tidal accepted the developer credentials.".to_string());
        Ok(TidalStatus {
            env_path: env_path(&app)
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default(),
            configured: env.tidal_complete(),
            accepted,
            yt_dlp: found.yt_dlp,
            yt_dlp_source: found.yt_dlp_source,
            ffmpeg: found.ffmpeg,
            deno: found.deno,
            deno_source: found.deno_source,
            message,
        })
    })
    .await
    .map_err(|error| format!("The Tidal check stopped unexpectedly: {error}"))?
}

#[tauri::command]
pub async fn tidal_plan(app: AppHandle, url: String) -> Result<ImportPlan, String> {
    let work = crate::profiles::Work::try_start()?;
    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, url);
        return Err(import_source::NOT_ON_ANDROID.to_string());
    }
    #[cfg(any(desktop, target_os = "android"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            import_source::plan_link(&app, Service::Tidal, &url, Output::Events)
        })
        .await
        .map_err(|error| format!("Could not read the link: {error}"))?
    }
}

#[tauri::command]
pub async fn tidal_import(
    app: AppHandle,
    url: String,
    download_duplicates: bool,
) -> Result<ImportOutcome, String> {
    let work = crate::profiles::Work::start();
    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, url, download_duplicates);
        return Err(import_source::NOT_ON_ANDROID.to_string());
    }
    #[cfg(target_os = "android")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            crate::youtube_phone::run_source(&app, Service::Tidal, &url, download_duplicates)
        })
        .await
        .map_err(|error| format!("The import stopped unexpectedly: {error}"))?;
    }
    #[cfg(desktop)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            import_source::run_link(
                &app,
                Service::Tidal,
                &url,
                download_duplicates,
                Output::Events,
            )
        })
        .await
        .map_err(|error| format!("The import stopped unexpectedly: {error}"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn setup_checks_the_country_and_authentication() {
        let mut env = Env {
            tidal_client_id: "id".to_string(),
            tidal_client_secret: "secret".to_string(),
            ..Env::default()
        };
        assert!(check_setup(&env, |_| Ok(())).is_ok());
        assert_eq!(
            check_setup(&env, |_| Err("Tidal refused the credentials.".to_string())).unwrap_err(),
            "Tidal refused the credentials."
        );
        env.tidal_country_code = "GBR".to_string();
        assert!(check_setup(&env, |_| panic!("invalid country should not authenticate")).is_err());
        env.tidal_client_id.clear();
        assert!(check_setup(&env, |_| panic!("missing credentials should not authenticate")).is_err());
    }

    fn catalogue() -> Catalogue {
        Catalogue {
            token: String::new(),
            country: "GB".to_string(),
        }
    }

    fn track_page(ids: &[&str]) -> Value {
        json!({
            "data": ids.iter().map(|id| json!({
                "type": "tracks",
                "id": id,
                "attributes": { "title": format!("Song {id}"), "duration": "PT3M12.5S", "isrc": "GB123" },
                "relationships": {
                    "artists": { "data": [{ "type": "artists", "id": "artist" }] },
                    "albums": { "data": [{ "type": "albums", "id": "album" }] }
                }
            })).collect::<Vec<_>>(),
            "included": [
                { "type": "artists", "id": "artist", "attributes": { "name": "Artist" } },
                { "type": "albums", "id": "album",
                  "attributes": { "title": "Album", "releaseDate": "2020-01-02", "numberOfItems": 12 },
                  "relationships": {
                      "artists": { "data": [{ "type": "artists", "id": "artist" }] },
                      "coverArt": { "data": [{ "type": "artworks", "id": "cover" }] }
                  }
                },
                { "type": "artworks", "id": "cover", "attributes": { "files": [
                    { "href": "https://example.com/small.jpg", "meta": { "width": 80 } },
                    { "href": "https://example.com/large.jpg", "meta": { "width": 640 } }
                ] } }
            ]
        })
    }

    #[test]
    fn accepts_tidal_links_and_rejects_other_hosts() {
        for link in [
            "https://tidal.com/browse/track/123?u",
            "https://listen.tidal.com/track/123",
            "https://embed.tidal.com/tracks/123",
            "tidal:track:123",
            "tidal://track/123",
        ] {
            let parsed = reference(link).unwrap();
            assert_eq!(parsed.kind, RefKind::Track, "{link}");
            assert_eq!(parsed.id, "123");
        }
        assert_eq!(
            reference("https://tidal.com/album/456").unwrap().kind,
            RefKind::Album
        );
        assert_eq!(
            reference("https://tidal.com/playlist/abc-def")
                .unwrap()
                .kind,
            RefKind::Playlist
        );
        assert_eq!(reference("tidal:account-playlist:abc-def").unwrap().kind, RefKind::AccountPlaylist);
        for link in [
            "https://tidal.com.example.org/track/123",
            "https://tidal.com@evil.example/track/123",
            "http://tidal.com/track/123",
            "https://tidal.com/artist/123",
            "https://tidal.com/track/123/other",
            "https://tidal.com/account-playlist/abc-def",
        ] {
            assert!(reference(link).is_err(), "{link}");
        }
    }

    #[test]
    fn reads_single_track_and_its_metadata() {
        let mut page = track_page(&["1"]);
        page["data"][0]["attributes"]["version"] = json!("Live");
        page["included"][1]["attributes"]["version"] = json!("Deluxe");
        let single = json!({ "data": page["data"][0], "included": page["included"] });
        let (link, skipped) =
            resolve_with(&reference("tidal:track:1").unwrap(), &catalogue(), |_| {
                Ok(single.clone())
            })
            .unwrap();
        assert_eq!(link.kind, Kind::Single);
        assert_eq!(link.name, "Artist - Song 1 (Live)");
        assert_eq!(link.tracks[0].album, "Album (Deluxe)");
        assert_eq!(link.tracks[0].album_artist, "Artist");
        assert_eq!(link.tracks[0].release_date, "2020-01-02");
        assert_eq!(link.tracks[0].duration_ms, Some(192_500));
        assert_eq!(
            link.tracks[0].cover_url.as_deref(),
            Some("https://example.com/large.jpg")
        );
        assert_eq!(skipped.non_track, 0);
        assert_eq!(skipped.unavailable, 0);
    }

    #[test]
    fn follows_pages_and_preserves_order_and_repeated_tracks() {
        let mut requests = Vec::new();
        let (link, skipped) = resolve_with(
            &reference("tidal:playlist:example").unwrap(),
            &catalogue(),
            |url| {
                requests.push(url.to_string());
                if url.path().ends_with("/playlists/example") {
                    return Ok(json!({ "data": { "attributes": { "name": "My playlist" } } }));
                }
                if url.path().ends_with("/relationships/items") {
                    if url.query_pairs().any(|(key, _)| key == "page[cursor]") {
                        return Ok(json!({ "data": [
                            { "type": "tracks", "id": "2" },
                            { "type": "tracks", "id": "1" },
                            { "type": "videos", "id": "3" }
                        ] }));
                    }
                    return Ok(json!({
                        "data": [{ "type": "tracks", "id": "1" }],
                        "links": { "next": "/playlists/example/relationships/items?countryCode=GB&page%5Bcursor%5D=next" }
                    }));
                }
                Ok(track_page(&["2", "1"]))
            },
        )
        .unwrap();
        assert_eq!(link.kind, Kind::Collection);
        assert_eq!(link.name, "My playlist");
        assert_eq!(
            link.tracks
                .iter()
                .map(|track| track.title.as_str())
                .collect::<Vec<_>>(),
            vec!["Song 1", "Song 2", "Song 1"]
        );
        assert_eq!(skipped.non_track, 1);
        assert_eq!(skipped.unavailable, 0);
        let second_page = Url::parse(&requests[2]).unwrap();
        assert_eq!(
            second_page.path(),
            "/v2/playlists/example/relationships/items"
        );
        assert!(
            second_page
                .query_pairs()
                .any(|(key, value)| key == "countryCode" && value == "GB")
        );
        let query = Url::parse(requests.last().unwrap()).unwrap();
        assert_eq!(
            query
                .query_pairs()
                .find(|(key, _)| key == "filter[id]")
                .unwrap()
                .1,
            "1,2"
        );
    }

    #[test]
    fn batches_tracks_within_tidal_limits_and_keeps_duplicates() {
        let mut batches = Vec::new();
        let (link, _) = resolve_with(
            &reference("tidal:playlist:example").unwrap(),
            &catalogue(),
            |url| {
                if url.path().ends_with("/playlists/example") {
                    return Ok(json!({ "data": { "attributes": { "name": "Playlist" } } }));
                }
                if url.path().ends_with("/items") {
                    let mut items = (1..=25)
                        .map(|id| json!({ "type": "tracks", "id": id.to_string() }))
                        .collect::<Vec<_>>();
                    items.push(json!({ "type": "tracks", "id": "1" }));
                    return Ok(json!({ "data": items }));
                }
                let ids = url
                    .query_pairs()
                    .find(|(key, _)| key == "filter[id]")
                    .unwrap()
                    .1
                    .into_owned();
                let ids: Vec<_> = ids.split(',').collect();
                batches.push(ids.len());
                Ok(track_page(&ids))
            },
        )
        .unwrap();
        assert_eq!(batches, vec![20, 5]);
        assert_eq!(link.tracks.len(), 26);
        assert_eq!(link.tracks[25].title, "Song 1");
    }

    #[test]
    fn skips_unavailable_tracks_without_losing_the_rest() {
        let (link, skipped) = resolve_with(
            &reference("tidal:playlist:example").unwrap(),
            &catalogue(),
            |url| {
                if url.path().ends_with("/playlists/example") {
                    Ok(json!({ "data": { "attributes": { "name": "Playlist" } } }))
                } else if url.path().ends_with("/items") {
                    Ok(json!({ "data": [
                        { "type": "tracks", "id": "1" },
                        { "type": "tracks", "id": "2" },
                        { "type": "tracks", "id": "1" },
                        { "type": "videos", "id": "3" }
                    ] }))
                } else {
                    Ok(track_page(&["1"]))
                }
            },
        )
        .unwrap();
        assert_eq!(
            link.tracks
                .iter()
                .map(|track| track.title.as_str())
                .collect::<Vec<_>>(),
            vec!["Song 1", "Song 1"]
        );
        assert_eq!(skipped.non_track, 1);
        assert_eq!(skipped.unavailable, 1);
    }

    #[test]
    fn applies_album_track_positions_and_rejects_missing_results() {
        let get = |url: &Url| {
            if url.path().ends_with("/albums/4") {
                assert!(
                    url.query_pairs()
                        .any(|(key, value)| key == "include" && value == "artists,coverArt")
                );
                let mut page = track_page(&["1"]);
                page["included"][1]["attributes"]["title"] = json!("Selected album");
                page["included"][1]["attributes"]["releaseDate"] = json!("2024-01-01");
                page["included"][1]["attributes"]["numberOfItems"] = json!(7);
                Ok(json!({ "data": page["included"][1], "included": page["included"] }))
            } else if url.path().ends_with("/items") {
                Ok(
                    json!({ "data": [{ "type": "tracks", "id": "1", "meta": { "trackNumber": 3, "volumeNumber": 2 } }] }),
                )
            } else {
                Ok(track_page(&["1"]))
            }
        };
        let (link, _) =
            resolve_with(&reference("tidal:album:4").unwrap(), &catalogue(), get).unwrap();
        assert_eq!(link.tracks[0].album, "Selected album");
        assert_eq!(link.tracks[0].release_date, "2024-01-01");
        assert_eq!(link.tracks[0].track_total, Some(7));
        assert_eq!(link.tracks[0].track_number, Some(3));
        assert_eq!(link.tracks[0].disc_number, Some(2));
        let result = resolve_with(&reference("tidal:album:4").unwrap(), &catalogue(), |url| {
            if url.path().ends_with("/tracks") {
                Ok(track_page(&[]))
            } else {
                get(url)
            }
        });
        assert!(result.unwrap_err().contains("no tracks available"));
    }

    #[test]
    fn stops_on_a_repeated_pagination_link() {
        let mut url = catalogue().url("tracks").unwrap();
        url.query_pairs_mut()
            .append_pair("filter[id]", "1,2")
            .append_pair("include", TRACK_INCLUDES);
        let next = next_url(
            &url,
            &json!({ "links": { "next": "?page%5Bcursor%5D=next" } }),
        )
        .unwrap()
        .unwrap();
        for key in ["countryCode", "filter[id]", "include"] {
            assert!(next.query_pairs().any(|(name, _)| name == key));
        }
        let result = pages(url.clone(), |url| {
            Ok(json!({ "links": { "next": url.to_string() } }))
        });
        assert!(result.unwrap_err().contains("repeated pagination"));
        let malicious = Url::parse("https://other.example/v2/tracks").unwrap();
        assert!(
            catalogue()
                .get(&malicious)
                .unwrap_err()
                .contains("invalid pagination link")
        );
        let malicious_next = next_url(
            &url,
            &json!({ "links": { "next": "https://other.example/tracks?page%5Bcursor%5D=next" } }),
        )
        .unwrap()
        .unwrap();
        assert!(
            catalogue()
                .get(&malicious_next)
                .unwrap_err()
                .contains("invalid pagination link")
        );
    }

    #[test]
    fn retries_short_rate_limits_without_waiting_indefinitely() {
        assert_eq!(retry_wait(0, None), Some(1));
        assert_eq!(retry_wait(1, None), Some(2));
        assert_eq!(retry_wait(2, Some(5)), Some(5));
        assert_eq!(retry_wait(3, None), None);
        assert_eq!(retry_wait(0, Some(60)), None);
    }
}
