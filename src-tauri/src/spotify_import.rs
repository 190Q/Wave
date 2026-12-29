use tauri::AppHandle;

use crate::import::ImportOutcome;
#[cfg(any(desktop, target_os = "android"))]
use crate::import_source::Service;
use crate::import_source::{self, ImportPlan, Kind, Link};
#[cfg(any(desktop, target_os = "android"))]
use crate::progress::Output;
use crate::progress::Reporter;
use crate::spotify::{self, RefKind};

/// Reads the link and asks Spotify what it holds.
pub(crate) fn resolve(app: &AppHandle, url: &str, report: &mut Reporter) -> Result<Link, String> {
    let reference = spotify::resolve_ref(url)?;
    report.phase("resolving", if reference.kind == RefKind::LikedSongs {
        "Reading liked songs from Spotify."
    } else {
        "Reading the playlist from Spotify."
    });
    let (id, name, tracks) = tauri::async_runtime::block_on(async {
        let client = if reference.kind == RefKind::LikedSongs {
            crate::spotify_web_auth::saved_client(app).await?
                .map(|(_, client)| client)
                .ok_or("Connect your Spotify account to import liked songs.")?
        } else {
            match crate::spotify_web_auth::saved_client(app).await {
                Ok(Some((_, client))) => client,
                _ => crate::spotify_web::WebClient::new(None).await?,
            }
        };
        match reference.kind {
            RefKind::Playlist => {
                let (name, tracks) = client.playlist(&reference.id).await?;
                Ok::<_, String>((reference.id.clone(), name, tracks))
            }
            RefKind::LikedSongs => {
                let account = client.account_id().await?;
                Ok((spotify::liked_songs_source_id(&account), "Liked Songs".to_string(), client.liked_songs().await?))
            }
            RefKind::Track => {
                let track = client.track(&reference.id).await?;
                Ok((reference.id.clone(), import_source::track_label(&track), vec![track]))
            }
        }
    })?;

    if tracks.is_empty() {
        return Err(if reference.kind == RefKind::LikedSongs {
            "Your Spotify liked songs have no tracks to import."
        } else {
            "that Spotify link has no tracks in it"
        }.to_string());
    }

    Ok(Link {
        kind: match reference.kind {
            RefKind::Playlist | RefKind::LikedSongs => Kind::Collection,
            RefKind::Track => Kind::Single,
        },
        id,
        name,
        tracks,
    })
}

#[tauri::command]
pub async fn spotify_import(
    app: AppHandle,
    url: String,
    download_duplicates: bool,
) -> Result<ImportOutcome, String> {
    let work = crate::profiles::Work::try_start()?;
    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, url, download_duplicates);
        return Err(import_source::NOT_ON_ANDROID.to_string());
    }

    #[cfg(target_os = "android")]
    {
        return tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            crate::youtube_phone::run_source(&app, Service::Spotify, &url, download_duplicates)
        })
        .await
        .map_err(|e| format!("the import stopped unexpectedly: {e}"))?;
    }

    #[cfg(desktop)]
    {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            import_source::run_link(
                &handle,
                Service::Spotify,
                &url,
                download_duplicates,
                Output::Events,
            )
        })
        .await
        .map_err(|e| format!("the import stopped unexpectedly: {e}"))?
    }
}

/// Reads the link and works out which of its tracks the library already has, so
/// the dialog can ask before downloading them again.
#[tauri::command]
pub async fn spotify_plan(app: AppHandle, url: String) -> Result<ImportPlan, String> {
    let work = crate::profiles::Work::start();
    #[cfg(all(not(desktop), not(target_os = "android")))]
    {
        let _ = (app, url);
        return Err(import_source::NOT_ON_ANDROID.to_string());
    }

    #[cfg(any(desktop, target_os = "android"))]
    {
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _work = work;
            import_source::plan_link(&handle, Service::Spotify, &url, Output::Events)
        })
        .await
        .map_err(|e| format!("could not read the link: {e}"))?
    }
}
