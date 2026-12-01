use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use notify::Watcher;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Runtime};

use crate::library::{library_root, CONFIG_DIR};

const ENV_FILE: &str = ".env";

/// One track's metadata, in the shape every source maps its own reply into and
/// the downloader reads back out.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TrackMeta {
    pub title: String,
    pub artists: Vec<String>,
    pub album: String,
    pub album_artist: String,
    pub release_date: String,
    pub track_number: Option<u32>,
    pub track_total: Option<u32>,
    pub disc_number: Option<u32>,
    pub genres: Vec<String>,
    pub isrc: String,
    pub cover_url: Option<String>,
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub youtube_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tidal_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_source: Option<String>,
}

impl TrackMeta {
    pub(crate) fn youtube_id(&self) -> Option<String> {
        self.youtube_id.as_deref()
            .and_then(crate::youtube::video_id)
            .or_else(|| self.source_url.as_deref().and_then(crate::youtube::video_id))
    }

    pub(crate) fn tidal_id(&self) -> Option<String> {
        self.source_url.as_deref().and_then(crate::tidal::track_id_from_link)
            .or_else(|| self.tidal_id.clone())
    }

    pub(crate) fn wavelist_uses_tidal(&self) -> bool {
        match self.download_source.as_deref() {
            Some("tidal") => true,
            Some(_) => false,
            None if self.source_url.as_deref().and_then(crate::tidal::track_id_from_link).is_some() => true,
            None if self.source_url.is_some() => false,
            None => self.tidal_id.is_some() && self.youtube_id.is_none(),
        }
    }
}

/// Credentials and tool overrides shared by Spotify, Tidal and other imports.
/// The Discord application is what the presence reports to.
#[derive(Debug, Clone, Default)]
pub struct Env {
    pub client_id: String,
    pub client_secret: String,
    pub tidal_client_id: String,
    pub tidal_client_secret: String,
    pub tidal_country_code: String,
    pub yt_dlp: Option<String>,
    pub ffmpeg: Option<String>,
    pub deno: Option<String>,
    pub cookies: Option<String>,
    pub browser: Option<String>,
    #[cfg(desktop)]
    pub discord_client_id: Option<String>,
    #[cfg(not(target_os = "android"))]
    pub api_port: Option<String>,
}

impl Env {
    pub fn complete(&self) -> bool {
        !self.client_id.trim().is_empty() && !self.client_secret.trim().is_empty()
    }

    pub fn tidal_complete(&self) -> bool {
        !self.tidal_client_id.trim().is_empty() && !self.tidal_client_secret.trim().is_empty()
    }
}

fn env_template() -> String {
    let discord = if cfg!(desktop) {
        "\
# Discord presence shows the song on your Discord profile. It needs an
# application of its own: create one at
# https://discord.com/developers/applications, call it Wave, and upload the
# logo under Rich Presence -> Art Assets as \"wave\". Paste its Application ID
# below, or leave this out to use the id the build carries.
# DISCORD_CLIENT_ID=
#
"
    } else {
        ""
    };
    let api = if cfg!(not(target_os = "android")) {
        "\
# Enable the local API in Settings -> Developer. It listens on 127.0.0.1.
# WAVE_API_PORT=45679
"
    } else {
        ""
    };
    format!(
        "\
# Spotify and Tidal credentials for the Import dialog and download tool overrides.
#
# 1. Create an app at https://developer.spotify.com/dashboard
# 2. In that app, add this to Redirect URIs, exactly as written:
#
#      {}
#
#    Spotify refuses the sign-in if it does not match character for character.
# 3. Paste the app's Client ID and Client Secret below.
#
# Tidal links need a developer app from https://developer.tidal.com/dashboard.
# Paste its Client ID and Client Secret below. TIDAL_COUNTRY_CODE selects the
# catalogue's country and defaults to US if it is left out.
#
# Deezer metadata uses its public catalogue. Tidal link imports also need a
# Tidal subscriber sign-in in the Import dialog. Other link imports use
# YouTube; the desktop yt-dlp, FFmpeg and Deno paths below override the
# copies supplied with normal Wave builds.
SPOTIFY_CLIENT_ID=
SPOTIFY_CLIENT_SECRET=
TIDAL_CLIENT_ID=
TIDAL_CLIENT_SECRET=
# TIDAL_COUNTRY_CODE=US
# YTDLP_PATH=
# FFMPEG_PATH=
# DENO_PATH=
#
# A video that asks for a sign-in (age-restricted, or YouTube's bot check) only
# downloads with cookies from an account that can watch it. Set one of these and
# download the song again. Firefox works best on Windows; Chrome and Edge
# encrypt their cookies, so export a cookies.txt for those.
# YTDLP_COOKIES_FROM_BROWSER=firefox
# YTDLP_COOKIES=
#
{}{}
",
        crate::spotify::redirect_uri(),
        discord,
        api
    )
}

