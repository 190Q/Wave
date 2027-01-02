#![cfg_attr(not(desktop), allow(dead_code))]

mod analytics;
mod analytics_transfer;
mod api;
#[cfg(target_os = "android")]
mod apk;
mod artwork;
mod audio_io;
mod audio_stream;
mod catalog;
mod chapters;
#[cfg(desktop)]
mod cli;
mod cover_fetch;
mod deezer;
mod deezer_import;
mod diagnostics;
mod diagnostics_metrics;
#[cfg(desktop)]
mod dev_library;
mod download;
mod download_log;
mod file_opening;
mod genre_fetch;
mod identity;
mod import;
mod import_source;
mod library;
mod library_update;
#[cfg(target_os = "android")]
mod library_work;
#[cfg(any(target_os = "linux", test))]
mod linux_playback;
mod loudness;
mod lyrics;
mod lyrics_fetch;
#[cfg(target_os = "android")]
mod media_session;
mod migrate;
#[cfg(target_os = "android")]
mod music_library;
mod playlist_download;
mod playlist_refresh;
mod playlists;
mod plugin_files;
mod plugin_runtime;
mod plugin_signing;
mod presence;
mod progress;
mod profiles;
#[cfg(desktop)]
mod pot_provider;
mod recommend;
#[cfg(any(target_os = "linux", test))]
mod screen;
mod search;
#[cfg(target_os = "android")]
mod share;
mod song_editor;
mod song_share;
mod source;
mod spotify;
mod spotify_import;
mod spotify_web;
mod spotify_web_auth;
mod state;
mod swell_share;
mod tidal;
mod tidal_account;
mod tidal_auth;
mod tidal_download;
#[cfg(windows)]
mod tidal_windows_storage;
mod tools;
mod transfer;
mod update;
#[cfg(desktop)]
mod window_frame;
mod youtube;
mod youtube_mix;
#[cfg(any(target_os = "android", test))]
mod youtube_phone;

use tauri::Manager;

struct FrontendHealth(std::sync::Arc<std::sync::atomic::AtomicBool>);

static STARTUP_CLOCK: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

fn trace_startup(app: &tauri::AppHandle, stage: &'static str) {
    if let (Some(started), Some(diagnostics)) =
        (STARTUP_CLOCK.get(), app.try_state::<diagnostics::Diagnostics>())
    {
        diagnostics.record_event(|| serde_json::json!({
            "type": "startup_native",
            "stage": stage,
            "elapsed_ms": started.elapsed().as_secs_f64() * 1000.0,
            "at_ms": diagnostics_metrics::timestamp_ms(),
        }));
    }
}

#[cfg(desktop)]
static MAIN_WINDOW_REVEALED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn report_frontend_startup(ready: bool, detail: String, health: tauri::State<'_, FrontendHealth>) {
    if ready {
        health.0.store(true, std::sync::atomic::Ordering::Relaxed);
        eprintln!("wave: frontend ready ({detail})");
    } else {
        eprintln!("wave: frontend startup error: {detail}");
    }
}

/// Reveals the main window once the UI has applied the saved theme and song.
#[tauri::command]
fn show_main_window(app: tauri::AppHandle) {
    reveal_main_window(&app);
}

#[cfg(windows)]
fn disable_browser_shortcuts(app: &tauri::AppHandle) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
    use windows::core::Interface;

    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let _ = window.with_webview(|webview| {
        let Ok(core) = (unsafe { webview.controller().CoreWebView2() }) else {
            return;
        };
        let Ok(settings) = (unsafe { core.Settings() }) else {
            return;
        };
        let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() else {
            return;
        };

        let _ = unsafe { settings3.SetAreBrowserAcceleratorKeysEnabled(false) };
    });
}

/// Gives the process an AppUserModelID, which is the bundle id the installer
/// stamps onto the Start Menu shortcut.
///
/// Windows names a media session by matching the id the process reports to a
/// shortcut, so without this the media flyout says "Unknown app" and shows no
/// icon. It has to be set before the window exists.
#[cfg(windows)]
fn name_the_process(identifier: &str) {
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    use windows::core::PCWSTR;

    let wide: Vec<u16> = identifier
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(PCWSTR(wide.as_ptr())) };
}

