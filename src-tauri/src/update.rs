//! Checking for a newer release and installing it.
//!
//! Releases are read from GitHub's releases API, and the latest release's
//! installer is used to update Wave without leaving the app.
//!
//! Windows and Linux install their matching release, while Android hands the
//! download to the system installer for confirmation.

use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::state::Store;

#[cfg(any(target_os = "linux", test))]
#[path = "linux_update.rs"]
mod linux;

const RELEASES_URL: &str = "https://api.github.com/repos/190Q/Wave/releases";
const RELEASES_PER_PAGE: usize = 100;

/// How long a metadata request may take before it is given up on.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// The size of each read while the installer downloads.
const CHUNK: usize = 64 * 1024;

/// Sent with the bytes received so far while the installer downloads.
const UPDATE_PROGRESS_EVENT: &str = "update-progress";
const UPDATE_OFFER_EVENT: &str = "update-offer";

/// A newer release the app can offer to install.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateInfo {
    /// The release version, without a leading `v`.
    pub version: String,
    /// The release page, for a manual download.
    pub url: String,
    /// Release notes from every stable release since the installed version.
    pub features: Vec<String>,
    /// When the release was published, as RFC 3339.
    pub published_at: String,
    /// The installer for this platform, empty when the release carries none.
    pub asset_name: String,
    /// Where that installer can be downloaded from.
    pub asset_url: String,
    /// True when Wave can install it itself rather than leaving it to the user.
    pub automatic: bool,
}

fn valid_asset_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

/// What the front end is told while the installer downloads.
#[derive(Clone, Serialize)]
struct Progress {
    received: u64,
    total: u64,
    installing: bool,
}

/// A GitHub release, in the shape the API returns it.
#[derive(Deserialize, Default)]
struct Release {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

/// One file attached to a release.
#[derive(Debug, Clone, Deserialize, Default)]
struct Asset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    browser_download_url: String,
}

/// A client for one check or one download. A whole-request timeout is set on
/// the metadata call instead, so a long installer download is not cut short.
///
/// A fresh one each time: the client owns a thread of its own, and one whose
/// thread has died fails every later call with the same panic.
fn client() -> Result<reqwest::blocking::Client, String> {
    crate::source::client_builder()
        .connect_timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| format!("the update client could not be built: {error}"))
}

/// Checks for a newer release and keeps the newest offer seen.
///
/// A release that is no newer than the running version clears the offer, and a
/// reading older than the one already stored never replaces it.
fn check(app: &AppHandle) -> Result<Option<UpdateInfo>, String> {
    let store = app.state::<Store>();
    let current = app.package_info().version.to_string();
    let Some(info) = latest_update(&client()?, &current, RELEASES_URL)? else {
        // The app has caught up, so the offer no longer stands.
        store.update_saved(app, |state| state.update = None)?;
        return Ok(None);
    };

    let saved = store.update_saved(app, |state| {
        #[cfg(target_os = "linux")]
        if state.update.as_ref().is_some_and(|stored| {
            !stored.asset_name.is_empty() && !linux::matches_install(&stored.asset_name)
        }) {
            state.update = None;
        }
        state.update = Some(merge_offer(state.update.take(), info));
    })?;
    Ok(saved.update)
}

fn newer_release_info(release: Release, current: &str) -> Option<UpdateInfo> {
    let tag = release.tag_name.trim();
    let version = tag.strip_prefix('v').unwrap_or(tag).to_string();
    is_newer(&version, current).then(|| release_info(release, version))
}