pub fn config_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(library_root(app)?.join(CONFIG_DIR))
}

pub fn env_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join(ENV_FILE))
}

/// Writes a commented template when the file is absent, so there is something
/// to fill in rather than a path the user has to guess at.
pub fn ensure_env_file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let path = env_path(app)?;
    if !path.exists() {
        fs::write(&path, env_template())
            .map_err(|e| format!("could not write {}: {e}", path.display()))?;
    }
    Ok(path)
}

/// Fired when the config `.env` is written, so the dialog can re-check it.
pub const CONFIG_EVENT: &str = "config-changed";

/// The watcher stops when it is dropped, so it is kept for the app's life.
static WATCHER: Mutex<Option<notify::RecommendedWatcher>> = Mutex::new(None);

/// Re-checks the credentials and the tools whenever the `.env` is saved.
pub fn watch_config(app: &AppHandle) {
    let Ok(dir) = config_dir(app) else {
        return;
    };
    let _ = ensure_env_file(app);

    let handle = app.clone();
    let Ok(mut watcher) = notify::recommended_watcher(
        move |result: Result<notify::Event, notify::Error>| {
            let Ok(event) = result else {
                return;
            };
            if matches!(event.kind, notify::EventKind::Access(_)) {
                return;
            }
            let touched = event.paths.iter().any(|path| {
                path.file_name()
                    .map(|name| name.eq_ignore_ascii_case(ENV_FILE))
                    .unwrap_or(false)
            });
            if touched {
                let _ = handle.emit(CONFIG_EVENT, ());
            }
        },
    ) else {
        return;
    };

    if watcher
        .watch(&dir, notify::RecursiveMode::NonRecursive)
        .is_err()
    {
        return;
    }

    let mut slot = WATCHER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *slot = Some(watcher);
}