#[cfg(windows)]
fn show_startup_error(error: &str) {
    use windows::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};
    use windows::core::{PCWSTR, w};

    let message: Vec<u16> = format!(
        "Wave could not start:\n\n{error}\n\nKeep your Wave data files so they can be recovered."
    )
    .encode_utf16()
    .chain(std::iter::once(0))
    .collect();
    unsafe {
        MessageBoxW(None, PCWSTR(message.as_ptr()), w!("Wave could not start"), MB_OK | MB_ICONERROR);
    }
}

fn reveal_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    #[cfg(desktop)]
    if MAIN_WINDOW_REVEALED.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    if window.is_visible().unwrap_or(false) {
        return;
    }

    // A phone's window is the whole screen, so there is no frame to put back
    // and no mini player to sit in a corner.
    #[cfg(desktop)]
    {
        let store = app.state::<state::Store>();
        state::restore_window_geometry(app, &store);
        state::apply_window_settings(app, &store, store.snapshot().settings.mini_player);
    }

    if window.show().is_err() {
        #[cfg(desktop)]
        MAIN_WINDOW_REVEALED.store(false, std::sync::atomic::Ordering::Release);
    } else {
        trace_startup(app, "window_shown");
    }
}

/// The store, the listening record and the catalog, which the window and the
/// command line both work from.
fn prepare(app: &tauri::AppHandle) -> Result<(), String> {
    app.manage(profiles::Registry::load(app)?);
    trace_startup(app, "profiles_loaded");
    #[cfg(desktop)]
    let _profile_lock = profiles::lock_profile_initialisation(app, &profiles::active_id(app))?;
    app.manage(state::Store::load(app)?);
    trace_startup(app, "state_loaded");

    app.manage(open_analytics(app)?);
    trace_startup(app, "analytics_loaded");

    // Last, because the upgrade renumbers both of the above.
    app.manage(open_catalog(app)?);
    trace_startup(app, "catalogue_loaded");
    Ok(())
}

fn open_analytics(app: &tauri::AppHandle) -> Result<analytics::Analytics, String> {
    #[cfg(desktop)]
    if dev_library::shared() {
        let dir = profiles::scoped(dev_library::installed_data_dir(app)?, &profiles::active_id(app));
        return analytics::Analytics::open_shared(&dir)
            .map_err(|error| format!("the shared listening record cannot be opened: {error}; use npm run tauri dev isolated for a separate library"));
    }

    Ok(match analytics::Analytics::open(app) {
        Ok(analytics) => analytics,
        Err(error) => {
            eprintln!("the listening history will not be kept: {error}");
            analytics::Analytics::in_memory()
        }
    })
}

fn open_catalog(app: &tauri::AppHandle) -> Result<catalog::Catalog, String> {
    let root = library::library_root(app)?;
    #[cfg(desktop)]
    if dev_library::shared() {
        eprintln!("wave: using the installed library at {}", root.display());
        return catalog::Catalog::open_shared(&root)
            .map_err(|error| format!("the shared library cannot be opened: {error}"));
    }

    let catalog = catalog::Catalog::open(&root)
        .map_err(|error| format!("the library cannot be opened: {error}"))?;
    let store = app.state::<state::Store>();
    match migrate::run(app, &catalog, &store) {
        Ok(Some(report)) => eprintln!(
            "the library was upgraded: {} songs, {} playlists, {} covers, {} lyrics. \
             The old records are in {}",
            report.songs, report.playlists, report.covers, report.lyrics, report.backup
        ),
        Ok(None) => {}
        Err(error) => eprintln!("the library could not be upgraded: {error}"),
    }
    library::recover_metadata_edits(&root, &catalog);
    if let Err(error) = library_update::initialise(&catalog) {
        eprintln!("the library update version could not be initialised: {error}");
    }
    Ok(catalog)
}

#[cfg(target_os = "android")]
fn install_tls_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Desktop development builds use their own WebView and settings, whether the
/// library is shared with an installed copy or kept separate.
#[cfg(desktop)]
fn configure_desktop_identity(
    config: &mut tauri::utils::config::Config,
    development: bool,
    shared: bool,
) {
    if !development {
        return;
    }

    config
        .identifier
        .push_str(if shared { ".dev.shared" } else { ".dev" });
    if let Some(window) = config
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        window
            .title
            .push_str(if shared { " Dev (Shared)" } else { " Dev" });
    }
}

#[cfg(all(test, desktop))]
mod desktop_identity_tests {
    use super::configure_desktop_identity;

    fn config() -> tauri::utils::config::Config {
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap()
    }

