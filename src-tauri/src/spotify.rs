use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_opener::OpenerExt;

use crate::source::{
    client, config_dir, encode, ensure_env_file, env_path, now_ms, read_env, retry_after, wait_phrase,
    Env, TrackMeta,
};
use crate::state::Store;
use crate::tools;

const AUTH_URL: &str = "https://accounts.spotify.com/authorize";
const TOKEN_URL: &str = "https://accounts.spotify.com/api/token";
const API: &str = "https://api.spotify.com/v1";
pub(crate) const LIKED_SONGS_URI: &str = "spotify:collection:tracks";
pub(crate) const LIKED_SONGS_ID: &str = "liked-songs";

pub(crate) fn liked_songs_source_id(account_id: &str) -> String {
    format!("{LIKED_SONGS_ID}-{}", crate::source::encode(account_id))
}

/// The port the sign-in comes back on. Out of the way of anything registered,
/// and below the ephemeral range so the OS will not hand it out from under us.
/// Changing it means changing the Redirect URI on the Spotify app to match.
const REDIRECT_PORT: u16 = 45678;
const SCOPES: &str = "playlist-read-private playlist-read-collaborative";

const TOKEN_FILE: &str = "spotify-token.json";

/// Requests run a minute early rather than risk an expiry mid-download.
const TOKEN_MARGIN_MS: u64 = 60_000;

/// The exact string the Spotify app's Redirect URIs must contain.
pub fn redirect_uri() -> String {
    format!("http://127.0.0.1:{REDIRECT_PORT}")
}

