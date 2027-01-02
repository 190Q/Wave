use std::fs;
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Wry};

const SHARE_LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Clone)]
struct AndroidShare(PluginHandle<Wry>);

#[derive(Serialize)]
struct Text<'a> {
    text: &'a str,
}

#[derive(Serialize)]
struct File<'a> {
    path: &'a str,
}

#[derive(Serialize)]
struct RenderAudio<'a> {
    source: &'a str,
    target: &'a str,
    cuts: &'a [crate::catalog::AudioCut],
}

pub fn init() -> TauriPlugin<Wry> {
    Builder::new("wave-share")
        .setup(|app, api| {
            let handle = api.register_android_plugin("com.wave.app", "SharePlugin")?;
            app.manage(AndroidShare(handle));
            Ok(())
        })
        .build()
}

#[tauri::command]
pub async fn share_text(app: AppHandle, text: String) -> Result<(), String> {
    let handle = app.state::<AndroidShare>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        handle.0.run_mobile_plugin::<serde_json::Value>("shareText", Text { text: &text })
            .map(|_| ())
            .map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn share_wavelist(
    app: AppHandle,
    name: String,
    track_ids: Vec<String>,
    playlist_id: Option<String>,
) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let root = app.path().app_cache_dir().map_err(|error| error.to_string())?.join("wave-shares");
        fs::create_dir_all(&root).map_err(|error| format!("Could not prepare the share: {error}"))?;
        clean_old_shares(&root);
        let dir = tempfile::Builder::new().prefix("playlist-").tempdir_in(&root)
            .map_err(|error| format!("Could not prepare the share: {error}"))?;
        let path = dir.path().join(format!("{}.wavelist", safe_name(&name)));
        match playlist_id {
            Some(id) => crate::transfer::export_playlist(&app, &path, &id)?,
            None => crate::transfer::export(&app, &path, name, &track_ids)?,
        };
        let path = path.to_string_lossy();
        app.state::<AndroidShare>().0.run_mobile_plugin::<serde_json::Value>("shareFile", File { path: &path })
            .map_err(|error| error.to_string())?;
        let _ = dir.keep();
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn share_song_audio(app: AppHandle, track_id: String) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let root = app.path().app_cache_dir().map_err(|error| error.to_string())?.join("wave-shares");
        fs::create_dir_all(&root).map_err(|error| format!("Could not prepare the share: {error}"))?;
        clean_old_shares(&root);
        let dir = tempfile::Builder::new().prefix("song-").tempdir_in(&root)
            .map_err(|error| format!("Could not prepare the share: {error}"))?;
        let path = crate::song_share::export_to_directory(
            &app, &app.state::<crate::catalog::Catalog>(), &track_id, dir.path(),
        )?;
        let path = path.to_string_lossy();
        app.state::<AndroidShare>().0.run_mobile_plugin::<serde_json::Value>("shareFile", File { path: &path })
            .map_err(|error| error.to_string())?;
        let _ = dir.keep();
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

pub(crate) fn render_song_audio(
    app: &AppHandle,
    source: &str,
    target: &Path,
    cuts: &[crate::catalog::AudioCut],
) -> Result<(), String> {
    let target = target.to_string_lossy();
    app.state::<AndroidShare>().0.run_mobile_plugin::<serde_json::Value>(
        "renderAudio", RenderAudio { source, target: &target, cuts },
    ).map(|_| ()).map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn share_analytics_window(
    app: AppHandle,
    name: String,
    from: i64,
    to: i64,
) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let analytics = app.state::<crate::analytics::Analytics>();
        let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
        let bytes = crate::analytics_transfer::snapshot_window_bytes(&analytics, from, to, &cache)?;
        share_bytes(&app, &name, "db", &bytes)
    }).await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn copy_swell_image(app: AppHandle, data: String) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let bytes = crate::swell_share::png_bytes(&data)?;
        let root = app.path().app_cache_dir().map_err(|error| error.to_string())?.join("wave-clipboard");
        fs::create_dir_all(&root).map_err(|error| format!("Could not copy the image: {error}"))?;
        let dir = tempfile::Builder::new().prefix("swell-").tempdir_in(&root)
            .map_err(|error| format!("Could not copy the image: {error}"))?;
        let path = dir.path().join("Wave Swell.png");
        fs::write(&path, bytes).map_err(|error| format!("Could not copy the image: {error}"))?;
        let path = path.to_string_lossy();
        app.state::<AndroidShare>().0.run_mobile_plugin::<serde_json::Value>("copyImage", File { path: &path })
            .map_err(|error| error.to_string())?;
        let _ = dir.keep();
        clean_old_shares(&root);
        Ok(())
    }).await.map_err(|error| error.to_string())?
}

fn share_bytes(app: &AppHandle, name: &str, extension: &str, bytes: &[u8]) -> Result<(), String> {
    let root = app.path().app_cache_dir().map_err(|error| error.to_string())?.join("wave-shares");
    fs::create_dir_all(&root).map_err(|error| format!("Could not prepare the share: {error}"))?;
    clean_old_shares(&root);
    let dir = tempfile::Builder::new().prefix("swell-").tempdir_in(&root)
        .map_err(|error| format!("Could not prepare the share: {error}"))?;
    let path = dir.path().join(format!("{}.{}", safe_name(name), extension));
    fs::write(&path, bytes).map_err(|error| format!("Could not prepare the share: {error}"))?;
    let path = path.to_string_lossy();
    app.state::<AndroidShare>().0.run_mobile_plugin::<serde_json::Value>("shareFile", File { path: &path })
        .map_err(|error| error.to_string())?;
    let _ = dir.keep();
    Ok(())
}

fn clean_old_shares(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_dir())
            && entry.metadata().and_then(|meta| meta.modified())
                .ok().and_then(|time| time.elapsed().ok()).is_some_and(|age| age > SHARE_LIFETIME)
        {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

fn safe_name(name: &str) -> String {
    let mut safe = String::new();
    for character in name.chars() {
        let character = if character.is_control() || "<>:\"/\\|?*".contains(character) { '_' } else { character };
        if safe.len() + character.len_utf8() > 180 { break }
        safe.push(character);
    }
    let safe = safe.trim_end_matches(['.', ' ']);
    if safe.is_empty() { "Playlist".to_string() } else { safe.to_string() }
}