fn release_info(release: Release, version: String) -> UpdateInfo {
    #[cfg(target_os = "linux")]
    let asset = {
        let kind = linux::detect().kind();
        let candidates: Vec<_> = release
            .assets
            .iter()
            .filter(|asset| linux::matches_version(kind, &version, &asset.name))
            .cloned()
            .collect();
        pick_asset(
            &candidates,
            linux::installer_names(kind, std::env::consts::ARCH),
        )
    };
    #[cfg(not(target_os = "linux"))]
    let asset = installer_asset(&release.assets);
    UpdateInfo {
        version,
        url: release.html_url,
        features: feature_lines(release.body.as_deref().unwrap_or_default()),
        published_at: release.published_at,
        asset_name: asset
            .as_ref()
            .map(|asset| asset.name.clone())
            .unwrap_or_default(),
        asset_url: asset
            .as_ref()
            .map(|asset| asset.browser_download_url.clone())
            .unwrap_or_default(),
        automatic: asset.is_some() && can_install_itself(),
    }
}

fn merge_offer(stored: Option<UpdateInfo>, found: UpdateInfo) -> UpdateInfo {
    match stored {
        Some(stored) if is_newer(&stored.version, &found.version) => stored,
        _ => found,
    }
}

/// The releases are read with a blocking client, which has to be on a thread of
/// its own rather than on the one the window runs on.
#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || check(&handle))
        .await
        .map_err(|e| format!("the update check stopped unexpectedly: {e}"))?
}

/// The update already found, without any network access. The settings panel
/// calls this when it opens so the button can already say what is waiting.
#[tauri::command]
pub fn update_status(app: AppHandle, store: State<'_, Store>) -> Option<UpdateInfo> {
    let stored = store.snapshot().update?;
    let current = app.package_info().version.to_string();
    if is_newer(&stored.version, &current) {
        #[cfg(target_os = "linux")]
        if !stored.asset_name.is_empty() && !linux::matches_install(&stored.asset_name) {
            let _ = store.update_saved(&app, |state| state.update = None);
            return None;
        }
        #[cfg(target_os = "linux")]
        let stored = UpdateInfo {
            automatic: !stored.asset_name.is_empty() && can_install_itself(),
            ..stored
        };
        return Some(stored);
    }

    let _ = store.update_saved(&app, |state| state.update = None);
    None
}

/// Checks the latest release, then downloads and installs it.
fn install_stored(app: &AppHandle) -> Result<(), String> {
    if !release_install_allowed() {
        return Err("development builds cannot install release updates".to_string());
    }

    let store = app.state::<Store>();
    if store.snapshot().update.is_none() {
        return Err("there is no update to install".to_string());
    }

    let current = app.package_info().version.to_string();
    let info = latest_update(&client()?, &current, RELEASES_URL)?;
    store.update_saved(app, |state| state.update = info.clone())?;
    let _ = app.emit(UPDATE_OFFER_EVENT, &info);
    let info = info.ok_or("Wave is already up to date")?;

    #[cfg(target_os = "linux")]
    linux::validate_release_asset(&info)?;

    if !info.automatic {
        #[cfg(target_os = "linux")]
        return Err("this copy of Wave does not have a compatible installer".to_string());
        #[cfg(not(target_os = "linux"))]
        return Err(format!(
            "this install cannot update itself, so the update has to come from {}",
            info.url
        ));
    }

    let downloaded = download_path(app, &info)?;
    let result = download(app, &info.asset_url, &downloaded).and_then(|progress| {
        let _ = app.emit(
            UPDATE_PROGRESS_EVENT,
            Progress {
                installing: true,
                ..progress
            },
        );
        install(app, &downloaded, &info)
    });
    #[cfg(target_os = "linux")]
    linux::remove_download(&downloaded);
    result
}

/// Where the installer is written for this platform.
fn download_path(app: &AppHandle, info: &UpdateInfo) -> Result<PathBuf, String> {
    if !valid_asset_name(&info.asset_name) {
        return Err("the installer has an invalid filename".to_string());
    }

    #[cfg(target_os = "android")]
    {
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("could not resolve the app cache directory: {e}"))?;
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        Ok(dir.join(&info.asset_name))
    }

    #[cfg(target_os = "linux")]
    {
        linux::download_path(app, &info.asset_name)
    }

    #[cfg(not(any(target_os = "android", target_os = "linux")))]
    {
        let _ = app;
        Ok(std::env::temp_dir().join(&info.asset_name))
    }
}