    #[test]
    fn development_has_its_own_identity_and_window_title() {
        let mut config = config();
        configure_desktop_identity(&mut config, true, false);

        assert_eq!(config.identifier, "com.wave.app.dev");
        assert_eq!(config.app.windows[0].title, "Wave Dev");
    }

    #[test]
    fn release_keeps_its_existing_identity_and_window_title() {
        let mut config = config();
        configure_desktop_identity(&mut config, false, false);

        assert_eq!(config.identifier, "com.wave.app");
        assert_eq!(config.app.windows[0].title, "Wave");
    }

    #[test]
    fn current_build_uses_the_corresponding_identity() {
        let mut config = config();
        configure_desktop_identity(&mut config, cfg!(dev), false);

        let expected = if cfg!(dev) {
            "com.wave.app.dev"
        } else {
            "com.wave.app"
        };
        assert_eq!(config.identifier, expected);
    }

    #[test]
    fn shared_development_has_its_own_identity_and_window_title() {
        let mut config = config();
        configure_desktop_identity(&mut config, true, true);

        assert_eq!(config.identifier, "com.wave.app.dev.shared");
        assert_eq!(config.app.windows[0].title, "Wave Dev (Shared)");
    }

    #[test]
    fn release_ignores_the_shared_development_option() {
        let mut config = config();
        configure_desktop_identity(&mut config, false, true);

        assert_eq!(config.identifier, "com.wave.app");
        assert_eq!(config.app.windows[0].title, "Wave");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    STARTUP_CLOCK.get_or_init(std::time::Instant::now);
    #[cfg(target_os = "android")]
    install_tls_provider();

    let context: tauri::Context = tauri::generate_context!();

    #[cfg(desktop)]
    let context = {
        let mut context = context;
        configure_desktop_identity(context.config_mut(), cfg!(dev), dev_library::shared());
        context
    };

    // A phone is started by the system, from an icon rather than a terminal, so
    // there is no command line to read and no console to read it from.
    #[cfg(desktop)]
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if !args.is_empty() {
            cli::exit(cli::run(context, &args));
        }
    }

