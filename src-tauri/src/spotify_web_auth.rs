use tauri::AppHandle;
use tauri::Manager;
#[cfg(not(windows))]
use tauri_plugin_secure_storage::{OptionsRequest, SecureStorageExt};

static SESSION_REVISION: std::sync::Mutex<u64> = std::sync::Mutex::new(0);
static SESSION_CLIENT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) fn change_profile() {
    let mut revision = SESSION_REVISION.lock().unwrap_or_else(|error| error.into_inner());
    *revision = revision.wrapping_add(1);
}

#[cfg(not(windows))]
const KEY: &str = "spotify-web-session";
#[cfg(desktop)]
const WINDOW: &str = "spotify-sign-in";
#[cfg(desktop)]
const LOGIN_URL: &str = "https://accounts.spotify.com/login?continue=https%3A%2F%2Fopen.spotify.com%2F";

#[cfg(desktop)]
fn allowed_navigation(url: &reqwest12::Url) -> bool {
    url.scheme() == "https"
        && url.domain().is_some_and(|host| host != "localhost" && !host.ends_with(".localhost"))
}

#[cfg(not(windows))]
fn options(app: &AppHandle, data: Option<String>) -> OptionsRequest {
    OptionsRequest {
        prefixed_key: Some(crate::profiles::secure_key(app, KEY)),
        data,
        sync: None,
        keychain_access: None,
    }
}

#[cfg(windows)]
fn path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    crate::profiles::data_dir(app).map(|path| path.join("spotify-session.bin"))
        .map_err(|_| "Could not locate the protected Spotify session.".to_string())
}

pub fn read(app: &AppHandle) -> Result<Option<String>, String> {
    #[cfg(windows)]
    let data = crate::tidal_windows_storage::read(&path(app)?)
        .map_err(|error| error.replace("Tidal", "Spotify"))?;
    #[cfg(not(windows))]
    let data = app.secure_storage().get_item(app.clone(), options(app, None))
        .map_err(|_| "Could not read the protected Spotify session.".to_string())?.data;
    Ok(data.filter(|value| !value.is_empty()))
}

fn save(app: &AppHandle, value: Option<&str>) -> Result<(), String> {
    #[cfg(windows)]
    {
        crate::tidal_windows_storage::write(&path(app)?, value)
            .map_err(|error| error.replace("Tidal", "Spotify"))?;
    }
    #[cfg(not(windows))]
    {
        if let Some(value) = value {
            app.secure_storage().set_item(app.clone(), options(app, Some(value.to_string())))
                .map_err(|_| "Could not save the protected Spotify session.".to_string())?;
        } else {
            app.secure_storage().remove_item(app.clone(), options(app, None))
                .map_err(|_| "Could not remove the protected Spotify session.".to_string())?;
        }
        if read(app)?.as_deref() != value {
            return Err("Could not verify the protected Spotify session.".to_string());
        }
    }
    Ok(())
}

pub fn account_session(app: &AppHandle) -> Result<(u64, Option<String>), String> {
    let revision = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok((*revision, read(app)?))
}

pub(crate) fn session_is_current(expected: u64) -> bool {
    *SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) == expected
}

fn can_save_renewed_cookie(revision: u64, expected: u64, current: Option<&str>, previous: &str) -> bool {
    revision == expected && current == Some(previous)
}

pub fn save_renewed_cookie(app: &AppHandle, expected: u64, previous: &str, renewed: &str) -> Result<(), String> {
    let revision = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if can_save_renewed_cookie(*revision, expected, read(app)?.as_deref(), previous) {
        save(app, Some(renewed))?;
    }
    Ok(())
}

pub async fn saved_client(app: &AppHandle) -> Result<Option<(u64, crate::spotify_web::WebClient)>, String> {
    let _work = crate::profiles::Work::start();
    let _guard = SESSION_CLIENT_LOCK.lock().await;
    let read_app = app.clone();
    let (revision, cookie) = tauri::async_runtime::spawn_blocking(move || account_session(&read_app))
        .await.map_err(|_| "Could not read Spotify sign-in.")??;
    let Some(cookie) = cookie else {
        return Ok(None);
    };
    let client = crate::spotify_web::WebClient::from_saved(app, revision, &cookie).await?;
    Ok(Some((revision, client)))
}

