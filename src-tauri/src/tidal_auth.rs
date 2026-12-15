use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_secure_storage::{OptionsRequest, SecureStorageExt};

use crate::source::now_ms;

const KEY: &str = "tidal-subscriber-session";
const TOKEN_URL: &str = "https://auth.tidal.com/v1/oauth2/token";
const MARGIN_MS: u64 = 60_000;

static SESSION_LOCK: Mutex<()> = Mutex::new(());
static PENDING: Mutex<Option<(tidalrs::PkcePending, String)>> = Mutex::new(None);

pub(crate) fn cancel_profile_sign_in() {
    *PENDING.lock().unwrap_or_else(|error| error.into_inner()) = None;
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Session {
    pub access_token: String,
    refresh_token: String,
    pub country: String,
    expires_at_ms: u64,
}

fn options(app: &AppHandle, data: Option<String>) -> OptionsRequest {
    OptionsRequest {
        prefixed_key: Some(crate::profiles::secure_key(app, KEY)),
        data,
        sync: None,
        keychain_access: None,
    }
}

#[cfg(windows)]
fn windows_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    crate::profiles::data_dir(app).map(|path| path.join("tidal-session.bin"))
        .map_err(|_| "Could not locate the protected Tidal session.".to_string())
}

fn read(app: &AppHandle) -> Result<Option<Session>, String> {
    #[cfg(windows)]
    let data = match crate::tidal_windows_storage::read(&windows_path(app)?)? {
        Some(data) => Some(data),
        None if crate::profiles::active_id(app) == "default" => app.secure_storage().get_item(app.clone(), options(app, None))
            .map_err(|_| "Could not read the older Tidal session from Windows Credential Manager.".to_string())?.data,
        None => None,
    };
    #[cfg(not(windows))]
    let data = app.secure_storage().get_item(app.clone(), options(app, None))
        .map_err(|_| "Could not read the protected Tidal session.".to_string())?.data;
    match data.filter(|value| !value.is_empty()) {
        Some(data) => serde_json::from_str(&data)
            .map(Some).map_err(|_| "The saved Tidal session is invalid. Sign in again.".to_string()),
        None => Ok(None),
    }
}