    #[cfg(windows)]
    name_the_process(&context.config().identifier);

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_fs::init());
    let builder = builder.plugin(tauri_plugin_secure_storage::init());

    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(media_session::init())
        .plugin(library_work::init())
        .plugin(music_library::init())
        .plugin(apk::init())
        .plugin(share::init())
        .plugin(spotify_web_auth::android_plugin());

    let app = builder
        .setup(|app| {
            app.manage(diagnostics::Diagnostics::new(app.handle()));
            app.manage(plugin_runtime::PluginRuntime::default());
            #[cfg(desktop)]
            if std::env::var_os("WAVE_DIAGNOSTICS").is_some_and(|value| value == "1") {
                if let Err(error) = app.state::<diagnostics::Diagnostics>().start(app.handle()) {
                    eprintln!("diagnostics could not start: {error}");
                }
            }
            trace_startup(app.handle(), "setup_started");
            prepare(app.handle()).map_err(|error| {
                #[cfg(windows)]
                show_startup_error(&error);
                std::io::Error::other(error)
            })?;
            trace_startup(app.handle(), "prepare_finished");

            let handle = app.handle().clone();
            std::thread::spawn(move || loop {
                let _ = tidal_auth::session(&handle);
                tauri::async_runtime::block_on(async {
                    let _ = spotify_web_auth::saved_client(&handle).await;
                });
                std::thread::sleep(std::time::Duration::from_secs(12 * 60 * 60));
            });

            #[cfg(target_os = "linux")]
            screen::start(app.handle());

            let frontend_ready = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            app.manage(FrontendHealth(frontend_ready.clone()));
            #[cfg(target_os = "linux")]
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(30));
                if !frontend_ready.load(std::sync::atomic::Ordering::Relaxed) {
                    eprintln!("wave: frontend did not report ready; check WebKit processes and the session logs");
                }
            });

            #[cfg(any(target_os = "android", target_os = "linux"))]
            match audio_stream::AudioStream::start(app.handle()) {
                Ok(stream) => {
                    app.manage(stream);
                }
                Err(error) => eprintln!("the audio stream could not start: {error}"),
            }

            #[cfg(target_os = "linux")]
            app.manage(linux_playback::NativePlayback::start(app.handle()));

            #[cfg(target_os = "android")]
            app.manage(loudness::PlaybackActivity::default());

            app.manage(api::player::Bridge::default());
            app.manage(api::Api::default());
            if app.state::<state::Store>().snapshot().settings.local_api_enabled {
                if let Err(error) = app.state::<api::Api>().set_enabled(app.handle(), true) {
                    eprintln!("{error}");
                }
            }

            if let Ok(root) = library::library_root(app.handle()) {
                if let Err(error) = app.asset_protocol_scope().allow_directory(&root, true) {
                    eprintln!("could not allow the library on the asset protocol: {error}");
                }
            }
            #[cfg(desktop)]
            state::watch_window(app.handle());
            source::watch_config(app.handle());
            app.manage(presence::Presence::start(app.handle()));
            #[cfg(desktop)]
            presence::watch_config(app.handle());
            #[cfg(target_os = "linux")]
            {
                let player = app.state::<linux_playback::NativePlayback>().inner().clone();
                let handle = app.handle().clone();
                std::thread::Builder::new()
                    .name("wave-restore".into())
                    .spawn(move || player.restore_session(&handle))
                    .expect("could not start session restoration");
            }

            #[cfg(windows)]
            disable_browser_shortcuts(app.handle());

            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                window_frame::configure_window_frame(&window);
            }

            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(6));
                reveal_main_window(&handle);
            });
            trace_startup(app.handle(), "setup_finished");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            report_frontend_startup,
            plugin_files::plugin_read_text,
            plugin_files::plugin_write_text,
            plugin_signing::verify_plugin_signature,
            plugin_runtime::plugin_host_acquire,
            plugin_runtime::plugin_host_release,
            plugin_runtime::plugin_startup_mark,
            plugin_runtime::plugin_startup_clear,
            plugin_runtime::plugin_download,
            plugin_runtime::plugin_start,
            plugin_runtime::plugin_stop,
            plugin_runtime::plugin_call,
            plugin_runtime::plugin_setting_change,
            plugin_runtime::plugin_event,
            plugin_runtime::plugin_storage_get,
            plugin_runtime::plugin_storage_set,
            plugin_runtime::plugin_storage_delete,
            plugin_runtime::plugin_storage_snapshot,
            plugin_runtime::plugin_storage_restore,
            plugin_runtime::plugin_storage_restore_profile,
            plugin_runtime::plugin_storage_remove,
            #[cfg(not(target_os = "android"))]
            file_opening::open_app_path,
            profiles::get_profiles,
            profiles::create_profile,
            profiles::rename_profile,
            profiles::reorder_profiles,
            profiles::set_profile_picture,
            profiles::delete_profile,
            profiles::switch_profile,
            profiles::finish_profile_switch,
            state::finish_profile_window_switch,
            profiles::acknowledge_profile_switch,
            tidal_auth::tidal_auth_start,
            tidal_auth::tidal_auth_finish,
            tidal_auth::tidal_auth_status,
            tidal_auth::tidal_auth_sign_out,
            tidal_account::tidal_account,
            diagnostics::diagnostic_status,
            diagnostics::diagnostic_start,
            diagnostics::diagnostic_stop,
            diagnostics::diagnostic_delete,
            diagnostics::diagnostic_export,
            diagnostics::diagnostic_frontend,
            diagnostics::diagnostic_startup,
            #[cfg(target_os = "linux")]
            screen::screen_blanked,
            state::get_state,
            state::set_settings,
            state::patch_settings,
            state::set_session,
            state::save_window_geometry,
            state::reset_window_geometry,
            state::save_window_slot,
            state::apply_window_slot,
            state::place_mini_player,
            state::toggle_like,
            state::set_likes,
            state::save_bookmark,
            state::delete_bookmark,
            presence::set_now_playing,
            presence::set_queue,
            #[cfg(any(target_os = "android", target_os = "linux"))]
            audio_stream::audio_stream_base,
            #[cfg(target_os = "linux")]
            linux_playback::runtime::linux_native_playback_sync,
            #[cfg(target_os = "linux")]
            linux_playback::runtime::linux_native_playback_command,
            #[cfg(target_os = "linux")]
            linux_playback::runtime::linux_native_playback_state,
            api::player::api_report,
            #[cfg(target_os = "android")]
            loudness::report_playback_activity,
            update::check_update,
            update::update_status,
            update::install_update,
            library::scan_library,
            chapters::audiobook_chapters,
            library::cached_library,
            library::reread_tags,
            library::edit_track,
            library::cleanup_track_edit,
            song_editor::stage_editor_audio,
            song_editor::discard_editor_audio,
            song_editor::save_song_edit,
            song_editor::load_editor_cuts,
            song_editor::cleanup_edited_audio,
            song_share::export_song_audio,
            #[cfg(desktop)]
            song_editor::editor_waveform,
            library::library_info,
            library_update::library_update_status,
            library_update::update_library,
            library_update::cancel_library_update,
            library::open_library_folder,
            library::open_track_file,
            library::delete_tracks,
            loudness::analyse_loudness,
            loudness::trailing_silence_end,
            import::import_folder,
            import::import_picked_files,
            #[cfg(target_os = "android")]
            music_library::pick_phone_audio_files,
            #[cfg(target_os = "android")]
            music_library::pick_phone_editor_audio,
            #[cfg(target_os = "android")]
            import::scan_phone_music,
            #[cfg(target_os = "android")]
            import::import_phone_folder,
            transfer::export_wavelist,
            transfer::import_wavelist,
            #[cfg(target_os = "android")]
            share::share_text,
            #[cfg(target_os = "android")]
            share::share_wavelist,
            #[cfg(target_os = "android")]
            share::share_song_audio,
            #[cfg(target_os = "android")]
            share::share_analytics_window,
            #[cfg(target_os = "android")]
            share::copy_swell_image,
            #[cfg(desktop)]
            swell_share::copy_swell_image,
            playlists::create_playlist,
            playlists::rename_playlist,
            playlists::delete_playlist,
            playlists::add_to_playlist,
            playlists::remove_from_playlist,
            playlists::reorder_playlist,
            recommend::recommend_status,
            recommend::generate_playlist,
            playlist_download::download_playlist,
            playlist_refresh::playlist_import_actions,
            playlist_refresh::plan_playlist_refresh,
            playlist_refresh::apply_playlist_refresh,
            download_log::import_log_path,
            download_log::open_import_log,
            artwork::artwork_colour,
            artwork::replace_cover,
            artwork::artwork_bytes,
            artwork::cover_bytes,
            lyrics::load_lyrics,
            source::load_import_credentials,
            source::save_import_credentials,
            spotify::spotify_status,
            spotify::spotify_account,
            spotify::spotify_cached_account,
            spotify_web_auth::spotify_connect,
            spotify_web_auth::spotify_sign_out,
            spotify_web_auth::spotify_cancel_sign_in,
            spotify::open_spotify_config,
            spotify_import::spotify_import,
            spotify_import::spotify_plan,
            deezer_import::deezer_import,
            deezer_import::deezer_plan,
            deezer_import::deezer_status,
            tidal::tidal_import,
            tidal::tidal_plan,
            tidal::tidal_status,
            youtube::youtube_import,
            youtube::youtube_plan,
            youtube::youtube_status,
            lyrics_fetch::fetch_lyrics,
            cover_fetch::fetch_covers,
            genre_fetch::fetch_genres,
            analytics::analytics_remember_tracks,
            analytics::analytics_record_play,
            analytics::analytics_record_events,
            analytics::analytics_swell,
            analytics::analytics_top_songs,
            analytics::analytics_play_counts,
            analytics::analytics_recommendation_seeds,
            analytics::analytics_stats,
            analytics::analytics_clear,
            analytics_transfer::export_analytics,
            analytics_transfer::export_analytics_window,
            analytics_transfer::import_analytics,
        ])
        .build(context)
        .expect("error while running tauri application");

    app.run(|handle, event| {
        // The media controls have to be let go of while the app is still here,
        // or the song stays in the system's own controls after it has closed.
        if let tauri::RunEvent::Exit = event {
            if let Some(diagnostics) = handle.try_state::<diagnostics::Diagnostics>() {
                diagnostics.stop();
            }
            #[cfg(any(target_os = "android", target_os = "linux"))]
            if let Some(stream) = handle.try_state::<audio_stream::AudioStream>() {
                stream.shutdown();
            }
            #[cfg(target_os = "linux")]
            if let Some(player) = handle.try_state::<linux_playback::NativePlayback>() {
                player.shutdown();
            }
            if let Some(presence) = handle.try_state::<presence::Presence>() {
                presence.shutdown();
            }
            if let Some(server) = handle.try_state::<api::Api>() {
                server.shutdown();
            }
        }
    });
}