/// The installer is downloaded with a blocking client, so it is put on a thread
/// of its own rather than on the one the window runs on.
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<bool, String> {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        install_stored(&handle).map(|()| cfg!(target_os = "android"))
    })
    .await
    .map_err(|e| format!("the update stopped unexpectedly: {e}"))?
}

fn latest_update(
    client: &reqwest::blocking::Client,
    current: &str,
    releases_url: &str,
) -> Result<Option<UpdateInfo>, String> {
    let release = read_release_metadata(client, &format!("{releases_url}/latest"), current)?;
    let Some(mut info) = newer_release_info(release, current) else {
        return Ok(None);
    };

    let mut releases = Vec::new();
    let mut page = 1;
    loop {
        let url = format!("{releases_url}?per_page={RELEASES_PER_PAGE}&page={page}");
        let batch: Vec<Release> = read_release_metadata(client, &url, current)?;
        let last_page = batch.len() < RELEASES_PER_PAGE;
        releases.extend(batch);
        if last_page {
            break;
        }
        page += 1;
    }

    append_release_notes(&mut info, releases, current);
    Ok(Some(info))
}

fn append_release_notes(info: &mut UpdateInfo, mut releases: Vec<Release>, current: &str) {
    releases.retain(|release| {
        let version = release.tag_name.trim();
        !release.draft
            && !release.prerelease
            && is_newer(version, current)
            && is_newer(&info.version, version)
    });
    releases.sort_by(|left, right| {
        if is_newer(left.tag_name.trim(), right.tag_name.trim()) {
            std::cmp::Ordering::Less
        } else if is_newer(right.tag_name.trim(), left.tag_name.trim()) {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });
    for release in releases {
        info.features
            .extend(feature_lines(release.body.as_deref().unwrap_or_default()));
    }
}

fn read_release_metadata<T: serde::de::DeserializeOwned>(
    client: &reqwest::blocking::Client,
    url: &str,
    current: &str,
) -> Result<T, String> {
    let response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, format!("Wave/{current}"))
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .timeout(REQUEST_TIMEOUT)
        .send()
        .map_err(|e| format!("the release list could not be reached: {e}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "the release list was refused ({})",
            response.status().as_u16()
        ));
    }

    let body = response.text().unwrap_or_default();
    serde_json::from_str(&body).map_err(|e| format!("the release list was not understood: {e}"))
}

/// Streams the installer to `destination`, reporting progress as it goes.
fn download(app: &AppHandle, url: &str, destination: &Path) -> Result<Progress, String> {
    let mut response = client()?
        .get(url)
        .send()
        .map_err(|e| format!("the installer could not be reached: {e}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "the installer was refused ({})",
            response.status().as_u16()
        ));
    }

    // A server that sends no length reports 0, which the front end reads as
    // unknown rather than as an empty file.
    let total = response.content_length().unwrap_or(0);
    let mut file = std::fs::File::create(destination)
        .map_err(|e| format!("could not write {}: {e}", destination.display()))?;

    let mut received: u64 = 0;
    let mut buffer = vec![0u8; CHUNK];
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|e| format!("the installer download stopped: {e}"))?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])
            .map_err(|e| format!("could not write {}: {e}", destination.display()))?;
        received += read as u64;
        let _ = app.emit(
            UPDATE_PROGRESS_EVENT,
            Progress {
                received,
                total,
                installing: false,
            },
        );
    }

    if received == 0 || (total > 0 && received != total) {
        return Err("the installer download was incomplete".to_string());
    }

    Ok(Progress {
        received,
        total,
        installing: false,
    })
}

/// True when `candidate` is a higher version than `current`.
fn is_newer(candidate: &str, current: &str) -> bool {
    let candidate = version_parts(candidate);
    let current = version_parts(current);
    let count = candidate.len().max(current.len());

    for index in 0..count {
        let left = candidate.get(index).copied().unwrap_or(0);
        let right = current.get(index).copied().unwrap_or(0);
        if left != right {
            return left > right;
        }
    }
    false
}