fn save(app: &AppHandle, session: Option<&Session>) -> Result<(), String> {
    let data = session.map(serde_json::to_string).transpose()
        .map_err(|_| "Could not prepare the Tidal session.")?;
    #[cfg(windows)]
    {
        let path = windows_path(app)?;
        if let Some(data) = &data {
            crate::tidal_windows_storage::write(&path, Some(data))?;
            if crate::profiles::active_id(app) == "default" {
                app.secure_storage().remove_item(app.clone(), options(app, None))
                    .map_err(|_| "The Tidal session was saved, but the older session could not be removed from Windows Credential Manager.".to_string())?;
            }
        } else {
            if crate::profiles::active_id(app) == "default" {
                app.secure_storage().remove_item(app.clone(), options(app, None))
                    .map_err(|_| "Could not remove the older Tidal session from Windows Credential Manager.".to_string())?;
            }
            crate::tidal_windows_storage::write(&path, None)?;
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(data) = &data {
            app.secure_storage().set_item(app.clone(), options(app, Some(data.clone())))
                .map_err(|_| "Could not save the protected Tidal session.".to_string())?;
        } else {
            app.secure_storage().remove_item(app.clone(), options(app, None))
                .map_err(|_| "Could not remove the protected Tidal session.".to_string())?;
        }
        let saved = app.secure_storage().get_item(app.clone(), options(app, None))
            .map_err(|_| "Could not verify the protected Tidal session.".to_string())?.data;
        if saved.filter(|value| !value.is_empty()) != data {
            return Err("Could not verify the protected Tidal session.".to_string());
        }
    }
    Ok(())
}

fn credentials() -> Result<tidlers::auth::pkce::PkceConfig, String> {
    tidlers::auth::pkce::PkceConfig::try_default()
        .map_err(|_| "Could not prepare Tidal sign-in.".to_string())
}

fn response_session(value: &serde_json::Value, previous: Option<&Session>) -> Result<Session, String> {
    let access_token = value["access_token"].as_str().filter(|value| !value.is_empty())
        .ok_or("Tidal returned an incomplete subscriber session.")?.to_string();
    let refresh_token = value["refresh_token"].as_str().filter(|value| !value.is_empty())
        .map(str::to_string).or_else(|| previous.map(|session| session.refresh_token.clone()))
        .ok_or("Tidal returned no refresh token.")?;
    let country = value["user"]["countryCode"].as_str()
        .or_else(|| value["countryCode"].as_str())
        .map(str::to_string).or_else(|| previous.map(|session| session.country.clone()))
        .filter(|country| country.len() == 2 && country.bytes().all(|byte| byte.is_ascii_alphabetic()))
        .ok_or("Tidal returned no valid account country.")?;
    let lifetime = value["expires_in"].as_u64().filter(|seconds| *seconds > 0)
        .ok_or("Tidal returned an incomplete subscriber session.")?;
    Ok(Session {
        access_token,
        refresh_token,
        country: country.to_uppercase(),
        expires_at_ms: now_ms().saturating_add(lifetime.saturating_mul(1000)),
    })
}

pub(crate) fn session(app: &AppHandle) -> Result<Session, String> {
    let _work = crate::profiles::Work::start();
    let _guard = SESSION_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let session = read(app)?.ok_or("Sign in to a Tidal subscriber account first.")?;
    ensure_session(session, refresh, |refreshed| save(app, Some(refreshed)))
}

fn ensure_session(
    session: Session,
    refresh: impl FnOnce(&Session) -> Result<Session, String>,
    save: impl FnOnce(&Session) -> Result<(), String>,
) -> Result<Session, String> {
    if session.expires_at_ms > now_ms().saturating_add(MARGIN_MS) {
        return Ok(session);
    }
    let refreshed = refresh(&session)?;
    save(&refreshed)?;
    Ok(refreshed)
}

fn refresh(session: &Session) -> Result<Session, String> {
    let config = credentials()?;
    let response = crate::tidal::client()?.post(TOKEN_URL)
        .timeout(Duration::from_secs(30))
        .basic_auth(&config.client_id, Some(&config.client_secret))
        .form(&[("grant_type", "refresh_token"), ("refresh_token", &session.refresh_token)])
        .send().map_err(|_| "Could not reach Tidal to refresh the subscriber session.")?;
    if !response.status().is_success() {
        return Err("Tidal could not refresh the subscriber session. Sign in again.".to_string());
    }
    let value: serde_json::Value = response.json()
        .map_err(|_| "Tidal returned an unreadable subscriber session.")?;
    response_session(&value, Some(session))
}

#[tauri::command]
pub fn tidal_auth_start() -> Result<String, String> {
    let _work = crate::profiles::Work::try_start()?;
    let config = credentials()?;
    let pending = tidalrs::auth::generate_pkce_pending(config.redirect_uri);
    let state = uuid::Uuid::new_v4().to_string();
    let url = tidalrs::auth::pkce_authorization_url(&config.client_id, &pending)
        .map_err(|_| "Could not prepare Tidal sign-in.")?;
    let mut url = reqwest::Url::parse(&url).map_err(|_| "Could not prepare Tidal sign-in.")?;
    url.query_pairs_mut().append_pair("state", &state);
    *PENDING.lock().unwrap_or_else(|error| error.into_inner()) = Some((pending, state));
    Ok(url.into())
}

#[tauri::command]
pub async fn tidal_auth_finish(app: AppHandle, redirect_url: String) -> Result<bool, String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        finish(&app, &redirect_url)
    }).await
        .map_err(|_| "Tidal sign-in stopped unexpectedly.".to_string())?
}