/// What the import dialog shows about the credentials and the tools.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyStatus {
    /// Where the `.env` is expected, so the user can be told.
    pub env_path: String,
    /// The Redirect URI the Spotify app has to list.
    pub redirect_uri: String,
    /// Both variables are present in the file.
    pub configured: bool,
    /// Spotify accepted the client ID and secret.
    pub accepted: bool,
    pub yt_dlp: bool,
    /// How yt-dlp was found, so the user is not left guessing where it is.
    pub yt_dlp_source: String,
    pub ffmpeg: bool,
    pub deno: bool,
    /// How Deno was found, empty when it was not.
    pub deno_source: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpotifyAccount {
    pub(crate) id: String,
    pub(crate) name: String,
    #[serde(default)]
    pub(crate) avatar_url: Option<String>,
    #[serde(default)]
    pub(crate) liked_songs: Option<SpotifyPlaylistSummary>,
    pub(crate) playlists: Vec<SpotifyPlaylist>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpotifyPlaylistSummary {
    pub(crate) tracks: Option<u64>,
    pub(crate) duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpotifyPlaylist {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) owner: String,
    pub(crate) tracks: Option<u64>,
    #[serde(default)]
    pub(crate) duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefKind {
    Playlist,
    Track,
    LikedSongs,
}

#[derive(Debug, Clone)]
pub struct SpotifyRef {
    pub kind: RefKind,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Tokens {
    access_token: String,
    refresh_token: String,
    expires_at_ms: u64,
}

static ACCEPTED: Mutex<Option<(String, String)>> = Mutex::new(None);

/// The credentials as the pair that is checked and remembered.
fn credentials(env: &Env) -> (String, String) {
    (
        env.client_id.trim().to_string(),
        env.client_secret.trim().to_string(),
    )
}

fn already_accepted(pair: &(String, String)) -> bool {
    let guard = ACCEPTED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.as_ref() == Some(pair)
}

fn remember_accepted(pair: (String, String)) {
    let mut guard = ACCEPTED.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = Some(pair);
}

/// Reads the config and asks Spotify whether the credentials work. Never opens
/// a browser, so it is safe to run on every `.env` save.
pub fn status<R: Runtime>(app: &AppHandle<R>) -> SpotifyStatus {
    let env = read_env(app);
    let env_path = env_path(app)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default();
    let bundled = tools::bundled_dir(app);
    let found = tools::status(&env, bundled.as_deref());
    let configured = env.complete();
    let pair = credentials(&env);

    let mut accepted = false;
    let mut problem: Option<String> = None;

    if !configured {
        problem = Some(format!(
            "Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to {env_path}."
        ));
    } else if already_accepted(&pair) {
        accepted = true;
    } else {
        match probe(&env) {
            Ok(()) => {
                accepted = true;
                remember_accepted(pair);
            }
            Err(error) => problem = Some(error),
        }
    }

    if problem.is_none() && !cfg!(target_os = "android") {
        problem = found.problem();
    }

    SpotifyStatus {
        env_path,
        redirect_uri: redirect_uri(),
        configured,
        accepted,
        yt_dlp: found.yt_dlp,
        yt_dlp_source: found.yt_dlp_source,
        ffmpeg: found.ffmpeg,
        deno: found.deno,
        deno_source: found.deno_source,
        message: problem.unwrap_or_else(|| "Spotify is set up.".to_string()),
    }
}

/// Proves the client ID and secret are a working pair.
///
/// The token request is the whole check. Spotify answers `invalid_client` for a
/// pair it will not take, and a catalogue call here would only spend the app's
/// rate limit on something the import does not need. This used to search, which
/// is the endpoint Spotify limits hardest, so a quota that was already spent
/// came back as broken credentials.
fn probe(env: &Env) -> Result<(), String> {
    client_credentials_token(env).map(|_| ())
}

fn client_credentials_token(env: &Env) -> Result<String, String> {
    let response = client()
        .post(TOKEN_URL)
        .timeout(std::time::Duration::from_secs(15))
        .basic_auth(env.client_id.trim(), Some(env.client_secret.trim()))
        .form(&[("grant_type", "client_credentials")])
        .send()
        .map_err(|e| format!("could not reach Spotify: {e}"))?;

    let status = response.status();
    let retry = retry_after(&response);
    let body = response.text().unwrap_or_default();
    if !status.is_success() {
        // A limit on the token endpoint is still a limit, not bad credentials.
        if status.as_u16() == 429 {
            return Err(rate_limited(retry));
        }
        return Err(format!(
            "Spotify refused the client ID and secret ({}): {}",
            status.as_u16(),
            error_message(&body)
        ));
    }

    serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|value| value["access_token"].as_str().map(str::to_string))
        .ok_or_else(|| "Spotify returned no access token".to_string())
}

fn error_message(body: &str) -> String {
    let parsed = serde_json::from_str::<Value>(body).ok();
    parsed
        .as_ref()
        .and_then(|value| value["error"]["message"].as_str().map(str::to_string))
        .or_else(|| {
            parsed
                .as_ref()
                .and_then(|value| value["error_description"].as_str().map(str::to_string))
        })
        .unwrap_or_else(|| body.chars().take(200).collect())
}

fn rate_limited(retry: Option<u64>) -> String {
    let wait = match retry {
        Some(seconds) => wait_phrase(seconds),
        None => "in a few minutes".to_string(),
    };
    format!(
        "Spotify is rate limiting this app (429), not refusing the credentials. \
         Development-mode apps share one quota across every Client ID on the account, \
         so waiting is the only fix. Try again {wait}."
    )
}

/// A token for the Web API: the cached one, a refreshed one, or a fresh
/// sign-in in the browser when there is nothing to refresh.
pub fn access_token<R: Runtime>(app: &AppHandle<R>, env: &Env) -> Result<String, String> {
    if !env.complete() {
        return Err(format!(
            "Spotify is not set up. Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to {}.",
            env_path(app)
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_else(|_| "the config .env".to_string())
        ));
    }

    if let Some(tokens) = cached_tokens(app, env) {
        return Ok(tokens.access_token);
    }

    let tokens = authorize(app, env)?;
    write_tokens(app, &tokens);
    Ok(tokens.access_token)
}

fn cached_tokens<R: Runtime>(app: &AppHandle<R>, env: &Env) -> Option<Tokens> {
    if let Some(tokens) = read_tokens(app) {
        if tokens.expires_at_ms > now_ms() + TOKEN_MARGIN_MS && !tokens.access_token.is_empty() {
            return Some(tokens);
        }
        if !tokens.refresh_token.is_empty() {
            if let Ok(fresh) = refresh(env, &tokens) {
                write_tokens(app, &fresh);
                return Some(fresh);
            }
        }
    }
    None
}

fn token_path<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    config_dir(app).ok().map(|dir| dir.join(TOKEN_FILE))
}

pub(crate) fn forget_tokens<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let path = token_path(app).ok_or("Could not find the Spotify token file.")?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Could not clear the previous Spotify sign-in: {error}")),
    }
}