pub fn save_account(app: &AppHandle, expected: u64, account: crate::spotify::SpotifyAccount) -> Result<bool, String> {
    let revision = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if *revision != expected {
        return Ok(false);
    }
    app.state::<crate::state::Store>().update_saved(app, |state| state.spotify_account = Some(account))?;
    Ok(true)
}

#[cfg(desktop)]
pub async fn connect(app: &AppHandle) -> Result<Option<String>, String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    let work = crate::profiles::Work::try_start()?;
    let revision = *SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        if app.get_webview_window(WINDOW).is_some() {
            return Err("A Spotify sign-in is already open.".to_string());
        }
        let url = LOGIN_URL.parse()
            .map_err(|_| "Could not open Spotify sign-in.")?;
        let cache = crate::profiles::cache_dir(&app)
            .map_err(|_| "Could not prepare the Spotify sign-in window.")?
            .join("spotify-sign-in");
        let window = WebviewWindowBuilder::new(&app, WINDOW, WebviewUrl::External(url))
            .title("Sign in to Spotify")
            .inner_size(500.0, 720.0)
            .data_directory(cache)
            .incognito(true)
            .on_navigation(allowed_navigation)
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build().map_err(|_| "Could not open the Spotify sign-in window.")?;
        if *SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) != revision {
            let _ = window.close();
            return Ok(None);
        }
        let spotify_url: reqwest12::Url = "https://open.spotify.com/".parse()
            .map_err(|_| "Could not check Spotify sign-in.")?;
        let started = std::time::Instant::now();
        while started.elapsed() < std::time::Duration::from_secs(300) {
            if app.get_webview_window(WINDOW).is_none() {
                return Ok(None);
            }
            if let Ok(cookies) = window.cookies_for_url(spotify_url.clone()) {
                if let Some(cookie) = cookies.iter().find(|cookie| cookie.name() == "sp_dc")
                    .map(|cookie| cookie.value().to_string()).filter(|value| !value.is_empty())
                {
                    if let Ok(client) = tauri::async_runtime::block_on(crate::spotify_web::WebClient::new(Some(&cookie))) {
                        let cookie = client.renewed_cookie().unwrap_or(&cookie).to_string();
                        if app.get_webview_window(WINDOW).is_none() {
                            return Ok(None);
                        }
                        let mut current = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                        if *current != revision || app.get_webview_window(WINDOW).is_none() {
                            return Ok(None);
                        }
                        *current += 1;
                        let result = app.state::<crate::state::Store>()
                            .update_saved(&app, |state| state.spotify_account = None)
                            .and_then(|_| save(&app, Some(&cookie)));
                        let _ = window.close();
                        result?;
                        return Ok(Some(cookie));
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(2));
        }
        let _ = window.close();
        Err("Spotify sign-in timed out. Try again.".to_string())
    }).await.map_err(|_| "Spotify sign-in stopped unexpectedly.".to_string())?
}

#[cfg(target_os = "android")]
#[derive(Clone)]
struct AndroidSignIn(tauri::plugin::PluginHandle<tauri::Wry>);

#[cfg(target_os = "android")]
pub fn android_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("wave-spotify-sign-in")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.wave.app", "SpotifySignInPlugin")?;
            app.manage(AndroidSignIn(handle));
            Ok(())
        })
        .build()
}

#[cfg(target_os = "android")]
#[derive(serde::Deserialize)]
struct AndroidSignInResult {
    cookie: Option<String>,
}