fn finish(app: &AppHandle, redirect: &str) -> Result<bool, String> {
    let _work = crate::profiles::Work::start();
    let _guard = SESSION_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let (pending, state) = PENDING.lock().unwrap_or_else(|error| error.into_inner()).take()
        .ok_or("Start Tidal sign-in again.")?;
    let actual = reqwest::Url::parse(redirect.trim()).map_err(|_| "Paste the complete Tidal redirect URL.")?;
    let expected = reqwest::Url::parse(&pending.redirect_uri).map_err(|_| "Could not validate the Tidal redirect.")?;
    if actual.scheme() != expected.scheme() || actual.host_str() != expected.host_str()
        || actual.port_or_known_default() != expected.port_or_known_default()
        || actual.path() != expected.path() || !actual.username().is_empty()
        || actual.password().is_some()
    {
        return Err("That is not the expected Tidal redirect URL.".to_string());
    }
    let params: Vec<_> = actual.query_pairs().collect();
    if !params.iter().any(|(key, value)| key == "state" && value == &state) {
        return Err("The Tidal sign-in session does not match. Start again.".to_string());
    }
    let code = params.iter().find(|(key, _)| key == "code").map(|(_, value)| value.as_ref())
        .filter(|value| !value.is_empty()).ok_or("Tidal did not return an authorisation code.")?;
    let config = credentials()?;
    let response = crate::tidal::client()?.post(TOKEN_URL)
        .timeout(Duration::from_secs(30))
        .form(&[
            ("code", code), ("client_id", config.client_id.as_str()),
            ("grant_type", "authorization_code"), ("redirect_uri", pending.redirect_uri.as_str()),
            ("scope", "r_usr+w_usr+w_sub"), ("code_verifier", pending.code_verifier.as_str()),
            ("client_unique_key", pending.client_unique_key.as_str()),
        ]).send().map_err(|_| "Could not reach Tidal to complete sign-in.")?;
    if !response.status().is_success() {
        return Err("Tidal refused the subscriber sign-in. Start again.".to_string());
    }
    let value: serde_json::Value = response.json()
        .map_err(|_| "Tidal returned an unreadable subscriber session.")?;
    let session = response_session(&value, None)?;
    save(app, Some(&session))?;
    Ok(true)
}

#[tauri::command]
pub async fn tidal_auth_status(app: AppHandle) -> Result<bool, String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        Ok(read(&app)?.is_some())
    }).await.map_err(|_| "Could not check the Tidal session.".to_string())?
}

#[tauri::command]
pub async fn tidal_auth_sign_out(app: AppHandle) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let _guard = SESSION_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        *PENDING.lock().unwrap_or_else(|error| error.into_inner()) = None;
        save(&app, None)
    }).await.map_err(|_| "Could not sign out of Tidal.".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn refresh_preserves_or_rotates_the_refresh_token_and_country() {
        let initial = response_session(&json!({
            "access_token": "first", "refresh_token": "old", "expires_in": 3600,
            "user": {"countryCode": "gb"}
        }), None).unwrap();
        assert_eq!(initial.country, "GB");
        let refreshed = response_session(&json!({
            "access_token": "second", "expires_in": 3600
        }), Some(&initial)).unwrap();
        assert_eq!(refreshed.refresh_token, "old");
        assert_eq!(refreshed.country, "GB");
        let rotated = response_session(&json!({
            "access_token": "third", "refresh_token": "new", "expires_in": 3600
        }), Some(&refreshed)).unwrap();
        assert_eq!(rotated.refresh_token, "new");
        assert!(response_session(&json!({"access_token": "missing"}), None).is_err());
    }

    #[test]
    fn expired_sessions_are_saved_after_refresh_and_kept_on_failure() {
        let saved = Session {
            access_token: "old access".into(),
            refresh_token: "old refresh".into(),
            country: "GB".into(),
            expires_at_ms: 0,
        };
        let mut persisted = None;
        let refreshed = ensure_session(saved.clone(), |previous| {
            response_session(&json!({
                "access_token": "new access", "refresh_token": "new refresh", "expires_in": 3600
            }), Some(previous))
        }, |session| {
            persisted = Some(session.clone());
            Ok(())
        }).unwrap();
        assert_eq!(refreshed.refresh_token, "new refresh");
        assert_eq!(persisted.unwrap().refresh_token, "new refresh");

        let result = ensure_session(saved, |_| Err("offline".into()), |_| {
            panic!("a failed refresh must not replace the saved session")
        });
        assert!(result.is_err());
        ensure_session(refreshed, |_| panic!("a valid session must not refresh"), |_| Ok(())).unwrap();
    }
}