fn read_tokens<R: Runtime>(app: &AppHandle<R>) -> Option<Tokens> {
    let raw = fs::read_to_string(token_path(app)?).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_tokens<R: Runtime>(app: &AppHandle<R>, tokens: &Tokens) {
    let Some(path) = token_path(app) else {
        return;
    };
    if let Ok(json) = serde_json::to_string_pretty(tokens) {
        let _ = fs::write(path, json);
    }
}

fn refresh(env: &Env, previous: &Tokens) -> Result<Tokens, String> {
    let response = client()
        .post(TOKEN_URL)
        .basic_auth(env.client_id.trim(), Some(env.client_secret.trim()))
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", previous.refresh_token.as_str()),
        ])
        .send()
        .map_err(|e| format!("could not reach Spotify: {e}"))?;

    let status = response.status();
    let body = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "could not refresh the Spotify sign-in ({}): {}",
            status.as_u16(),
            error_message(&body)
        ));
    }

    let value: Value =
        serde_json::from_str(&body).map_err(|e| format!("Spotify sent an odd reply: {e}"))?;
    tokens_from_response(&value, Some(previous))
}

/// The authorization-code flow: opens the browser, catches the redirect on a
/// one-shot local listener, and swaps the code for tokens.
fn authorize<R: Runtime>(app: &AppHandle<R>, env: &Env) -> Result<Tokens, String> {
    let listener = TcpListener::bind(("127.0.0.1", REDIRECT_PORT)).map_err(|e| {
        format!("could not listen on port {REDIRECT_PORT} to catch the sign-in: {e}")
    })?;

    let url = format!(
        "{AUTH_URL}?client_id={}&response_type=code&redirect_uri={}&scope={}",
        encode(env.client_id.trim()),
        encode(&redirect_uri()),
        encode(SCOPES)
    );

    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| format!("could not open the browser: {e}"))?;

    let code = wait_for_code(listener)?;
    exchange(env, &code)
}

/// Reads the single redirect the browser makes, answers it, and takes the code.
fn wait_for_code(listener: TcpListener) -> Result<String, String> {
    let (mut stream, _) = listener
        .accept()
        .map_err(|e| format!("the sign-in was interrupted: {e}"))?;

    let mut request_line = String::new();
    {
        let mut reader = BufReader::new(&stream);
        reader
            .read_line(&mut request_line)
            .map_err(|e| format!("could not read the sign-in reply: {e}"))?;
    }

    let query = request_line
        .split_whitespace()
        .nth(1)
        .and_then(|target| target.split_once('?').map(|(_, query)| query.to_string()));

    let code = query.as_deref().and_then(|query| param(query, "code"));
    let refusal = query.as_deref().and_then(|query| param(query, "error"));

    let body = if code.is_some() {
        "<h2>Spotify sign-in received.</h2><p>You can close this tab and return to Wave.</p>"
    } else {
        "<h2>Wave could not finish the sign-in.</h2><p>You can close this tab.</p>"
    };
    let _ = stream.write_all(
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    );
    let _ = stream.flush();

    match (code, refusal) {
        (Some(code), _) => Ok(code),
        (_, Some(refusal)) => Err(format!("Spotify refused the sign-in: {refusal}")),
        _ => Err("the sign-in did not come back with a code".to_string()),
    }
}

fn param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then(|| value.replace('+', " "))
    })
}

fn exchange(env: &Env, code: &str) -> Result<Tokens, String> {
    let response = client()
        .post(TOKEN_URL)
        .basic_auth(env.client_id.trim(), Some(env.client_secret.trim()))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri().as_str()),
        ])
        .send()
        .map_err(|e| format!("could not reach Spotify: {e}"))?;

    let status = response.status();
    let body = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "could not complete the sign-in ({}): {}",
            status.as_u16(),
            error_message(&body)
        ));
    }

    let value: Value =
        serde_json::from_str(&body).map_err(|e| format!("Spotify sent an odd reply: {e}"))?;

    tokens_from_response(&value, None)
}

fn tokens_from_response(value: &Value, previous: Option<&Tokens>) -> Result<Tokens, String> {
    Ok(Tokens {
        access_token: value["access_token"]
            .as_str()
            .ok_or_else(|| "Spotify returned no access token".to_string())?
            .to_string(),
        refresh_token: value["refresh_token"]
            .as_str()
            .or_else(|| previous.map(|tokens| tokens.refresh_token.as_str()))
            .unwrap_or_default()
            .to_string(),
        expires_at_ms: now_ms() + value["expires_in"].as_u64().unwrap_or(3600) * 1000,
    })
}