/// The numeric parts of a version, with a leading `v` and any `-suffix` gone.
fn version_parts(version: &str) -> Vec<u64> {
    let version = version.strip_prefix('v').unwrap_or(version);
    let version = version.split('-').next().unwrap_or(version);

    version
        .split('.')
        .map(|part| part.trim().parse::<u64>().unwrap_or(0))
        .collect()
}

/// The lines of the release body's release notes list.
fn feature_lines(body: &str) -> Vec<String> {
    let mut features = Vec::new();
    let mut after_heading = false;

    for line in body.lines() {
        let line = line.trim();
        if !after_heading {
            after_heading =
                line.starts_with("## Release notes") || line.starts_with("## New features");
            continue;
        }
        if line == "<!--" || line == "## New features -->" {
            continue;
        }
        if let Some(feature) = line.strip_prefix("- ") {
            let feature = feature.trim();
            if !feature.is_empty() {
                features.push(feature.to_string());
            }
            continue;
        }
        // An empty bullet is dropped, but anything else ends the list.
        if line.is_empty() || line == "-" {
            continue;
        }
        break;
    }

    features
}

/// The installer to offer for this platform, if the release carries one.
#[cfg(not(target_os = "linux"))]
fn installer_asset(assets: &[Asset]) -> Option<Asset> {
    pick_asset(assets, installer_names())
}

/// Picks the asset whose name ends with the preferred suffix, then the plain
/// one. The slim name is a longer ending, so it is looked for first.
fn pick_asset(assets: &[Asset], names: (&str, &str)) -> Option<Asset> {
    let (preferred, plain) = names;

    assets
        .iter()
        .find(|asset| !preferred.is_empty() && asset.name.ends_with(preferred))
        .or_else(|| {
            assets
                .iter()
                .find(|asset| !plain.is_empty() && asset.name.ends_with(plain))
        })
        .cloned()
}

/// The two name endings the installer for this platform may have.
#[cfg(windows)]
fn installer_names() -> (&'static str, &'static str) {
    ("-setup-slim.exe", "-setup.exe")
}

#[cfg(target_os = "android")]
fn installer_names() -> (&'static str, &'static str) {
    android_installer_names(std::env::consts::ARCH)
}