pub fn read_env<R: Runtime>(app: &AppHandle<R>) -> Env {
    let Ok(path) = env_path(app) else {
        return Env::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return Env::default();
    };
    parse_env(&raw)
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CredentialService {
    Spotify,
    Tidal,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCredentials {
    client_id: String,
    client_secret: String,
    country_code: String,
}

fn import_credentials(env: Env, service: CredentialService) -> ImportCredentials {
    match service {
        CredentialService::Spotify => ImportCredentials {
            client_id: env.client_id,
            client_secret: env.client_secret,
            country_code: String::new(),
        },
        CredentialService::Tidal => ImportCredentials {
            client_id: env.tidal_client_id,
            client_secret: env.tidal_client_secret,
            country_code: env.tidal_country_code,
        },
    }
}

#[tauri::command]
pub fn load_import_credentials(
    app: AppHandle,
    service: CredentialService,
) -> Result<ImportCredentials, String> {
    let path = ensure_env_file(&app)?;
    let raw = fs::read_to_string(path)
        .map_err(|error| format!("Could not read the config file: {error}"))?;
    Ok(import_credentials(parse_env(&raw), service))
}

fn update_credentials(
    raw: &str,
    service: CredentialService,
    client_id: &str,
    client_secret: &str,
    country_code: Option<&str>,
) -> Result<String, String> {
    let client_id = client_id.trim();
    let client_secret = client_secret.trim();
    if client_id.is_empty() || client_secret.is_empty() {
        return Err("Enter both the Client ID and Client Secret.".to_string());
    }
    if [client_id, client_secret]
        .iter()
        .any(|value| value.chars().any(char::is_control))
    {
        return Err("Credentials must not contain control characters.".to_string());
    }

    let (id_key, secret_key) = match service {
        CredentialService::Spotify => ("SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET"),
        CredentialService::Tidal => ("TIDAL_CLIENT_ID", "TIDAL_CLIENT_SECRET"),
    };
    let mut updates = vec![
        (id_key, format!("\"{client_id}\"")),
        (secret_key, format!("\"{client_secret}\"")),
    ];
    if service == CredentialService::Tidal {
        let country = country_code.unwrap_or_default().trim();
        if !country.is_empty() {
            if country.len() != 2 || !country.bytes().all(|byte| byte.is_ascii_alphabetic()) {
                return Err("Enter a two-letter Tidal country code.".to_string());
            }
            updates.push(("TIDAL_COUNTRY_CODE", country.to_ascii_uppercase()));
        }
    }

    let newline = if raw.contains("\r\n") { "\r\n" } else { "\n" };
    let mut updated = String::new();
    let mut written = vec![false; updates.len()];
    for line in raw.split_inclusive('\n') {
        let text = line.trim_end_matches(['\r', '\n']);
        let key = text.split_once('=').map(|(key, _)| key.trim());
        if let Some(index) = updates.iter().position(|(name, _)| Some(*name) == key) {
            if !written[index] {
                updated.push_str(&format!("{}={}", updates[index].0, updates[index].1));
                if line.ends_with('\n') {
                    updated.push_str(if line.ends_with("\r\n") { "\r\n" } else { "\n" });
                }
                written[index] = true;
            }
        } else {
            updated.push_str(line);
        }
    }
    for (index, (key, value)) in updates.iter().enumerate() {
        if !written[index] {
            if !updated.is_empty() && !updated.ends_with('\n') {
                updated.push_str(newline);
            }
            updated.push_str(&format!("{key}={value}{newline}"));
        }
    }
    Ok(updated)
}

static CONFIG_WRITE: Mutex<()> = Mutex::new(());

#[tauri::command]
pub fn save_import_credentials(
    app: AppHandle,
    service: CredentialService,
    client_id: String,
    client_secret: String,
    country_code: Option<String>,
) -> Result<(), String> {
    let _guard = CONFIG_WRITE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let path = ensure_env_file(&app)?;
    let raw = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read the config file: {error}"))?;
    let updated = update_credentials(&raw, service, &client_id, &client_secret, country_code.as_deref())?;
    if service == CredentialService::Spotify {
        let before = parse_env(&raw);
        let after = parse_env(&updated);
        if before.client_id != after.client_id || before.client_secret != after.client_secret {
            crate::spotify::forget_tokens(&app)?;
        }
    }
    let dir = path.parent().ok_or("Could not find the config folder.")?;
    let mut file = tempfile::NamedTempFile::new_in(dir)
        .map_err(|error| format!("Could not prepare the config file: {error}"))?;
    file.write_all(updated.as_bytes())
        .map_err(|error| format!("Could not write the config file: {error}"))?;
    file.persist(&path)
        .map_err(|error| format!("Could not save the config file: {}", error.error))?;
    Ok(())
}

fn parse_env(raw: &str) -> Env {
    let mut env = Env::default();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = unquote(value.trim());
        match key.trim() {
            "SPOTIFY_CLIENT_ID" => env.client_id = value,
            "SPOTIFY_CLIENT_SECRET" => env.client_secret = value,
            "TIDAL_CLIENT_ID" => env.tidal_client_id = value,
            "TIDAL_CLIENT_SECRET" => env.tidal_client_secret = value,
            "TIDAL_COUNTRY_CODE" => env.tidal_country_code = value,
            "YTDLP_PATH" => env.yt_dlp = Some(value),
            "FFMPEG_PATH" => env.ffmpeg = Some(value),
            "DENO_PATH" => env.deno = Some(value),
            "YTDLP_COOKIES" => env.cookies = Some(value),
            "YTDLP_COOKIES_FROM_BROWSER" => env.browser = Some(value),
            #[cfg(desktop)]
            "DISCORD_CLIENT_ID" => env.discord_client_id = Some(value),
            #[cfg(not(target_os = "android"))]
            "WAVE_API_PORT" => env.api_port = Some(value),
            _ => {}
        }
    }
    env
}

fn unquote(value: &str) -> String {
    let trimmed = value.trim();
    for quote in ['"', '\''] {
        if trimmed.len() >= 2 && trimmed.starts_with(quote) && trimmed.ends_with(quote) {
            return trimmed[1..trimmed.len() - 1].to_string();
        }
    }
    trimmed.to_string()
}

/// A client builder with the TLS settings this platform needs.
///
/// Android has no trust store Rust can read, and reqwest's rustls backend
/// would otherwise use rustls-platform-verifier, which needs a JVM that is not
/// wired up here: without one the first handshake panics, which is what killed
/// every request on a phone. Mozilla's own roots are used instead.
pub(crate) fn client_builder() -> reqwest::blocking::ClientBuilder {
    #[cfg(target_os = "android")]
    {
        let roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .filter_map(|der| reqwest::Certificate::from_der(der.as_ref()).ok());
        return reqwest::blocking::Client::builder().tls_certs_only(roots);
    }

    #[cfg(not(target_os = "android"))]
    reqwest::blocking::Client::builder()
}

/// The one HTTP client every source shares.
pub(crate) fn client() -> &'static reqwest::blocking::Client {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        client_builder()
            .user_agent("Wave/0.1")
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new())
    })
}