/// Splits a link, a URI or a bare id into what it points at.
pub fn resolve_ref(input: &str) -> Result<SpotifyRef, String> {
    let trimmed = input.trim();

    if trimmed == LIKED_SONGS_URI {
        return Ok(SpotifyRef { kind: RefKind::LikedSongs, id: LIKED_SONGS_ID.to_string() });
    }

    for (needle, kind) in [("playlist", RefKind::Playlist), ("track", RefKind::Track)] {
        if let Some(at) = trimmed.find(needle) {
            let rest = &trimmed[at + needle.len()..];
            if let Some(rest) = rest.strip_prefix([':', '/']) {
                let id: String = rest.chars().take_while(char::is_ascii_alphanumeric).collect();
                if !id.is_empty() {
                    return Ok(SpotifyRef { kind, id });
                }
            }
        }
    }

    // A bare id is assumed to be a playlist, matching the old script.
    if !trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Ok(SpotifyRef {
            kind: RefKind::Playlist,
            id: trimmed.to_string(),
        });
    }

    Err(format!("Could not read a Spotify link from: {input}"))
}

fn get(token: &str, url: &str) -> Result<Value, String> {
    let response = client()
        .get(url)
        .bearer_auth(token)
        .send()
        .map_err(|e| format!("could not reach Spotify: {e}"))?;

    let status = response.status();
    let retry = retry_after(&response);
    let body = response.text().unwrap_or_default();
    if !status.is_success() {
        return Err(request_refusal(url, status.as_u16(), retry, &body));
    }

    serde_json::from_str(&body).map_err(|e| format!("Spotify sent an odd reply: {e}"))
}