#[cfg(target_os = "android")]
pub async fn connect(app: &AppHandle) -> Result<Option<String>, String> {
    let _work = crate::profiles::Work::try_start()?;
    let revision = *SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let handle = app.state::<AndroidSignIn>().inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        handle.0.run_mobile_plugin::<AndroidSignInResult>("start", serde_json::json!({ "revision": revision }))
    }).await.map_err(|_| "Spotify sign-in stopped unexpectedly.".to_string())?
        .map_err(|_| "Could not open Spotify sign-in. Check that Android System WebView is up to date.".to_string())?;
    let Some(cookie) = result.cookie.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if *SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) != revision {
        return Ok(None);
    }
    let client = crate::spotify_web::WebClient::new(Some(&cookie)).await
        .map_err(|_| "Spotify sign-in could not be verified. Try connecting again.".to_string())?;
    let cookie = client.renewed_cookie().unwrap_or(&cookie).to_string();
    let app = app.clone();
    let work = crate::profiles::Work::start();
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let mut current = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if *current != revision {
            return Ok(None);
        }
        *current += 1;
        app.state::<crate::state::Store>()
            .update_saved(&app, |state| state.spotify_account = None)?;
        save(&app, Some(&cookie))?;
        Ok(Some(cookie))
    }).await.map_err(|_| "Could not save Spotify sign-in.".to_string())?
}

#[cfg(all(not(desktop), not(target_os = "android")))]
pub async fn connect(_app: &AppHandle) -> Result<Option<String>, String> {
    Err("Spotify account sign-in is not available on this device yet. Public Spotify links still work.".to_string())
}

#[tauri::command]
pub async fn spotify_connect(app: AppHandle) -> Result<bool, String> {
    Ok(connect(&app).await?.is_some())
}

#[tauri::command]
pub async fn spotify_cancel_sign_in(app: AppHandle) -> Result<(), String> {
    let _revision = {
        let mut revision = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *revision += 1;
        *revision
    };
    #[cfg(desktop)]
    {
        if let Some(window) = app.get_webview_window(WINDOW) {
            window.close().map_err(|_| "Could not close Spotify sign-in.")?;
        }
    }
    #[cfg(target_os = "android")]
    {
        let handle = app.state::<AndroidSignIn>().inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            handle.0.run_mobile_plugin::<serde_json::Value>("cancel", serde_json::json!({ "revision": _revision }))
        }).await.map_err(|_| "Could not cancel Spotify sign-in.".to_string())?
            .map_err(|_| "Could not cancel Spotify sign-in.".to_string())?;
    }
    #[cfg(all(not(desktop), not(target_os = "android")))]
    let _ = app;
    Ok(())
}

#[tauri::command]
pub async fn spotify_sign_out(app: AppHandle) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    spotify_cancel_sign_in(app.clone()).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let mut revision = SESSION_REVISION.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        *revision += 1;
        app.state::<crate::state::Store>().update_saved(&app, |state| state.spotify_account = None)?;
        save(&app, None)
    }).await
        .map_err(|_| "Could not sign out of Spotify.".to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn renewal_cannot_restore_a_signed_out_or_replaced_session() {
        assert!(super::can_save_renewed_cookie(1, 1, Some("old"), "old"));
        assert!(!super::can_save_renewed_cookie(2, 1, Some("old"), "old"));
        assert!(!super::can_save_renewed_cookie(1, 1, None, "old"));
        assert!(!super::can_save_renewed_cookie(1, 1, Some("new account"), "old"));
    }

    #[cfg(desktop)]
    #[test]
    fn sign_in_navigation_excludes_local_origins() {
        for url in ["http://open.spotify.com", "https://localhost", "https://tauri.localhost", "https://127.0.0.1", "https://[::1]"] {
            assert!(!super::allowed_navigation(&url.parse().unwrap()));
        }
        assert!(super::allowed_navigation(&"https://accounts.spotify.com".parse().unwrap()));
    }

    #[cfg(desktop)]
    #[test]
    fn sign_in_opens_the_login_page() {
        let url: reqwest12::Url = super::LOGIN_URL.parse().unwrap();
        assert_eq!(url.host_str(), Some("accounts.spotify.com"));
        assert_eq!(url.path(), "/login");
        assert!(super::allowed_navigation(&url));
    }
}