/// The seconds a service asked us to wait, from the `Retry-After` on a 429.
pub(crate) fn retry_after(response: &reqwest::blocking::Response) -> Option<u64> {
    response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse().ok())
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Percent-encodes a value, leaving only the characters a URL can carry bare.
pub(crate) fn encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// A wait said the way a person would, from a count of seconds.
pub(crate) fn wait_phrase(seconds: u64) -> String {
    let (count, unit) = match seconds {
        0..=1 => return "in a second".to_string(),
        2..=59 => return format!("in {seconds} seconds"),
        60..=3599 => (seconds.div_ceil(60), "minute"),
        3600..=86_399 => (seconds.div_ceil(3600), "hour"),
        _ => (seconds.div_ceil(86_400), "day"),
    };
    let plural = if count == 1 { "" } else { "s" };
    format!("in {count} {unit}{plural}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_env_file() {
        let env = parse_env(
            "\
# a comment
SPOTIFY_CLIENT_ID=abc
SPOTIFY_CLIENT_SECRET='shh'
TIDAL_CLIENT_ID=tidal-id
TIDAL_CLIENT_SECRET=tidal-secret
TIDAL_COUNTRY_CODE=gb
YTDLP_PATH=\"C:\\tools\\yt-dlp.exe\"
DENO_PATH=/usr/bin/deno
YTDLP_COOKIES_FROM_BROWSER=firefox
DISCORD_CLIENT_ID=1234567890
not a pair
",
        );

        assert_eq!(env.client_id, "abc");
        #[cfg(desktop)]
        assert_eq!(env.discord_client_id.as_deref(), Some("1234567890"));
        assert_eq!(env.client_secret, "shh");
        assert_eq!(env.yt_dlp.as_deref(), Some("C:\\tools\\yt-dlp.exe"));
        assert_eq!(env.deno.as_deref(), Some("/usr/bin/deno"));
        assert_eq!(env.browser.as_deref(), Some("firefox"));
        assert!(env.cookies.is_none());
        assert!(env.complete());
        assert!(env.tidal_complete());
        assert_eq!(env.tidal_country_code, "gb");
    }

    #[test]
    fn updates_credentials_without_disturbing_other_settings() {
        let raw = "# Keep this\r\nSPOTIFY_CLIENT_ID=old\r\nSPOTIFY_CLIENT_ID=duplicate\r\nSPOTIFY_CLIENT_SECRET=old\r\nTIDAL_COUNTRY_CODE=GB\r\nYTDLP_PATH=C:\\tools\\yt-dlp.exe\r\n";
        let updated = update_credentials(raw, CredentialService::Spotify, "new-id", "a\"secret", None).unwrap();
        let env = parse_env(&updated);
        assert_eq!(env.client_id, "new-id");
        assert_eq!(env.client_secret, "a\"secret");
        assert_eq!(env.tidal_country_code, "GB");
        assert_eq!(env.yt_dlp.as_deref(), Some("C:\\tools\\yt-dlp.exe"));
        assert_eq!(updated.matches("SPOTIFY_CLIENT_ID=").count(), 1);
        assert!(updated.starts_with("# Keep this\r\n"));

        let updated = update_credentials(&updated, CredentialService::Tidal, "tidal-id", "tidal-secret", Some("fr")).unwrap();
        let env = parse_env(&updated);
        assert_eq!(env.tidal_client_id, "tidal-id");
        assert_eq!(env.tidal_client_secret, "tidal-secret");
        assert_eq!(env.tidal_country_code, "FR");
        assert_eq!(env.client_id, "new-id");
        let updated = update_credentials(&updated, CredentialService::Tidal, "id", "secret", None).unwrap();
        assert_eq!(parse_env(&updated).tidal_country_code, "FR");
    }

    #[test]
    fn loads_only_the_selected_services_credentials() {
        let raw = "SPOTIFY_CLIENT_ID=spotify-id\nSPOTIFY_CLIENT_SECRET=spotify-secret\nTIDAL_CLIENT_ID=tidal-id\nTIDAL_CLIENT_SECRET=tidal-secret\nTIDAL_COUNTRY_CODE=GB\n";
        let spotify = import_credentials(parse_env(raw), CredentialService::Spotify);
        assert_eq!(spotify.client_id, "spotify-id");
        assert_eq!(spotify.client_secret, "spotify-secret");
        assert!(spotify.country_code.is_empty());
        let tidal = import_credentials(parse_env(raw), CredentialService::Tidal);
        assert_eq!(tidal.client_id, "tidal-id");
        assert_eq!(tidal.client_secret, "tidal-secret");
        assert_eq!(tidal.country_code, "GB");
    }

    #[test]
    fn rejects_invalid_credentials_and_country_codes() {
        assert!(update_credentials("", CredentialService::Spotify, "", "secret", None).is_err());
        assert!(update_credentials("", CredentialService::Spotify, "id", "secret\nOTHER=value", None).is_err());
        assert!(update_credentials("", CredentialService::Tidal, "id", "secret", Some("GBR")).is_err());
    }

    #[test]
    fn the_template_says_how_to_get_cookies() {
        let template = env_template();
        assert!(template.contains("YTDLP_COOKIES_FROM_BROWSER="));
        assert!(template.contains("YTDLP_COOKIES="));
        assert_eq!(template.contains("DISCORD_CLIENT_ID="), cfg!(desktop));
    }

    #[test]
    #[cfg(not(target_os = "android"))]
    fn reads_the_api_port() {
        let env = parse_env("WAVE_API_PORT=45680\n");
        assert_eq!(env.api_port.as_deref(), Some("45680"));

        let absent = parse_env("SPOTIFY_CLIENT_ID=abc\n");
        assert!(absent.api_port.is_none());
    }

    #[test]
    fn the_template_documents_the_api() {
        let template = env_template();
        assert_eq!(template.contains("WAVE_API_PORT="), cfg!(not(target_os = "android")));
        assert_eq!(template.contains("127.0.0.1"), cfg!(not(target_os = "android")));
        assert!(!template.contains("WAVE_API=0"));
    }

    #[test]
    fn says_a_wait_the_way_a_person_would() {
        assert_eq!(wait_phrase(0), "in a second");
        assert_eq!(wait_phrase(45), "in 45 seconds");
        assert_eq!(wait_phrase(60), "in 1 minute");
        assert_eq!(wait_phrase(119), "in 2 minutes");
        assert_eq!(wait_phrase(3600), "in 1 hour");
        assert_eq!(wait_phrase(48_000), "in 14 hours");
        assert_eq!(wait_phrase(86_400), "in 1 day");
    }

    #[test]
    fn quotes_the_redirect_uri_the_way_spotify_wants_it() {
        // The template has to carry it, or the user has nothing to paste.
        assert!(env_template().contains(&crate::spotify::redirect_uri()));
    }

    #[test]
    fn encodes_what_a_url_cannot_carry_bare() {
        assert_eq!(encode("a b/c"), "a%20b%2Fc");
        assert_eq!(encode("keep-me.~_"), "keep-me.~_");
    }
}