fn account_with<F>(mut request: F) -> Result<SpotifyAccount, String>
where
    F: FnMut(&str) -> Result<Value, String>,
{
    let profile = request(&format!("{API}/me"))?;
    let id = profile["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or("Spotify returned no account ID.")?
        .to_string();
    let name = profile["display_name"]
        .as_str()
        .filter(|name| !name.is_empty())
        .unwrap_or(&id)
        .to_string();
    let mut playlists = Vec::new();
    let mut offset = 0;
    loop {
        let page = request(&format!("{API}/me/playlists?limit=50&offset={offset}"))?;
        let items = page["items"]
            .as_array()
            .ok_or("Spotify returned an invalid playlist page.")?;
        for item in items {
            let Some(id) = item["id"].as_str().filter(|id| {
                !id.is_empty() && id.chars().all(|character| character.is_ascii_alphanumeric())
            }) else {
                continue;
            };
            playlists.push(SpotifyPlaylist {
                id: id.to_string(),
                name: item["name"].as_str().unwrap_or("Playlist").to_string(),
                owner: item["owner"]["display_name"]
                    .as_str()
                    .or_else(|| item["owner"]["id"].as_str())
                    .unwrap_or_default()
                    .to_string(),
                tracks: item["items"]["total"]
                    .as_u64()
                    .or_else(|| item["tracks"]["total"].as_u64()),
                duration_ms: None,
            });
        }
        let Some(next) = page["next"].as_str().filter(|next| !next.is_empty()) else {
            break;
        };
        let next_offset = next
            .split_once('?')
            .and_then(|(_, query)| param(query, "offset"))
            .and_then(|value| value.parse::<usize>().ok())
            .unwrap_or(offset + items.len());
        if next_offset <= offset {
            return Err("Spotify returned an invalid next playlist page.".to_string());
        }
        offset = next_offset;
    }
    let avatar_url = profile["images"].as_array()
        .and_then(|images| images.first())
        .and_then(|image| image["url"].as_str()).map(str::to_string);
    Ok(SpotifyAccount { id, name, avatar_url, liked_songs: None, playlists })
}

#[tauri::command]
pub fn spotify_cached_account(store: tauri::State<'_, Store>) -> Option<SpotifyAccount> {
    store.snapshot().spotify_account
}

#[tauri::command]
pub async fn spotify_account(app: AppHandle, connect: bool) -> Result<Option<SpotifyAccount>, String> {
    let _work = crate::profiles::Work::try_start()?;
    if connect && crate::spotify_web_auth::connect(&app).await?.is_none() {
        return Ok(None);
    }
    match crate::spotify_web_auth::saved_client(&app).await? {
        Some((revision, client)) => {
            let account = client.account().await?;
            let saved = account.clone();
            let work = crate::profiles::Work::try_start()?;
            let valid = tauri::async_runtime::spawn_blocking(move || {
                let _work = work;
                crate::spotify_web_auth::save_account(&app, revision, saved)
            }).await.map_err(|_| "Could not save Spotify playlists.")??;
            if valid { Ok(Some(account)) } else { Ok(None) }
        }
        None => Ok(None),
    }
}

fn refusal(status: u16, retry: Option<u64>, body: &str) -> String {
    match status {
        429 => rate_limited(retry),
        404 => "Spotify has nothing to show for that link (404). If the link is right, it is \
                almost certainly one of Spotify's own playlists, which it does not let apps read. \
                A playlist of your own will work."
            .to_string(),
        401 => "Spotify rejected the sign-in (401). Try the import again to sign in afresh."
            .to_string(),
        403 => "Spotify will not hand that over (403). It may belong to someone else, or be one \
                of its own playlists."
            .to_string(),
        _ => format!(
            "Spotify refused the request ({status}): {}",
            error_message(body)
        ),
    }
}

fn request_refusal(url: &str, status: u16, retry: Option<u64>, body: &str) -> String {
    if status == 403 && body.to_ascii_lowercase().contains(
        "active premium subscription required for the owner of the app",
    ) {
        return "Spotify requires an active Premium subscription for the developer app's owner (403). \
                If the subscription changed recently, Spotify may take a few hours to update."
            .to_string();
    }

    let endpoint = match url.strip_prefix(API) {
        Some("/me") => Some(("profile", "/v1/me")),
        Some(path) if path.starts_with("/me/playlists?") => Some(("playlists", "/v1/me/playlists")),
        _ => None,
    };
    let Some((name, path)) = endpoint else {
        return refusal(status, retry, body);
    };

    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|value| value["error"]["message"].as_str().map(str::to_string))
        .filter(|message| !message.is_empty())
        .map(|message| format!(" Spotify: {}.", message.trim_end_matches('.').chars().take(200).collect::<String>()))
        .unwrap_or_default();
    let advice = match status {
        403 => " If the Spotify app is in development mode, check that this account is listed \
                in the app's User Management in the Spotify Developer Dashboard and that the \
                app owner has Premium.",
        401 => " Reconnect your Spotify account.",
        _ => "",
    };
    if status == 429 {
        return format!("Could not load Spotify {name} ({path}). {}", rate_limited(retry));
    }
    format!("Spotify refused your {name} request ({path}, {status}).{detail}{advice}")
}

/// The playlist's name and every track in it, following the paging links.
pub fn playlist_tracks(token: &str, id: &str) -> Result<(String, Vec<TrackMeta>), String> {
    let meta = get(token, &format!("{API}/playlists/{id}?fields=name"))?;
    let name = meta["name"].as_str().unwrap_or("Playlist").to_string();

    let mut url = format!("{API}/playlists/{id}/items?limit=100&additional_types=track");
    let mut tracks = Vec::new();

    loop {
        let page = get(token, &url)?;

        for item in page["items"].as_array().into_iter().flatten() {
            if let Some(meta) = normalise_item(item) {
                tracks.push(meta);
            }
        }

        match page["next"].as_str() {
            Some(next) if !next.is_empty() => url = next.to_string(),
            _ => break,
        }
    }

    Ok((name, tracks))
}

pub fn single_track(token: &str, id: &str) -> Result<TrackMeta, String> {
    let track = get(token, &format!("{API}/tracks/{id}"))?;
    let wrapper = serde_json::json!({ "track": track });
    normalise_item(&wrapper).ok_or_else(|| "that Spotify track has no artist or title".to_string())
}

pub fn signed_in<R: Runtime>(app: &AppHandle<R>) -> bool {
    read_tokens(app).is_some_and(|tokens| !tokens.refresh_token.is_empty())
}