#[cfg(any(target_os = "android", test))]
fn android_installer_names(arch: &str) -> (&'static str, &'static str) {
    match arch {
        "aarch64" => ("_arm64.apk", "_universal.apk"),
        "arm" => ("_armv7.apk", "_universal.apk"),
        "x86_64" => ("_x86_64.apk", "_universal.apk"),
        "x86" => ("_x86.apk", "_universal.apk"),
        _ => ("", "_universal.apk"),
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
fn installer_names() -> (&'static str, &'static str) {
    ("", "")
}

fn release_install_allowed() -> bool {
    !cfg!(all(desktop, dev))
}

/// True when Wave can replace its own install rather than pointing at the
/// release page.
#[cfg(windows)]
fn can_install_itself() -> bool {
    release_install_allowed()
}

#[cfg(target_os = "linux")]
fn can_install_itself() -> bool {
    release_install_allowed() && linux::detect().supported()
}

#[cfg(target_os = "android")]
fn can_install_itself() -> bool {
    true
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
fn can_install_itself() -> bool {
    false
}

/// Runs the downloaded installer, which starts Wave again once it is done.
#[cfg(windows)]
fn install(app: &AppHandle, downloaded: &Path, _info: &UpdateInfo) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    const DETACHED_PROCESS: u32 = 0x0000_0008;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

    // Silent, over the existing copy, and start Wave again afterwards. The
    // installer reads these in its `.onInit` and `.onInstSuccess`.
    std::process::Command::new(downloaded)
        .args(["/S", "/UPDATE", "/R"])
        .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map_err(|e| format!("the installer could not be started: {e}"))?;

    exit_soon(app);
    Ok(())
}

#[cfg(target_os = "linux")]
fn install(app: &AppHandle, downloaded: &Path, info: &UpdateInfo) -> Result<(), String> {
    linux::install(app, downloaded, info)
}

#[cfg(target_os = "android")]
fn install(app: &AppHandle, downloaded: &Path, _info: &UpdateInfo) -> Result<(), String> {
    let installer = app
        .try_state::<crate::apk::ApkInstaller>()
        .ok_or_else(|| "the installer is not loaded".to_string())?;

    installer.install(&downloaded.to_string_lossy())
}

#[cfg(not(any(windows, target_os = "linux", target_os = "android")))]
fn install(_app: &AppHandle, _downloaded: &Path, _info: &UpdateInfo) -> Result<(), String> {
    Err("this platform cannot update itself".to_string())
}

/// Lets the front end paint its last state, then closes the app so the
/// installer is not fighting a running copy.
#[cfg(desktop)]
fn exit_soon(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(500));
        handle.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(all(desktop, dev))]
    #[test]
    fn desktop_development_cannot_install_release_updates() {
        assert!(!release_install_allowed());
        assert!(!can_install_itself());
    }

    #[cfg(all(desktop, not(dev)))]
    #[test]
    fn desktop_release_can_install_release_updates() {
        assert!(release_install_allowed());
    }

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.to_string(),
            browser_download_url: format!("https://example.com/{name}"),
        }
    }

    #[test]
    fn a_newer_patch_version_is_newer() {
        assert!(is_newer("0.1.5", "0.1.4"));
    }

    #[test]
    fn a_newer_minor_version_is_newer() {
        assert!(is_newer("0.2.0", "0.1.9"));
    }

    #[test]
    fn a_newer_major_version_is_newer() {
        assert!(is_newer("1.0.0", "0.9.9"));
    }

    #[test]
    fn the_same_version_is_not_newer() {
        assert!(!is_newer("0.1.4", "0.1.4"));
        assert!(!is_newer("v0.1.4", "0.1.4"));
    }

    #[test]
    fn an_older_version_is_not_newer() {
        assert!(!is_newer("0.1.3", "0.1.4"));
    }

    #[test]
    fn a_v_prefix_and_a_suffix_are_ignored() {
        assert!(is_newer("v0.1.5", "0.1.4"));
        assert!(is_newer("0.1.5-beta.1", "0.1.4"));
        assert!(!is_newer("0.1.5-beta.1", "0.1.5"));
    }

    #[test]
    fn a_double_digit_part_beats_a_single_digit_one() {
        assert!(is_newer("0.1.10", "0.1.9"));
    }

    #[test]
    fn release_information_comes_from_the_latest_newer_release() {
        let release = Release {
            tag_name: "v0.4.0".into(),
            html_url: "https://example.com/0.4.0".into(),
            body: Some("## Release notes\n- Latest feature".into()),
            ..Default::default()
        };

        let info = newer_release_info(release, "0.2.0").unwrap();
        assert_eq!(info.version, "0.4.0");
        assert_eq!(info.url, "https://example.com/0.4.0");
        assert_eq!(info.features, vec!["Latest feature"]);

        let current = Release {
            tag_name: "v0.2.0".into(),
            ..Default::default()
        };
        assert!(newer_release_info(current, "0.2.0").is_none());
    }

    #[test]
    fn notes_cover_every_intervening_stable_release_in_version_order() {
        let latest = Release {
            tag_name: "v0.5.0".into(),
            html_url: "https://example.com/0.5.0".into(),
            body: Some("## Release notes\n- Latest note".into()),
            ..Default::default()
        };
        let mut info = newer_release_info(latest, "0.1.0").unwrap();
        let release = |version: &str, note: &str| Release {
            tag_name: version.into(),
            body: Some(format!("## Release notes\n- {note}")),
            ..Default::default()
        };
        let releases = vec![
            release("v0.2.0", "Second note"),
            Release {
                prerelease: true,
                ..release("v0.4.1", "Prerelease note")
            },
            release("v0.5.0", "Duplicate latest"),
            release("v0.1.0", "Installed version"),
            Release {
                draft: true,
                ..release("v0.4.2", "Draft note")
            },
            release("v0.4.0", "Fourth note"),
            release("v0.6.0", "Future note"),
            release("v0.3.0", "Third note"),
            release("v0.0.9", "Older note"),
        ];

        append_release_notes(&mut info, releases, "0.1.0");

        assert_eq!(info.version, "0.5.0");
        assert_eq!(info.url, "https://example.com/0.5.0");
        assert_eq!(
            info.features,
            vec!["Latest note", "Fourth note", "Third note", "Second note"]
        );
    }

    #[test]
    fn release_notes_are_collected_from_all_api_pages() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let releases_url = format!("http://{}/releases", server.server_addr());
        let mut first_page = vec![
            serde_json::json!({ "tag_name": "v0.4.0", "body": "## Release notes\n- Latest note" }),
            serde_json::json!({ "tag_name": "v0.3.0", "body": "## Release notes\n- Third note" }),
            serde_json::json!({ "tag_name": "v0.2.5", "body": null }),
        ];
        first_page.extend((0..97).map(|_| serde_json::json!({ "tag_name": "v0.1.0" })));
        let responses = [
            (
                "/releases/latest",
                serde_json::json!({
                    "tag_name": "v0.4.0",
                    "html_url": "https://example.com/0.4.0",
                    "body": "## Release notes\n- Latest note"
                })
                .to_string(),
            ),
            ("/releases?per_page=100&page=1", serde_json::to_string(&first_page).unwrap()),
            (
                "/releases?per_page=100&page=2",
                serde_json::json!([{ "tag_name": "v0.2.0", "body": "## Release notes\n- Second note" }])
                    .to_string(),
            ),
        ];
        let server_thread = std::thread::spawn(move || {
            for (path, body) in responses {
                let request = server
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap();
                assert_eq!(request.url(), path);
                request
                    .respond(tiny_http::Response::from_string(body))
                    .unwrap();
            }
        });

        let info = latest_update(&client().unwrap(), "0.1.0", &releases_url)
            .unwrap()
            .unwrap();
        server_thread.join().unwrap();

        assert_eq!(info.version, "0.4.0");
        assert_eq!(info.url, "https://example.com/0.4.0");
        assert_eq!(
            info.features,
            vec!["Latest note", "Third note", "Second note"]
        );
    }

    #[cfg(windows)]
    #[test]
    fn the_latest_release_supplies_the_windows_installer() {
        let release = Release {
            tag_name: "v0.4.0".into(),
            assets: vec![asset("Wave_0.4.0_x64-setup.exe")],
            ..Default::default()
        };

        let info = newer_release_info(release, "0.2.0").unwrap();
        assert_eq!(info.asset_name, "Wave_0.4.0_x64-setup.exe");
        assert_eq!(
            info.asset_url,
            "https://example.com/Wave_0.4.0_x64-setup.exe"
        );
    }

    #[test]
    fn the_feature_list_is_read_from_the_release_notes() {
        let body = "\
## Release notes

- Added a queue
- Fixed a bug

Installers for Windows and Linux.
";

        assert_eq!(
            feature_lines(body),
            vec!["Added a queue".to_string(), "Fixed a bug".to_string()]
        );
    }

    #[test]
    fn a_heading_with_a_note_after_it_still_counts() {
        let body = "## Release notes (0.1.5)\n\n- Added a queue\n";

        assert_eq!(feature_lines(body), vec!["Added a queue".to_string()]);
    }

    #[test]
    fn the_legacy_feature_heading_is_still_read() {
        let body = "## New features\n\n- Added a queue\n";

        assert_eq!(feature_lines(body), vec!["Added a queue".to_string()]);
    }

    #[test]
    fn release_notes_with_a_hidden_legacy_heading_are_read() {
        let body = "## Release notes\n\n<!--\n## New features -->\n\n- Added a queue\n";
        let legacy = &body[body.find("## New features").unwrap()..];

        assert_eq!(feature_lines(body), vec!["Added a queue".to_string()]);
        assert_eq!(feature_lines(legacy), vec!["Added a queue".to_string()]);
    }

    #[test]
    fn a_body_with_no_feature_heading_has_no_features() {
        let body = "A quiet release with nothing to list.\n";

        assert!(feature_lines(body).is_empty());
    }

    #[test]
    fn the_feature_list_stops_at_the_paragraph_after_it() {
        let body = "\
## New features

- Added a queue

Installers for Windows and Linux.
- Not a feature
";

        assert_eq!(feature_lines(body), vec!["Added a queue".to_string()]);
    }

    #[test]
    fn the_slim_installer_is_chosen_over_the_plain_one() {
        let assets = vec![
            asset("Wave_0.1.5_x64-setup.exe"),
            asset("Wave_0.1.5_x64-setup-slim.exe"),
        ];

        let chosen = pick_asset(&assets, ("-setup-slim.exe", "-setup.exe")).unwrap();

        assert_eq!(chosen.name, "Wave_0.1.5_x64-setup-slim.exe");
    }

    #[test]
    fn the_plain_installer_is_taken_when_there_is_no_slim_one() {
        let assets = vec![asset("Wave_0.1.5_x64-setup.exe")];

        let chosen = pick_asset(&assets, ("-setup-slim.exe", "-setup.exe")).unwrap();

        assert_eq!(chosen.name, "Wave_0.1.5_x64-setup.exe");
    }

    #[test]
    fn a_release_with_no_matching_asset_leaves_nothing_to_install() {
        let assets = vec![asset("Wave_0.1.5_amd64.deb")];

        assert!(pick_asset(&assets, ("-setup-slim.exe", "-setup.exe")).is_none());
    }

    #[test]
    fn the_same_release_refreshes_its_notes_and_installer() {
        let stored = UpdateInfo {
            version: "0.3.0".into(),
            features: vec![],
            automatic: false,
            ..Default::default()
        };
        let found = UpdateInfo {
            version: "0.3.0".into(),
            features: vec!["New feature".into()],
            asset_name: "Wave_0.3.0_arm64.apk".into(),
            automatic: true,
            ..Default::default()
        };

        assert_eq!(merge_offer(Some(stored), found.clone()), found);
    }

    #[test]
    fn an_older_release_does_not_replace_a_newer_offer() {
        let stored = UpdateInfo {
            version: "0.4.0".into(),
            ..Default::default()
        };
        let found = UpdateInfo {
            version: "0.3.0".into(),
            ..Default::default()
        };

        assert_eq!(merge_offer(Some(stored.clone()), found), stored);
    }

    #[test]
    fn android_updates_match_the_running_architecture_or_a_universal_apk() {
        let assets = vec![
            asset("Wave_0.3.0_x86_64.apk"),
            asset("Wave_0.3.0_arm64.apk"),
            asset("Wave_0.3.0_universal.apk"),
        ];

        assert_eq!(
            pick_asset(&assets, android_installer_names("aarch64"))
                .unwrap()
                .name,
            "Wave_0.3.0_arm64.apk"
        );
        assert_eq!(
            pick_asset(&assets, android_installer_names("arm"))
                .unwrap()
                .name,
            "Wave_0.3.0_universal.apk"
        );
        assert_eq!(
            pick_asset(&assets, android_installer_names("x86_64"))
                .unwrap()
                .name,
            "Wave_0.3.0_x86_64.apk"
        );
        assert!(pick_asset(&assets[..2], android_installer_names("arm")).is_none());
        assert!(pick_asset(&assets[..2], android_installer_names("unknown")).is_none());
    }

    #[test]
    fn installer_names_cannot_escape_the_download_directory() {
        assert!(valid_asset_name("Wave_0.3.0_arm64.apk"));
        for name in ["", ".", "..", "../Wave.apk", r"..\Wave.apk", "/Wave.apk"] {
            assert!(!valid_asset_name(name));
        }
    }
}