pub fn cover_url(
    token: &str,
    artist: &str,
    title: &str,
    album: &str,
) -> Result<Option<String>, String> {
    let mut terms = format!("artist:\"{artist}\"");
    if !title.trim().is_empty() {
        terms.push_str(&format!(" track:\"{title}\""));
    }
    if !album.trim().is_empty() {
        terms.push_str(&format!(" album:\"{}\"", album.trim()));
    }

    let query = encode(&terms);
    let found = get(token, &format!("{API}/search?q={query}&type=track&limit=1"))?;

    Ok(found["tracks"]["items"]
        .as_array()
        .and_then(|items| items.first())
        .and_then(|item| item["album"]["images"].as_array())
        .and_then(|images| images.first())
        .and_then(|image| image["url"].as_str())
        .map(str::to_string))
}

/// Reads a playlist item or a bare track, whichever shape the API used.
fn normalise_item(item: &Value) -> Option<TrackMeta> {
    let track = item.get("track").or_else(|| item.get("item"))?;
    if track.is_null() || track["type"].as_str() == Some("episode") {
        return None;
    }

    let artists: Vec<String> = track["artists"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|artist| artist["name"].as_str().map(str::to_string))
        .collect();
    let title = track["name"].as_str().unwrap_or_default().to_string();
    if artists.is_empty() || title.is_empty() {
        return None;
    }

    let album = track.get("album").cloned().unwrap_or(Value::Null);
    let album_artists: Vec<String> = album["artists"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|artist| artist["name"].as_str().map(str::to_string))
        .collect();

    Some(TrackMeta {
        title,
        artists,
        album: album["name"].as_str().unwrap_or_default().to_string(),
        album_artist: album_artists.join(", "),
        release_date: album["release_date"].as_str().unwrap_or_default().to_string(),
        track_number: track["track_number"].as_u64().map(|value| value as u32),
        track_total: album["total_tracks"].as_u64().map(|value| value as u32),
        disc_number: track["disc_number"].as_u64().map(|value| value as u32),
        genres: Vec::new(),
        isrc: track["external_ids"]["isrc"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        duration_ms: track["duration_ms"].as_u64(),
        cover_url: album["images"]
            .as_array()
            .and_then(|images| images.first())
            .and_then(|image| image["url"].as_str())
            .map(str::to_string),
        youtube_id: None,
        tidal_id: None,
        source_url: None,
        download_source: None,
    })
}

/// Opens the config folder, writing the template first so there is a file to edit.
#[tauri::command]
pub fn open_spotify_config(app: AppHandle) -> Result<(), String> {
    let _work = crate::profiles::Work::try_start()?;
    ensure_env_file(&app)?;
    let dir = config_dir(&app)?;
    crate::file_opening::open_path(
        &app,
        &dir,
        crate::file_opening::OpenOperation::OpenDirectory,
    )
}

#[tauri::command]
pub async fn spotify_status(app: AppHandle) -> Result<SpotifyStatus, String> {
    let handle = app.clone();
    let work = crate::profiles::Work::try_start()?;

    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        ensure_env_file(&handle)?;
        let status = status(&handle);

        // Remembered so the next launch can show it before the check comes back.
        let store = handle.state::<Store>();
        let _ = store.update_saved(&handle, |state| state.spotify = Some(status.clone()));

        Ok(status)
    })
    .await
    .map_err(|e| format!("the Spotify check stopped unexpectedly: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_sign_ins_and_refresh_tokens_remain_usable() {
        let legacy: Tokens = serde_json::from_value(serde_json::json!({
            "accessToken": "legacy", "refreshToken": "refresh", "expiresAtMs": 123
        })).unwrap();
        assert_eq!(legacy.access_token, "legacy");
        let refreshed =
            tokens_from_response(&serde_json::json!({ "access_token": "fresh" }), Some(&legacy)).unwrap();
        assert_eq!(refreshed.refresh_token, "refresh");
    }

    #[test]
    fn reads_account_and_all_playlist_pages() {
        let mut urls = Vec::new();
        let account = account_with(|url| {
            urls.push(url.to_string());
            Ok(match urls.len() {
                1 => serde_json::json!({ "id": "listener", "display_name": "Listener" }),
                2 => serde_json::json!({
                    "items": [{ "id": "abc123", "name": "First", "owner": { "display_name": "Listener" }, "tracks": { "total": 12 } }],
                    "next": "https://api.spotify.com/v1/users/listener/playlists?offset=50&limit=50"
                }),
                3 => serde_json::json!({
                    "items": [],
                    "next": "https://api.spotify.com/v1/users/listener/playlists?offset=100&limit=50"
                }),
                _ => serde_json::json!({
                    "items": [{ "id": "def456", "name": "Second", "owner": { "id": "friend" }, "items": { "total": 5 } }, null],
                    "next": null
                }),
            })
        }).unwrap();
        assert_eq!(account.id, "listener");
        assert_eq!(account.name, "Listener");
        assert_eq!(account.playlists.len(), 2);
        assert_eq!(account.playlists[0].tracks, Some(12));
        assert_eq!(account.playlists[1].owner, "friend");
        assert_eq!(account.playlists[1].tracks, Some(5));
        assert_eq!(urls[2], format!("{API}/me/playlists?limit=50&offset=50"));
        assert_eq!(urls[3], format!("{API}/me/playlists?limit=50&offset=100"));
    }

    #[test]
    fn account_refusals_identify_the_endpoint_and_development_mode_requirements() {
        let profile = request_refusal(
            &format!("{API}/me"),
            403,
            None,
            r#"{"error":{"message":"User not registered"}}"#,
        );
        assert!(profile.contains("/v1/me, 403"));
        assert!(profile.contains("User not registered"));
        assert!(profile.contains("User Management"));
        assert!(profile.contains("app owner has Premium"));
        assert!(!profile.contains("someone else"));

        let playlists = request_refusal(&format!("{API}/me/playlists?limit=50&offset=0"), 403, None, "");
        assert!(playlists.contains("/v1/me/playlists, 403"));
        assert!(request_refusal(&format!("{API}/me"), 429, Some(10), "").contains("rate limiting"));
        assert!(request_refusal(&format!("{API}/playlists/abc"), 403, None, "").contains("someone else"));
    }

    #[test]
    fn premium_restriction_is_reported_for_account_and_links() {
        let body = "Active premium subscription required for the owner of the app. \
                    When the subscription status changes, it can take a few hours before requests are allowed again.";
        for url in [format!("{API}/me"), format!("{API}/playlists/abc")] {
            let message = request_refusal(&url, 403, None, body);
            assert!(message.contains("active Premium subscription for the developer app's owner"));
            assert!(message.contains("few hours"));
            assert!(!message.contains("someone else"));
        }
    }

    #[test]
    fn reads_every_link_shape() {
        for link in [
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
            "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc123",
            "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
        ] {
            let parsed = resolve_ref(link).unwrap();
            assert_eq!(parsed.kind, RefKind::Playlist);
            assert_eq!(parsed.id, "37i9dQZF1DXcBWIGoYBM5M");
        }

        let track = resolve_ref("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT").unwrap();
        assert_eq!(track.kind, RefKind::Track);
        assert_eq!(track.id, "4cOdK2wGLETKBW3PvgPWqT");

        let liked = resolve_ref(LIKED_SONGS_URI).unwrap();
        assert_eq!(liked.kind, RefKind::LikedSongs);
        assert_eq!(liked.id, "liked-songs");

        // A locale in the path does not hide the kind.
        let localised = resolve_ref("https://open.spotify.com/intl-de/track/4cOdK2wGLETKBW3PvgPWqT");
        assert_eq!(localised.unwrap().kind, RefKind::Track);
    }

    #[test]
    fn a_bare_id_is_a_playlist() {
        let parsed = resolve_ref("37i9dQZF1DXcBWIGoYBM5M").unwrap();
        assert_eq!(parsed.kind, RefKind::Playlist);
        assert_eq!(parsed.id, "37i9dQZF1DXcBWIGoYBM5M");
    }

    #[test]
    fn rejects_what_is_not_a_link() {
        assert!(resolve_ref("https://example.com/nothing").is_err());
        assert!(resolve_ref("   ").is_err());
    }

    #[test]
    fn the_blocking_client_is_safe_on_a_blocking_thread() {
        #[cfg(target_os = "android")]
        crate::install_tls_provider();
        let built = tauri::async_runtime::spawn_blocking(|| {
            reqwest::blocking::Client::builder().build().is_ok()
        });

        assert!(tauri::async_runtime::block_on(built).unwrap_or(false));
    }

    #[test]
    fn explains_the_refusals_that_read_like_broken_links() {
        assert!(refusal(404, None, "").contains("Spotify's own playlists"));
        assert!(refusal(401, None, "").contains("sign in"));
        assert!(refusal(403, None, "").contains("someone else"));
        // Anything else keeps Spotify's own words.
        assert!(refusal(500, None, "boom").contains("500"));
        assert!(refusal(500, None, "boom").contains("boom"));
    }

    #[test]
    fn a_rate_limit_is_not_reported_as_bad_credentials() {
        let limited = refusal(429, Some(10_800), "");
        assert!(limited.contains("rate limiting"));
        assert!(limited.contains("in 3 hours"));
        // The wording matters: it has to stop the user rewriting a correct .env.
        assert!(limited.contains("not refusing the credentials"));
        // A limit with no header still reads as a wait, not a rejection.
        assert!(refusal(429, None, "").contains("in a few minutes"));
    }

    #[test]
    fn only_remembers_a_pair_that_was_accepted() {
        let pair = ("an-id".to_string(), "a-secret".to_string());
        assert!(!already_accepted(&pair));

        remember_accepted(pair.clone());
        assert!(already_accepted(&pair));

        // A different secret is a different pair, so it gets checked again.
        assert!(!already_accepted(&("an-id".to_string(), "other".to_string())));
    }

    #[test]
    fn the_status_survives_being_saved_and_read_back() {
        let status = SpotifyStatus {
            env_path: "C:\\library\\config\\.env".to_string(),
            redirect_uri: redirect_uri(),
            configured: true,
            accepted: true,
            yt_dlp: true,
            yt_dlp_source: "yt-dlp.exe".to_string(),
            ffmpeg: true,
            deno: true,
            deno_source: "bundled with Wave".to_string(),
            message: "Spotify is set up.".to_string(),
        };

        let json = serde_json::to_string(&status).unwrap();
        assert!(json.contains("\"ytDlpSource\""));

        let back: SpotifyStatus = serde_json::from_str(&json).unwrap();
        assert_eq!(back.message, "Spotify is set up.");
        assert_eq!(back.yt_dlp_source, "yt-dlp.exe");
        assert_eq!(back.deno_source, "bundled with Wave");
        assert!(back.configured && back.accepted && back.yt_dlp && back.ffmpeg && back.deno);
        assert_eq!(back.env_path, status.env_path);
    }

    #[test]
    fn quotes_the_redirect_uri_the_way_spotify_wants_it() {
        assert_eq!(redirect_uri(), "http://127.0.0.1:45678");
    }

    #[test]
    fn reads_a_query_parameter() {
        assert_eq!(param("code=abc-123&state=", "code").as_deref(), Some("abc-123"));
        assert_eq!(
            param("error=access_denied", "error").as_deref(),
            Some("access_denied")
        );
        assert_eq!(param("state=x", "code"), None);
    }

    #[test]
    fn reads_the_metadata_the_api_returns() {
        let item = serde_json::json!({
            "track": {
                "type": "track",
                "name": "Hey Jude",
                "artists": [{ "id": "a1", "name": "The Beatles" }],
                "track_number": 7,
                "disc_number": 1,
                "external_ids": { "isrc": "GBABC1234567" },
                "album": {
                    "name": "Past Masters",
                    "release_date": "1988-03-07",
                    "total_tracks": 33,
                    "artists": [{ "name": "The Beatles" }],
                    "images": [{ "url": "https://img/cover.jpg" }]
                }
            }
        });

        let meta = normalise_item(&item).unwrap();
        assert_eq!(meta.title, "Hey Jude");
        assert_eq!(meta.artists, vec!["The Beatles"]);
        assert_eq!(meta.album, "Past Masters");
        assert_eq!(meta.track_number, Some(7));
        assert_eq!(meta.track_total, Some(33));
        assert_eq!(meta.isrc, "GBABC1234567");
        assert_eq!(meta.cover_url.as_deref(), Some("https://img/cover.jpg"));

        // A podcast episode is skipped rather than downloaded.
        let episode = serde_json::json!({ "track": { "type": "episode", "name": "x" } });
        assert!(normalise_item(&episode).is_none());

        // A removed track leaves a null in the listing.
        let gone = serde_json::json!({ "track": null });
        assert!(normalise_item(&gone).is_none());
    }
}
