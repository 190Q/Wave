use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
#[cfg(desktop)]
use tauri::{Monitor, PhysicalSize, WebviewWindow};
use tauri::{AppHandle, Manager, Runtime, State};

use crate::identity;
use crate::playlists;
use crate::source::TrackMeta;
use crate::spotify::{SpotifyAccount, SpotifyStatus};
use crate::update::UpdateInfo;

const STATE_FILE: &str = "state.json";

/// A playlist the user built by hand.
pub const CUSTOM_KIND: &str = "custom";
/// A playlist the generator filled, whose songs may still be waiting.
pub const GENERATED_KIND: &str = "generated";

/// How many `Ctrl+Shift+1..9` action slots the UI offers.
pub const SLOT_COUNT: usize = 9;
const MIN_WIDTH: u32 = 485;
const MIN_HEIGHT: u32 = 240;
const DEFAULT_MINI_CORNER: u8 = 4;

#[cfg(any(target_os = "linux", test))]
fn is_hyprland_environment(signature: Option<&str>, desktop: Option<&str>, session: Option<&str>) -> bool {
    signature.is_some_and(|value| !value.is_empty())
        || [desktop, session].into_iter().flatten().any(|value| {
            value.split(':').any(|part| part.trim().eq_ignore_ascii_case("hyprland"))
        })
}

fn legacy_automix_fade_mode() -> String {
    "legacy".to_string()
}

fn sanitise_settings(settings: &mut Settings) {
    if !matches!(settings.shuffle_mode.as_str(),
        "no-repeats" | "true-random" | "true-random-all" | "artist-mix" | "album-order" | "genre-order" | "artist-order")
    {
        settings.shuffle_mode = "no-repeats".to_string();
    }
    settings.audiobook_rewind_seconds = settings.audiobook_rewind_seconds.clamp(1, 300);
    settings.audiobook_min_minutes = settings.audiobook_min_minutes.clamp(1, 1440);
    settings.generated_playlist_songs = settings.generated_playlist_songs.clamp(1, 100);
    if !matches!(settings.audiobook_match_mode.as_str(), "all" | "any" | "one" | "off") {
        settings.audiobook_match_mode = "all".to_string();
    }
    let mut seen = HashSet::new();
    settings.audiobook_extensions = settings.audiobook_extensions.iter()
        .map(|value| value.trim().trim_start_matches('.').to_lowercase())
        .filter(|value| !value.is_empty() && value.chars().all(|ch| {
            !ch.is_control() && !ch.is_whitespace()
                && !matches!(ch, '.' | ',' | ';' | '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\u{feff}')
        }))
        .filter(|value| seen.insert(value.clone()))
        .collect();
    sanitise_automix(&mut settings.automix);
}

fn sanitise_automix(settings: &mut AutomixSettings) {
    if settings.fade_mode == "legacy" {
        settings.fade_mode = if settings.enabled { "advanced" } else { "default" }.to_string();
    }
    if !matches!(settings.fade_mode.as_str(), "none" | "default" | "advanced") {
        settings.fade_mode = "default".to_string();
    }
    settings.enabled = settings.fade_mode == "advanced";
    sanitise_transition_options(
        &mut settings.transition_type,
        &mut settings.fade_in_ms,
        &mut settings.fade_out_ms,
        &mut settings.curve,
        &mut settings.silence_threshold_db,
        &mut settings.min_silence_ms,
        &mut settings.max_leading_silence_ms,
        &mut settings.max_trailing_silence_ms,
        &mut settings.beat_mode,
        &mut settings.tempo_tolerance_percent,
        &mut settings.beat_confidence_percent,
        &mut settings.mix_length_beats,
    );
    settings.duration_ms = settings.duration_ms.clamp(0, 12_000);
    settings.transition_lead_ms = settings.transition_lead_ms.clamp(0, 12_000);
    settings.short_track_limit_ms = settings.short_track_limit_ms.clamp(0, 180_000);
    if !matches!(settings.sample_rate.as_str(),
        "automatic" | "not-converted" | "44100" | "48000" | "88200" | "96000" | "176400" | "192000")
    {
        settings.sample_rate = "automatic".to_string();
    }
    settings.profiles.truncate(50);
    for profile in &mut settings.profiles {
        profile.id = profile.id.trim().chars().take(80).collect();
        profile.name = profile.name.trim().chars().take(80).collect();
        sanitise_profile_options(&mut profile.options);
    }
    settings.profiles.retain(|profile| !profile.id.is_empty() && !profile.name.is_empty());
    let profile_ids: HashSet<String> = settings.profiles.iter().map(|profile| profile.id.clone()).collect();
    settings.context_rules.truncate(200);
    for rule in &mut settings.context_rules {
        rule.value = rule.value.trim().chars().take(160).collect();
    }
    settings.context_rules.retain(|rule| {
        matches!(rule.kind.as_str(), "album" | "artist" | "playlist" | "genre")
            && !rule.value.is_empty()
            && profile_ids.contains(&rule.profile_id)
    });
    settings.track_overrides.retain(|id, _| !id.trim().is_empty());
    for override_settings in settings.track_overrides.values_mut() {
        sanitise_profile_options(&mut override_settings.options);
    }
}

fn sanitise_transition_options(
    transition_type: &mut String,
    fade_in_ms: &mut u32,
    fade_out_ms: &mut u32,
    curve: &mut String,
    silence_threshold_db: &mut i32,
    min_silence_ms: &mut u32,
    max_leading_silence_ms: &mut u32,
    max_trailing_silence_ms: &mut u32,
    beat_mode: &mut String,
    tempo_tolerance_percent: &mut u8,
    beat_confidence_percent: &mut u8,
    mix_length_beats: &mut u8,
) {
    if !matches!(transition_type.as_str(), "remove-silence" | "remove-silence-crossfade" | "crossfade" | "fade-then-cut") {
        *transition_type = "remove-silence-crossfade".to_string();
    }
    *fade_in_ms = (*fade_in_ms).clamp(0, 12_000);
    *fade_out_ms = (*fade_out_ms).clamp(0, 12_000);
    if !matches!(curve.as_str(), "linear" | "smoothstep" | "equal-power") {
        *curve = "equal-power".to_string();
    }
    *silence_threshold_db = (*silence_threshold_db).clamp(-90, -10);
    *min_silence_ms = (*min_silence_ms).clamp(50, 10_000);
    *max_leading_silence_ms = (*max_leading_silence_ms).clamp(0, 30_000);
    *max_trailing_silence_ms = (*max_trailing_silence_ms).clamp(0, 30_000);
    if !matches!(beat_mode.as_str(), "off" | "frequent-subtle" | "rare-pronounced" | "custom") {
        *beat_mode = "frequent-subtle".to_string();
    }
    *tempo_tolerance_percent = (*tempo_tolerance_percent).clamp(1, 50);
    *beat_confidence_percent = (*beat_confidence_percent).min(100);
    *mix_length_beats = (*mix_length_beats).clamp(1, 64);
}

fn sanitise_profile_options(options: &mut AutomixProfileOptions) {
    if options.transition_type.as_ref().is_some_and(|value| {
        !matches!(value.as_str(), "remove-silence" | "remove-silence-crossfade" | "crossfade" | "fade-then-cut")
    }) {
        options.transition_type = None;
    }
    for value in [&mut options.fade_in_ms, &mut options.fade_out_ms] {
        if let Some(ms) = value {
            *ms = (*ms).clamp(0, 12_000);
        }
    }
    if options.curve.as_ref().is_some_and(|value| !matches!(value.as_str(), "linear" | "smoothstep" | "equal-power")) {
        options.curve = None;
    }
    if let Some(value) = options.silence_threshold_db.as_mut() {
        *value = (*value).clamp(-90, -10);
    }
    if let Some(value) = options.min_silence_ms.as_mut() {
        *value = (*value).clamp(50, 10_000);
    }
    for value in [&mut options.max_leading_silence_ms, &mut options.max_trailing_silence_ms] {
        if let Some(ms) = value {
            *ms = (*ms).clamp(0, 30_000);
        }
    }
    if options.beat_mode.as_ref().is_some_and(|value| {
        !matches!(value.as_str(), "off" | "frequent-subtle" | "rare-pronounced" | "custom")
    }) {
        options.beat_mode = None;
    }
    if let Some(value) = options.tempo_tolerance_percent.as_mut() {
        *value = (*value).clamp(1, 50);
    }
    if let Some(value) = options.beat_confidence_percent.as_mut() {
        *value = (*value).min(100);
    }
    if let Some(value) = options.mix_length_beats.as_mut() {
        *value = (*value).clamp(1, 64);
    }
}

#[cfg(target_os = "linux")]
fn is_hyprland_session() -> bool {
    is_hyprland_environment(
        std::env::var("HYPRLAND_INSTANCE_SIGNATURE").ok().as_deref(),
        std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
        std::env::var("XDG_SESSION_DESKTOP").ok().as_deref(),
    )
}

#[cfg(not(target_os = "linux"))]
fn is_hyprland_session() -> bool {
    false
}

static MIN_FRAME: OnceLock<(u32, u32)> = OnceLock::new();
pub const SETTINGS_EVENT: &str = "settings-changed";
pub const STATE_CHANGED_EVENT: &str = "state-changed";

// A phone has one window, filling the screen, so the frame, the slots and the
// mini player are desktop-only from here down.
#[cfg(desktop)]
const MINI_WIDTH: f64 = 340.0;
#[cfg(desktop)]
const MINI_HEIGHT: f64 = 92.0;
#[cfg(desktop)]
const MINI_CORNER_COUNT: u8 = 4;
#[cfg(desktop)]
static MINI_RETURN_FRAME: Mutex<Option<WindowGeometry>> = Mutex::new(None);

#[cfg(desktop)]
static NORMAL_FRAME: Mutex<Option<WindowGeometry>> = Mutex::new(None);

#[cfg(desktop)]
static LAST_FRAME: Mutex<Option<WindowGeometry>> = Mutex::new(None);

#[cfg(desktop)]
static PROFILE_WINDOW_PENDING: Mutex<Option<bool>> = Mutex::new(None);

/// One band of the equaliser.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqBand {
    pub id: String,
    /// The Web Audio filter name: `peaking`, `lowShelf`, `highShelf`, `lowPass`,
    /// `highPass`, `bandPass` or `notch`.
    pub kind: String,
    pub freq: f64,
    pub gain: f64,
    pub q: f64,
    pub enabled: bool,
}

impl Default for EqBand {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: "peaking".to_string(),
            freq: 1_000.0,
            gain: 0.0,
            q: 1.0,
            enabled: true,
        }
    }
}

/// A saved curve, with the settings that go with it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqPreset {
    pub id: String,
    pub name: String,
    /// `manual`, or `autoeq` for an imported measurement.
    pub source: String,
    pub bands: Vec<EqBand>,
    pub auto_preamp: bool,
    pub preamp_db: f64,
    pub limiter: bool,
}

impl Default for EqPreset {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            source: "manual".to_string(),
            bands: Vec::new(),
            auto_preamp: true,
            preamp_db: 0.0,
            limiter: true,
        }
    }
}

/// A curve that is picked automatically for one album, artist, playlist or genre.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EqContextRule {
    /// `album`, `artist`, `playlist` or `genre`.
    pub kind: String,
    pub value: String,
    pub preset_id: String,
}

impl Default for EqContextRule {
    fn default() -> Self {
        Self {
            kind: "album".to_string(),
            value: String::new(),
            preset_id: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomixSettings {
    #[serde(default = "legacy_automix_fade_mode")]
    pub fade_mode: String,
    pub enabled: bool,
    pub transition_type: String,
    pub duration_ms: u32,
    pub fade_in_ms: u32,
    pub fade_out_ms: u32,
    pub link_fades: bool,
    pub transition_lead_ms: u32,
    pub curve: String,
    pub silence_threshold_db: i32,
    pub min_silence_ms: u32,
    pub max_leading_silence_ms: u32,
    pub max_trailing_silence_ms: u32,
    pub beat_mode: String,
    pub tempo_tolerance_percent: u8,
    pub beat_confidence_percent: u8,
    pub mix_length_beats: u8,
    pub automatic_next: bool,
    pub manual_skip: bool,
    pub queue_jump: bool,
    pub short_track_limit_ms: u32,
    pub preserve_same_album: bool,
    pub preserve_same_artist: bool,
    pub preserve_shuffled_album: bool,
    pub sample_rate: String,
    pub profiles: Vec<AutomixProfile>,
    pub context_rules: Vec<AutomixContextRule>,
    pub track_overrides: HashMap<String, AutomixTrackOverride>,
}

impl Default for AutomixSettings {
    fn default() -> Self {
        Self {
            fade_mode: "default".to_string(),
            enabled: false,
            transition_type: "remove-silence-crossfade".to_string(),
            duration_ms: 6_000,
            fade_in_ms: 6_000,
            fade_out_ms: 6_000,
            link_fades: true,
            transition_lead_ms: 0,
            curve: "equal-power".to_string(),
            silence_threshold_db: -48,
            min_silence_ms: 500,
            max_leading_silence_ms: 3_000,
            max_trailing_silence_ms: 5_000,
            beat_mode: "frequent-subtle".to_string(),
            tempo_tolerance_percent: 10,
            beat_confidence_percent: 70,
            mix_length_beats: 8,
            automatic_next: true,
            manual_skip: true,
            queue_jump: true,
            short_track_limit_ms: 30_000,
            preserve_same_album: true,
            preserve_same_artist: false,
            preserve_shuffled_album: true,
            sample_rate: "automatic".to_string(),
            profiles: Vec::new(),
            context_rules: Vec::new(),
            track_overrides: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomixProfileOptions {
    pub transition_type: Option<String>,
    pub fade_in_ms: Option<u32>,
    pub fade_out_ms: Option<u32>,
    pub curve: Option<String>,
    pub silence_threshold_db: Option<i32>,
    pub min_silence_ms: Option<u32>,
    pub max_leading_silence_ms: Option<u32>,
    pub max_trailing_silence_ms: Option<u32>,
    pub beat_mode: Option<String>,
    pub tempo_tolerance_percent: Option<u8>,
    pub beat_confidence_percent: Option<u8>,
    pub mix_length_beats: Option<u8>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomixProfile {
    pub id: String,
    pub name: String,
    pub options: AutomixProfileOptions,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomixContextRule {
    pub kind: String,
    pub value: String,
    pub profile_id: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutomixTrackOverride {
    pub enabled: Option<bool>,
    pub options: AutomixProfileOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: String,
    pub tidal_quality: String,
    pub volume: u8,
    pub normalize_volume: bool,
    pub trim_trailing_silence: bool,
    pub recent_colours: Vec<String>,
    pub resume_on_launch: bool,
    pub resume_collections: bool,
    pub shuffle_mode: String,
    pub generated_playlist_songs: u32,
    pub generated_playlist_require_youtube_match: bool,
    pub show_automatic_collections: bool,
    pub audiobooks_in_automatic_collections: bool,
    pub audiobook_match_mode: String,
    pub audiobook_identify_by_genre: bool,
    pub audiobook_identify_by_length: bool,
    pub audiobook_extensions: Vec<String>,
    #[serde(alias = "audiobookRewindMinMinutes")]
    pub audiobook_min_minutes: u32,
    pub audiobook_chapters: bool,
    pub audiobook_chapters_enabled: bool,
    pub audiobook_chapter_progress: bool,
    pub audiobook_show_shuffle_repeat: bool,
    pub audiobook_media_buttons_seek: bool,
    pub audiobook_progress_percentage: bool,
    pub audiobook_percentage_on_elapsed: bool,
    pub audiobook_rewind_enabled: bool,
    pub audiobook_rewind_seconds: u32,
    pub audiobook_ignore_eq: bool,
    pub audiobook_ignore_normalisation: bool,
    pub background_playback: bool,
    pub stop_playback_on_close: bool,
    #[cfg(target_os = "android")]
    pub headphone_boost: bool,
    pub reduce_motion: String,
    pub font: String,
    pub remember_window: bool,
    pub show_titlebar: Option<bool>,
    pub always_on_top: bool,
    pub mini_player: bool,
    pub mini_corner: u8,
    pub mini_show_shuffle_repeat: bool,
    pub mini_cover_background: bool,
    pub search_algorithm: String,
    pub shortcut_slots: Vec<String>,
    pub analytics_enabled: bool,
    /// Shows the song in the system's own controls: the Windows media flyout
    /// and the media keys, or MPRIS on Linux.
    pub system_media_controls: bool,
    /// Shows the song on the Discord profile. Off until it is asked for.
    #[cfg(desktop)]
    pub discord_presence: bool,
    pub local_api_enabled: bool,
    /// Looks for a newer release and offers to install it. On by default.
    pub auto_update: bool,
    /// Whether the equaliser is in the signal path at all.
    pub eq_enabled: bool,
    /// The bands being edited. Empty means a flat curve.
    pub eq_bands: Vec<EqBand>,
    /// Levels the curve so a boost cannot push it into clipping.
    pub eq_auto_preamp: bool,
    /// A trim added on top of the automatic preamp, in decibels.
    pub eq_preamp_db: f64,
    /// The safety limiter after the equaliser.
    pub eq_limiter: bool,
    /// Saved curves.
    pub eq_presets: Vec<EqPreset>,
    /// The preset the bands were last taken from.
    pub eq_active_preset_id: Option<String>,
    /// Album, artist, playlist or genre -> preset id.
    pub eq_context_rules: Vec<EqContextRule>,
    pub automix: AutomixSettings,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            theme: "adaptive".to_string(),
            tidal_quality: "max".to_string(),
            volume: 70,
            normalize_volume: true,
            trim_trailing_silence: false,
            recent_colours: Vec::new(),
            resume_on_launch: true,
            resume_collections: true,
            shuffle_mode: "no-repeats".to_string(),
            generated_playlist_songs: 50,
            generated_playlist_require_youtube_match: true,
            show_automatic_collections: true,
            audiobooks_in_automatic_collections: false,
            audiobook_match_mode: "all".to_string(),
            audiobook_identify_by_genre: false,
            audiobook_identify_by_length: false,
            audiobook_extensions: vec!["m4b".to_string()],
            audiobook_min_minutes: 120,
            audiobook_chapters: true,
            audiobook_chapters_enabled: true,
            audiobook_chapter_progress: false,
            audiobook_show_shuffle_repeat: false,
            audiobook_media_buttons_seek: true,
            audiobook_progress_percentage: false,
            audiobook_percentage_on_elapsed: false,
            audiobook_rewind_enabled: false,
            audiobook_rewind_seconds: 30,
            audiobook_ignore_eq: false,
            audiobook_ignore_normalisation: false,
            background_playback: true,
            stop_playback_on_close: false,
            #[cfg(target_os = "android")]
            headphone_boost: true,
            reduce_motion: "system".to_string(),
            font: "alte-haas".to_string(),
            remember_window: true,
            show_titlebar: None,
            always_on_top: false,
            mini_player: false,
            mini_corner: DEFAULT_MINI_CORNER,
            mini_show_shuffle_repeat: false,
            mini_cover_background: true,
            search_algorithm: "substring".to_string(),
            shortcut_slots: Vec::new(),
            analytics_enabled: true,
            system_media_controls: true,
            #[cfg(desktop)]
            discord_presence: false,
            local_api_enabled: false,
            auto_update: true,
            eq_enabled: false,
            eq_bands: Vec::new(),
            eq_auto_preamp: true,
            eq_preamp_db: 0.0,
            eq_limiter: true,
            eq_presets: Vec::new(),
            eq_active_preset_id: None,
            eq_context_rules: Vec::new(),
            automix: AutomixSettings::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Playlist {
    pub id: String,
    pub name: String,
    pub track_ids: Vec<String>,
    pub created_at: u64,
    pub kind: String,
    pub entries: Vec<String>,
    pub pending: Vec<PendingTrack>,
}

impl Default for Playlist {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            track_ids: Vec::new(),
            created_at: 0,
            kind: CUSTOM_KIND.to_string(),
            entries: Vec::new(),
            pending: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct PendingTrack {
    pub id: String,
    pub title: String,
    pub artists: Vec<String>,
    pub album: String,
    pub album_artist: String,
    pub genres: Vec<String>,
    pub isrc: String,
    pub cover_url: Option<String>,
    pub cover_path: Option<String>,
    pub release_date: String,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub duration_ms: Option<u64>,
    #[serde(skip)]
    pub synced_lyrics: Option<String>,
    /// Where it came from. Kept in the catalog rather than sent to the UI.
    #[serde(skip)]
    pub source: String,
    #[serde(skip)]
    pub source_id: String,
}

impl PendingTrack {
    /// A waiting entry for a song a source offered but the library lacks.
    pub fn from_meta(meta: &TrackMeta, source: &str, source_id: &str) -> Self {
        Self {
            id: identity::new_id(),
            title: meta.title.clone(),
            artists: meta.artists.clone(),
            album: meta.album.clone(),
            album_artist: meta.album_artist.clone(),
            genres: meta.genres.clone(),
            isrc: meta.isrc.clone(),
            cover_url: meta.cover_url.clone(),
            cover_path: None,
            release_date: meta.release_date.clone(),
            track_number: meta.track_number,
            disc_number: meta.disc_number,
            duration_ms: meta.duration_ms,
            synced_lyrics: None,
            source: if source == "wavelist" && meta.wavelist_uses_tidal() {
                "wavelist-tidal".to_string()
            } else {
                source.to_string()
            },
            source_id: if source == "tidal" {
                meta.tidal_id().unwrap_or_else(|| source_id.to_string())
            } else if source == "wavelist" && meta.wavelist_uses_tidal() {
                meta.tidal_id().unwrap_or_else(|| source_id.to_string())
            } else if source == "wavelist" {
                meta.youtube_id().unwrap_or_else(|| source_id.to_string())
            } else {
                source_id.to_string()
            },
        }
    }

    /// The metadata the downloader needs to fetch it.
    pub fn meta(&self) -> TrackMeta {
        TrackMeta {
            title: self.title.clone(),
            artists: self.artists.clone(),
            album: self.album.clone(),
            album_artist: self.album_artist.clone(),
            release_date: self.release_date.clone(),
            track_number: self.track_number,
            disc_number: self.disc_number,
            genres: self.genres.clone(),
            isrc: self.isrc.clone(),
            cover_url: self.cover_url.clone(),
            duration_ms: self.duration_ms,
            youtube_id: matches!(self.source.as_str(), "wavelist" | "youtube")
                .then(|| crate::youtube::video_id(&self.source_id)).flatten(),
            tidal_id: (self.source == "tidal" || self.source == "wavelist-tidal")
                .then(|| self.source_id.clone()),
            source_url: (self.source == "tidal" || self.source == "wavelist-tidal")
                .then(|| crate::tidal::track_link(&self.source_id)).flatten(),
            download_source: match self.source.as_str() {
                "tidal" | "wavelist-tidal" => Some("tidal".to_string()),
                "wavelist" | "youtube" => Some("youtube".to_string()),
                _ => None,
            },
            ..TrackMeta::default()
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Playback {
    pub source_id: Option<String>,
    pub source_name: String,
    pub source_order: Vec<String>,
    pub order: Vec<String>,
    pub cursor: usize,
    pub position_ms: u64,
    pub shuffle: bool,
    pub repeat: String,
    pub muted: bool,
}

impl Default for Playback {
    fn default() -> Self {
        Self {
            source_id: None,
            source_name: String::new(),
            source_order: Vec::new(),
            order: Vec::new(),
            cursor: 0,
            position_ms: 0,
            shuffle: false,
            repeat: "off".to_string(),
            muted: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Session {
    pub playback: Playback,
    pub collection_playback: HashMap<String, Playback>,
    pub recents: Vec<String>,
    pub filter: String,
    pub sort: String,
    pub queue_open: bool,
    pub saved_at: u64,
}

impl Default for Session {
    fn default() -> Self {
        Self {
            playback: Playback::default(),
            collection_playback: HashMap::new(),
            recents: Vec::new(),
            filter: "all".to_string(),
            sort: "name".to_string(),
            queue_open: false,
            saved_at: 0,
        }
    }
}

/// Where the window sat when it was last closed: its outer size in logical
/// units, its position in physical pixels, the monitor it was on, and whether
/// it was maximised.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowGeometry {
    pub width: u32,
    pub height: u32,
    pub x: i32,
    pub y: i32,
    pub monitor: Option<String>,
    pub maximized: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowSlot {
    #[serde(flatten)]
    pub geometry: WindowGeometry,
    pub mini_player: bool,
}

/// How much of a saved frame a slot snap puts back: all of it, or one half.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SnapPart {
    Frame,
    Size,
    Position,
}

/// One entry in the import history, newest first.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportRecord {
    /// Where it came from: `spotify` or `folder`.
    pub source: String,
    /// The playlist or folder it brought in.
    pub name: String,
    /// A short summary, such as `12 songs`.
    pub detail: String,
}

/// How many imports the history keeps.
pub const RECENT_IMPORT_LIMIT: usize = 3;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Bookmark {
    pub id: String,
    pub name: String,
    pub position_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PersistedState {
    pub settings: Settings,
    #[cfg(any(target_os = "android", test))]
    android_playback_close_migrated: bool,
    pub playlists: Vec<Playlist>,
    pub likes: Vec<String>,
    pub bookmarks: HashMap<String, Vec<Bookmark>>,
    pub artwork_colours: HashMap<String, String>,
    pub session: Session,
    pub window: Option<WindowGeometry>,
    /// One saved frame per `Ctrl+Shift+1..9` slot, for the snap action.
    pub window_slots: Vec<Option<WindowSlot>>,
    /// The last few imports, newest first.
    pub recent_imports: Vec<ImportRecord>,
    /// The last Spotify setup answer, so a restart does not start from nothing.
    pub spotify: Option<SpotifyStatus>,
    pub spotify_account: Option<SpotifyAccount>,
    /// The newer release last found, offered again without another check.
    pub update: Option<UpdateInfo>,
}

/// In-memory copy of [`PersistedState`], guarded for the command handlers.
pub struct Store {
    inner: Mutex<PersistedState>,
    settings_operation: Mutex<()>,
}

impl Store {
    pub fn load<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        note_min_frame(app);
        Self::load_profile(app, &crate::profiles::active_id(app))
    }

    pub fn load_profile<R: Runtime>(app: &AppHandle<R>, profile: &str) -> Result<Self, String> {
        let path = initial_state_path_for(app, profile)?;
        let store = Self::load_at_path(&path, is_hyprland_session())?;
        #[cfg(desktop)]
        let shared = crate::dev_library::shared();
        #[cfg(not(desktop))]
        let shared = false;
        if !shared {
            if let Err(error) = seed_state_backup(&path) {
                eprintln!("could not prepare the state recovery copy: {error}");
            }
        }
        Ok(store)
    }

    pub fn replace(&self, next: Self) {
        let _operation = self.settings_operation();
        *self.guard() = next.inner.into_inner().unwrap_or_else(|error| error.into_inner());
    }

    fn load_at_path(path: &Path, hyprland: bool) -> Result<Self, String> {
        let mut state = read_state_at_path(path)?;
        #[cfg(target_os = "android")]
        migrate_android_playback_close(&mut state);
        sanitise_geometries(&mut state);
        sanitise_settings(&mut state.settings);
        if hyprland {
            state.settings.mini_player = false;
        }
        Ok(Self {
            inner: Mutex::new(state),
            settings_operation: Mutex::new(()),
        })
    }

    /// A clone of the current state.
    pub fn snapshot(&self) -> PersistedState {
        self.guard().clone()
    }

    pub fn analytics_enabled(&self) -> bool {
        self.guard().settings.analytics_enabled
    }

    fn guard(&self) -> MutexGuard<'_, PersistedState> {
        // A poisoned lock only means another command panicked mid-write.
        self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn settings_operation(&self) -> MutexGuard<'_, ()> {
        self.settings_operation.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn try_update(
        &self,
        edit: impl FnOnce(&mut PersistedState) -> Result<(), String>,
    ) -> Result<PersistedState, String> {
        let mut guard = self.guard();
        edit(&mut guard)?;
        Ok(guard.clone())
    }

    pub fn edit(&self, edit: impl FnOnce(&mut PersistedState)) {
        let mut guard = self.guard();
        edit(&mut guard);
    }

    pub fn update_saved<R: Runtime>(
        &self,
        app: &AppHandle<R>,
        edit: impl FnOnce(&mut PersistedState),
    ) -> Result<PersistedState, String> {
        self.update_at_path(&state_path(app)?, edit)
    }

    fn update_at_path(
        &self,
        path: &Path,
        edit: impl FnOnce(&mut PersistedState),
    ) -> Result<PersistedState, String> {
        self.try_update_at_path(path, |state| {
            edit(state);
            Ok::<_, String>(())
        }).map(|(_, state)| state)
    }

    fn try_update_at_path<T, E: From<String>>(
        &self,
        path: &Path,
        edit: impl FnOnce(&mut PersistedState) -> Result<T, E>,
    ) -> Result<(T, PersistedState), E> {
        let mut guard = self.guard();
        let previous = guard.clone();
        let result = match edit(&mut guard) {
            Ok(result) => result,
            Err(error) => {
                *guard = previous;
                return Err(error);
            }
        };
        if let Err(error) = write_state(path, &guard) {
            *guard = previous;
            return Err(error.into());
        }
        Ok((result, guard.clone()))
    }

    pub fn save<R: Runtime>(&self, app: &AppHandle<R>) -> Result<(), String> {
        let path = state_path(app)?;
        self.save_at_path(&path)
    }

    fn save_at_path(&self, path: &Path) -> Result<(), String> {
        write_state(path, &self.guard())
    }
}

#[cfg(any(target_os = "android", test))]
fn migrate_android_playback_close(state: &mut PersistedState) {
    if !state.android_playback_close_migrated {
        state.settings.stop_playback_on_close = false;
        state.android_playback_close_migrated = true;
    }
}

fn state_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = crate::profiles::config_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    Ok(dir.join(STATE_FILE))
}

pub fn state_file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    state_path(app)
}

fn initial_state_path_for<R: Runtime>(app: &AppHandle<R>, profile: &str) -> Result<PathBuf, String> {
    let local = crate::profiles::scoped(
        app.path().app_config_dir().map_err(|error| error.to_string())?,
        profile,
    ).join(STATE_FILE);
    #[cfg(desktop)]
    if crate::dev_library::shared() {
        if local.is_file() {
            return Ok(local);
        }
        return Ok(crate::profiles::scoped(
            crate::dev_library::installed_config_dir(app)?,
            profile,
        ).join(STATE_FILE));
    }
    Ok(local)
}

fn state_backup_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".recovery");
    PathBuf::from(name)
}

#[derive(Debug)]
enum StateReadError {
    Io(String),
    Invalid(String),
}

impl std::fmt::Display for StateReadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(error) | Self::Invalid(error) => formatter.write_str(error),
        }
    }
}

fn read_state_file(path: &Path) -> Result<Option<PersistedState>, StateReadError> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StateReadError::Io(format!("could not read {}: {error}", path.display()))),
    };
    serde_json::from_slice(&raw)
        .map(Some)
        .map_err(|e| StateReadError::Invalid(format!("{} is not valid state: {e}", path.display())))
}

fn read_state_at_path(path: &Path) -> Result<PersistedState, String> {
    let primary = match read_state_file(path) {
        Ok(Some(state)) => return Ok(state),
        Ok(None) => None,
        Err(StateReadError::Invalid(error)) => Some(error),
        Err(StateReadError::Io(error)) => return Err(error),
    };
    let backup = state_backup_path(path);
    match read_state_file(&backup) {
        Ok(Some(state)) => {
            eprintln!("wave: using the state recovery copy at {}", backup.display());
            Ok(state)
        }
        Ok(None) => primary.map_or_else(|| Ok(PersistedState::default()), Err),
        Err(error) => match primary {
            Some(primary) => Err(format!("{primary}; {error}")),
            None => Err(error.to_string()),
        },
    }
}

fn sync_state_directory(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Err(error) = fs::File::open(parent).and_then(|dir| dir.sync_all()) {
            eprintln!("could not sync {}: {error}", parent.display());
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

fn replace_state_file(
    path: &Path,
    bytes: &[u8],
    replace: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| format!("could not locate {}", path.display()))?;
    let mut temp = tempfile::Builder::new().prefix(".wave-state-").tempfile_in(parent)
        .map_err(|e| format!("could not prepare {}: {e}", path.display()))?;
    temp.write_all(bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| format!("could not write {}: {e}", path.display()))?;
    let temp = temp.into_temp_path();
    replace(&temp, path).map_err(|e| format!("could not replace {}: {e}", path.display()))?;
    sync_state_directory(path);
    Ok(())
}

fn seed_state_backup(path: &Path) -> Result<(), String> {
    let raw = match fs::read(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("could not read {}: {error}", path.display())),
    };
    if serde_json::from_slice::<PersistedState>(&raw).is_ok() {
        replace_state_file(&state_backup_path(path), &raw, |temp, target| fs::rename(temp, target))?;
    }
    Ok(())
}

fn preserve_damaged_state(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| format!("could not locate {}", path.display()))?;
    let mut saved = tempfile::Builder::new().prefix("state.json.corrupt-").tempfile_in(parent)
        .map_err(|e| format!("could not preserve {}: {e}", path.display()))?;
    saved.write_all(bytes)
        .and_then(|_| saved.as_file().sync_all())
        .map_err(|e| format!("could not preserve {}: {e}", path.display()))?;
    let (_, saved_path) = saved.keep()
        .map_err(|e| format!("could not preserve {}: {}", path.display(), e.error))?;
    sync_state_directory(&saved_path);
    eprintln!("wave: preserved damaged state at {}", saved_path.display());
    Ok(())
}

fn write_state(path: &Path, state: &PersistedState) -> Result<(), String> {
    write_state_with(path, state, |temp, target| fs::rename(temp, target))
}

fn write_state_with(
    path: &Path,
    state: &PersistedState,
    replace: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Result<(), String> {
    let json = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    let backup = state_backup_path(path);
    let previous = match fs::read(path) {
        Ok(raw) => Some(raw),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(format!("could not read {}: {error}", path.display())),
    };
    let seed_backup = match previous {
        Some(raw) if serde_json::from_slice::<PersistedState>(&raw).is_ok() => {
            replace_state_file(&backup, &raw, |temp, target| fs::rename(temp, target))?;
            false
        }
        Some(raw) => {
            if read_state_file(&backup).map_err(|error| error.to_string())?.is_none() {
                return Err(format!("{} is not valid state and has no recovery copy", path.display()));
            }
            preserve_damaged_state(path, &raw)?;
            false
        }
        None => read_state_file(&backup).map_err(|error| error.to_string())?.is_none(),
    };
    replace_state_file(path, json.as_bytes(), replace)?;
    if seed_backup {
        if let Err(error) = replace_state_file(&backup, json.as_bytes(), |temp, target| fs::rename(temp, target)) {
            eprintln!("could not prepare the state recovery copy: {error}");
        }
    }
    Ok(())
}

pub fn remap_ids<R: Runtime>(
    app: &AppHandle<R>,
    store: &Store,
    tracks: &HashMap<String, String>,
    playlists: &HashMap<String, String>,
) -> Result<(), String> {
    remap_ids_at(store, &state_path(app)?, tracks, playlists)
}

pub fn remap_ids_at(
    store: &Store,
    path: &Path,
    tracks: &HashMap<String, String>,
    playlists: &HashMap<String, String>,
) -> Result<(), String> {
    if tracks.is_empty() && playlists.is_empty() {
        return Ok(());
    }

    store.update_at_path(path, |state| {
        state.likes = remap(&std::mem::take(&mut state.likes), tracks);

        for (id, bookmarks) in std::mem::take(&mut state.bookmarks) {
            let id = tracks.get(&id).cloned().unwrap_or(id);
            state.bookmarks.entry(id).or_default().extend(bookmarks);
        }

        state.artwork_colours = std::mem::take(&mut state.artwork_colours)
            .into_iter()
            .map(|(id, colour)| (tracks.get(&id).cloned().unwrap_or(id), colour))
            .collect();

        remap_session_playback(&mut state.session, tracks, playlists);

        let recents = std::mem::take(&mut state.session.recents);
        state.session.recents = remap(&recents, tracks);
    }).map(|_| ())
}

fn remap_session_playback(
    session: &mut Session,
    tracks: &HashMap<String, String>,
    playlists: &HashMap<String, String>,
) {
    remap_playback(&mut session.playback, tracks, playlists);
    session.collection_playback = std::mem::take(&mut session.collection_playback)
        .into_iter()
        .map(|(id, mut playback)| {
            remap_playback(&mut playback, tracks, playlists);
            (playlists.get(&id).cloned().unwrap_or(id), playback)
        })
        .collect();
}

fn remap_playback(
    playback: &mut Playback,
    tracks: &HashMap<String, String>,
    playlists: &HashMap<String, String>,
) {
    playback.order = remap(&playback.order, tracks);
    playback.source_order = remap(&playback.source_order, tracks);
    if let Some(source) = playback.source_id.as_ref() {
        if let Some(id) = playlists.get(source) {
            playback.source_id = Some(id.clone());
        }
    }
}

fn remap(ids: &[String], map: &HashMap<String, String>) -> Vec<String> {
    ids.iter()
        .map(|id| map.get(id).cloned().unwrap_or_else(|| id.clone()))
        .collect()
}

/// Pushes an import onto the history and writes it, newest first.
pub fn remember_import<R: Runtime>(app: &AppHandle<R>, record: ImportRecord) {
    let store = app.state::<Store>();
    let _ = store.update_saved(app, |state| {
        state.recent_imports.insert(0, record);
        state.recent_imports.truncate(RECENT_IMPORT_LIMIT);
    });
}

#[tauri::command(async)]
pub fn get_state(app: AppHandle, store: State<'_, Store>) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    // Playlists live in the catalog, so the cached copy is refreshed on read.
    playlists::refresh(&app, &store)
}

#[derive(Debug)]
pub(crate) enum SettingsPatchError {
    Invalid(String),
    Failed(String),
}

impl From<String> for SettingsPatchError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

impl std::fmt::Display for SettingsPatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(error) | Self::Failed(error) => f.write_str(error),
        }
    }
}

fn merge_settings(current: &Settings, patch: Map<String, Value>) -> Result<Settings, SettingsPatchError> {
    let mut merged = serde_json::to_value(current)
        .map_err(|error| SettingsPatchError::Failed(format!("the settings could not be read: {error}")))?;
    let fields = merged.as_object_mut()
        .ok_or_else(|| SettingsPatchError::Failed("the settings could not be read".to_string()))?;
    for (name, value) in patch {
        if fields.contains_key(&name) {
            fields.insert(name, value);
        } else {
            return Err(SettingsPatchError::Invalid(format!("there is no {name} setting")));
        }
    }
    let mut settings = serde_json::from_value(merged)
        .map_err(|error| SettingsPatchError::Invalid(format!("the settings could not be read: {error}")))?;
    sanitise_settings(&mut settings);
    Ok(settings)
}

fn patch_settings_at_path(
    store: &Store,
    path: &Path,
    patch: Map<String, Value>,
) -> Result<(Settings, PersistedState), SettingsPatchError> {
    store.try_update_at_path(path, |state| {
        let before = state.settings.clone();
        state.settings = merge_settings(&before, patch)?;
        Ok(before)
    })
}

pub(crate) fn patch_settings_with(
    app: &AppHandle,
    store: &Store,
    patch: Map<String, Value>,
    notify: impl FnOnce(&PersistedState),
) -> Result<PersistedState, SettingsPatchError> {
    let _operation = store.settings_operation();
    let path = state_path(app)?;
    let before = store.snapshot().settings;
    let after = merge_settings(&before, patch.clone())?;
    let (before, committed) = save_settings_with_api(app, &before, &after, || {
        patch_settings_at_path(store, &path, patch)
    })?;
    apply_settings_changes(app, store, &before, &committed.settings);
    notify(&committed);
    Ok(committed)
}

fn validate_mini_player(settings: &Settings, hyprland: bool) -> Result<(), SettingsPatchError> {
    if hyprland && settings.mini_player {
        return Err(SettingsPatchError::Invalid(
            "the mini player is unavailable on Hyprland".to_string(),
        ));
    }
    Ok(())
}

fn save_settings_with_api(
    app: &AppHandle,
    before: &Settings,
    after: &Settings,
    save: impl FnOnce() -> Result<(Settings, PersistedState), SettingsPatchError>,
) -> Result<(Settings, PersistedState), SettingsPatchError> {
    validate_mini_player(after, is_hyprland_session())?;
    let started = !before.local_api_enabled && after.local_api_enabled;
    if started {
        app.state::<crate::api::Api>()
            .set_enabled(app, true)
            .map_err(SettingsPatchError::Failed)?;
    }

    let result = save();
    if result.is_err() && started {
        app.state::<crate::api::Api>().shutdown();
    }
    result
}

#[tauri::command(async)]
pub fn patch_settings(
    app: AppHandle,
    store: State<'_, Store>,
    patch: Map<String, Value>,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    patch_settings_with(&app, &store, patch, |_| {}).map_err(|error| error.to_string())
}

#[tauri::command(async)]
pub fn set_settings(
    app: AppHandle,
    store: State<'_, Store>,
    mut settings: Settings,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    sanitise_settings(&mut settings);
    let _operation = store.settings_operation();
    let path = state_path(&app)?;
    let before = store.snapshot().settings;
    let (before, committed) = save_settings_with_api(&app, &before, &settings, || {
        store.try_update_at_path(&path, |state| {
            let before = state.settings.clone();
            state.settings = settings.clone();
            Ok::<_, SettingsPatchError>(before)
        })
    }).map_err(|error| error.to_string())?;
    apply_settings_changes(&app, &store, &before, &committed.settings);
    Ok(committed)
}

pub(crate) fn apply_settings_changes(app: &AppHandle, store: &Store, before: &Settings, after: &Settings) {
    apply_settings_changes_with(app, store, before, after, false);
}

pub(crate) fn apply_profile_settings(app: &AppHandle, store: &Store, before: &Settings, after: &Settings) {
    #[cfg(desktop)]
    {
        *PROFILE_WINDOW_PENDING.lock().unwrap_or_else(|error| error.into_inner()) = Some(before.mini_player);
        let frame = store.snapshot().window;
        *NORMAL_FRAME.lock().unwrap_or_else(|error| error.into_inner()) = frame.clone();
        *LAST_FRAME.lock().unwrap_or_else(|error| error.into_inner()) = frame.clone();
        remember_mini_return_frame(frame.clone());
    }
    apply_settings_changes_with(app, store, before, after, true);
}

#[tauri::command]
pub fn finish_profile_window_switch(app: AppHandle, store: State<'_, Store>) -> Result<(), String> {
    let _work = crate::profiles::Work::try_start()?;
    #[cfg(desktop)]
    {
        let was_mini = *PROFILE_WINDOW_PENDING.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(was_mini) = was_mini {
            let window = app.get_webview_window("main").ok_or("The main window is unavailable.")?;
            let current = store.snapshot();
            if !was_mini && !current.settings.mini_player && current.settings.remember_window {
                if let Some(frame) = current.window {
                    if !frame.maximized || !window_is_maximized(&window) {
                        apply_geometry(&app, &window, &frame, SnapPart::Frame);
                    }
                }
            }
            apply_window_settings_with(&app, &store, was_mini, false);
            *PROFILE_WINDOW_PENDING.lock().unwrap_or_else(|error| error.into_inner()) = None;
        }
    }
    #[cfg(not(desktop))]
    let _ = (app, store);
    Ok(())
}

fn apply_settings_changes_with(app: &AppHandle, store: &Store, before: &Settings, after: &Settings, profile_switch: bool) {
    #[cfg(not(desktop))]
    let _ = (store, profile_switch);
    #[cfg(desktop)]
    if !profile_switch && (before.mini_player != after.mini_player
        || before.mini_corner != after.mini_corner)
    {
        apply_window_settings_with(app, store, before.mini_player, true);
    } else if !profile_switch && before.always_on_top != after.always_on_top {
        // Only the stacking changed, so the window is left where it stands.
        if let Some(window) = app.get_webview_window("main") {
            let _ = window
                .set_always_on_top(after.mini_player || after.always_on_top);
        }
    }

    let presence_changed = before.system_media_controls != after.system_media_controls;
    #[cfg(desktop)]
    let presence_changed = presence_changed || before.discord_presence != after.discord_presence;
    if presence_changed {
        if let Some(presence) = app.try_state::<crate::presence::Presence>() {
            presence.set_enabled(
                after.system_media_controls,
                #[cfg(desktop)]
                after.discord_presence,
            );
            #[cfg(target_os = "linux")]
            if (!before.system_media_controls && after.system_media_controls)
                || (!before.discord_presence && after.discord_presence)
            {
                if let Some(player) = app.try_state::<crate::linux_playback::NativePlayback>() {
                    player.refresh_presence(&presence);
                }
            }
        }
    }

    if before.local_api_enabled && !after.local_api_enabled {
        let _ = app.state::<crate::api::Api>().set_enabled(app, false);
    }
}

/// Puts the mini player in a corner, for the `m + 1..4` shortcuts.
#[cfg(desktop)]
#[tauri::command(async)]
pub fn place_mini_player(
    app: AppHandle,
    store: State<'_, Store>,
    corner: u8,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    let _operation = store.settings_operation();
    let corner = corner.clamp(1, MINI_CORNER_COUNT);
    let committed = store.update_saved(&app, |state| state.settings.mini_corner = corner)?;

    apply_window_settings(&app, &store, committed.settings.mini_player);
    Ok(committed)
}

/// There is no mini player on a phone, and nothing to put in a corner.
#[cfg(not(desktop))]
#[tauri::command(async)]
pub fn place_mini_player(
    app: AppHandle,
    store: State<'_, Store>,
    corner: u8,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    let _operation = store.settings_operation();
    let _ = corner;
    store.update_saved(&app, |state| state.settings.mini_corner = DEFAULT_MINI_CORNER)
}

/// The floor a frame is clamped to, which the window config decides.
fn min_frame() -> (u32, u32) {
    *MIN_FRAME.get().unwrap_or(&(MIN_WIDTH, MIN_HEIGHT))
}

/// Records the floor the window config asks for.
fn note_min_frame<R: Runtime>(app: &AppHandle<R>) {
    let windows = &app.config().app.windows;
    let Some(window) = windows
        .iter()
        .find(|window| window.label == "main")
        .or_else(|| windows.first())
    else {
        return;
    };

    let width = window.min_width.unwrap_or(f64::from(MIN_WIDTH));
    let height = window.min_height.unwrap_or(f64::from(MIN_HEIGHT));
    let _ = MIN_FRAME.set((width.max(0.0) as u32, height.max(0.0) as u32));
}

fn clamp_geometry(geometry: &mut WindowGeometry) {
    let (width, height) = min_frame();
    geometry.width = geometry.width.max(width);
    geometry.height = geometry.height.max(height);
}

fn sanitise_geometries(state: &mut PersistedState) {
    if let Some(window) = state.window.as_mut() {
        clamp_geometry(window);
    }
    for slot in state.window_slots.iter_mut().flatten() {
        if !slot.mini_player {
            clamp_geometry(&mut slot.geometry);
        }
    }
}

#[cfg(desktop)]
fn read_frame<R: Runtime>(window: &WebviewWindow<R>) -> Option<WindowGeometry> {
    let live = if window.is_minimized().unwrap_or(false) {
        None
    } else {
        Some(read_window_geometry(window).ok()?)
    };
    frame_to_remember(live, last_normal_frame(), last_frame())
}

/// Picks the last usable frame, preserving the normal size when maximised.
#[cfg(desktop)]
fn frame_to_remember(
    live: Option<WindowGeometry>,
    normal: Option<WindowGeometry>,
    last: Option<WindowGeometry>,
) -> Option<WindowGeometry> {
    let Some(live) = live else {
        return last;
    };
    if !live.maximized {
        return Some(live);
    }
    match normal {
        Some(mut normal) => {
            if live.monitor.is_some() && live.monitor != normal.monitor {
                normal.x = live.x;
                normal.y = live.y;
                normal.monitor = live.monitor;
            }
            normal.maximized = true;
            Some(normal)
        }
        // Nothing was seen before it was maximised, so this is all there is.
        None => Some(live),
    }
}

#[cfg(desktop)]
fn read_window_geometry<R: Runtime>(window: &WebviewWindow<R>) -> Result<WindowGeometry, String> {
    let mut geometry = read_window_geometry_unclamped(window)?;
    clamp_geometry(&mut geometry);
    Ok(geometry)
}

#[cfg(desktop)]
fn read_window_geometry_unclamped<R: Runtime>(window: &WebviewWindow<R>) -> Result<WindowGeometry, String> {
    let maximized = window_is_maximized(window);

    let scale = window.scale_factor().unwrap_or(1.0);
    let size = window
        .outer_size()
        .map_err(|e| e.to_string())?
        .to_logical::<u32>(scale);
    let position = window.outer_position().map_err(|e| e.to_string())?;
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .and_then(|m| m.name().map(|n| n.to_string()));

    Ok(WindowGeometry {
        width: size.width,
        height: size.height,
        x: position.x,
        y: position.y,
        monitor,
        maximized,
    })
}

#[cfg(desktop)]
fn window_is_maximized<R: Runtime>(window: &WebviewWindow<R>) -> bool {
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        return unsafe { windows::Win32::UI::WindowsAndMessaging::IsZoomed(hwnd) }.as_bool();
    }
    window.is_maximized().unwrap_or(false)
}

#[cfg(desktop)]
fn apply_geometry<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    geometry: &WindowGeometry,
    part: SnapPart,
) {
    if matches!(part, SnapPart::Frame | SnapPart::Position) && !lands_on_screen(app, window, geometry)
    {
        return;
    }

    if window_is_maximized(window) && !(part == SnapPart::Frame && geometry.maximized) {
        let _ = window.unmaximize();
    }

    if matches!(part, SnapPart::Frame | SnapPart::Size) {
        resize_to(window, geometry);
    }

    if matches!(part, SnapPart::Frame | SnapPart::Position) {
        let _ = window.set_position(tauri::PhysicalPosition::new(geometry.x, geometry.y));
    }

    if part == SnapPart::Frame && geometry.maximized {
        let _ = window.maximize();
        // It fills the screen now, so the size just applied is the one to keep.
        let mut frame = geometry.clone();
        clamp_geometry(&mut frame);
        remember_normal_frame(frame.clone());
        remember_last_frame(frame);
    } else if let Ok(frame) = read_window_geometry(window) {
        remember_normal_frame(frame.clone());
        remember_last_frame(frame);
    }
}

/// Resizes the window to the saved outer size, which is kept in logical units.
#[cfg(desktop)]
fn resize_to<R: Runtime>(window: &WebviewWindow<R>, geometry: &WindowGeometry) {
    let mut geometry = geometry.clone();
    clamp_geometry(&mut geometry);
    resize_outer(
        window,
        tauri::LogicalSize::new(f64::from(geometry.width), f64::from(geometry.height)),
    );
}

#[cfg(desktop)]
fn resize_outer<R: Runtime>(
    window: &WebviewWindow<R>,
    wanted: tauri::LogicalSize<f64>,
) -> PhysicalSize<u32> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let rect = tauri::PhysicalSize::new(
        (wanted.width * scale).round() as u32,
        (wanted.height * scale).round() as u32,
    );

    let outer = window.outer_size().ok();
    let inner = window.inner_size().ok();
    let border = match (outer, inner) {
        (Some(outer), Some(inner)) => tauri::PhysicalSize::new(
            outer.width.saturating_sub(inner.width),
            outer.height.saturating_sub(inner.height),
        ),
        _ => tauri::PhysicalSize::new(0, 0),
    };

    let client = tauri::PhysicalSize::new(
        rect.width.saturating_sub(border.width),
        rect.height.saturating_sub(border.height),
    );
    if outer != Some(rect) {
        let _ = window.set_size(client);
    }
    client
}

#[cfg(desktop)]
fn lands_on_screen<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    geometry: &WindowGeometry,
) -> bool {
    let Ok(monitors) = app.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        // Nothing to measure against, so the frame is taken at its word.
        return true;
    }

    // The size is kept in logical units, so it is scaled to match the monitors.
    let scale = window.scale_factor().unwrap_or(1.0);
    let left = geometry.x;
    let top = geometry.y;
    let right = left + (f64::from(geometry.width) * scale).round() as i32;
    let bottom = top + (f64::from(geometry.height) * scale).round() as i32;

    monitors.iter().any(|monitor| {
        let area = monitor.position();
        let size = monitor.size();
        let across = right.min(area.x + size.width as i32) - left.max(area.x);
        let down = bottom.min(area.y + size.height as i32) - top.max(area.y);
        frame_overlap_is_visible(across, down, right - left, bottom - top)
    })
}

#[cfg(desktop)]
fn frame_overlap_is_visible(across: i32, down: i32, width: i32, height: i32) -> bool {
    const VISIBLE: i32 = 120;
    across >= VISIBLE.min((width / 2).max(1)) && down >= VISIBLE.min((height / 2).max(1))
}

#[cfg(desktop)]
pub fn apply_window_settings<R: Runtime>(app: &AppHandle<R>, store: &Store, was_mini: bool) {
    apply_window_settings_with(app, store, was_mini, true);
}

#[cfg(desktop)]
fn apply_window_settings_with<R: Runtime>(app: &AppHandle<R>, store: &Store, was_mini: bool, save_frame: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let current = store.snapshot();
    let mini = current.settings.mini_player;
    let _ = window.set_always_on_top(mini || current.settings.always_on_top);

    if mini {
        if !was_mini || (save_frame && mini_return_frame().is_none()) {
            if let Some(geometry) = read_frame(&window) {
                if save_frame || mini_return_frame().is_none() {
                    remember_mini_return_frame(Some(geometry.clone()));
                }
                if save_frame && !was_mini && current.settings.remember_window {
                    store.edit(|state| state.window = Some(geometry));
                    let _ = store.save(app);
                }
            }
        }
        let monitor = window.current_monitor().ok().flatten();
        let _ = window.unmaximize();
        let size = tauri::LogicalSize::new(MINI_WIDTH, MINI_HEIGHT);
        let _ = window.set_min_size(Some(size));
        let _ = window.set_resizable(false);
        let _ = window.set_maximizable(false);
        let target = size.to_physical::<u32>(window.scale_factor().unwrap_or(1.0));
        if window.inner_size().ok() != Some(target) {
            let _ = window.set_size(size);
        }
        if let Some(monitor) = monitor {
            place_in_corner(&window, &monitor, current.settings.mini_corner);
        }
        return;
    }

    if was_mini {
        let _ = window.set_resizable(true);
        let _ = window.set_maximizable(true);
        let (width, height) = min_frame();
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(width, height)));
        if let Some(geometry) = mini_return_frame().or(current.window) {
            apply_geometry(app, &window, &geometry, SnapPart::Frame);
        } else if let Some(config) = app.config().app.windows.iter().find(|config| config.label == "main") {
            let _ = window.set_size(tauri::LogicalSize::new(config.width, config.height));
            let _ = window.center();
        }
        remember_mini_return_frame(None);
    }
}

#[cfg(desktop)]
fn place_in_corner<R: Runtime>(window: &WebviewWindow<R>, monitor: &Monitor, corner: u8) {
    let area = monitor.work_area();
    let size = window.outer_size().unwrap_or_default();

    let left = area.position.x;
    let top = area.position.y;
    let right = area.position.x + area.size.width as i32 - size.width as i32;
    let bottom = area.position.y + area.size.height as i32 - size.height as i32;

    let (x, y) = match corner {
        1 => (left, top),
        2 => (right, top),
        3 => (left, bottom),
        _ => (right, bottom),
    };

    let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
}

/// Watches the main window to remember its normal frame.
#[cfg(desktop)]
pub fn watch_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    let handle = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Resized(_) => note_window_frame(&handle),
        tauri::WindowEvent::Moved(_) => note_window_frame(&handle),
        _ => {}
    });
}

#[cfg(desktop)]
fn note_window_frame<R: Runtime>(app: &AppHandle<R>) {
    let Ok(_work) = crate::profiles::Work::try_start() else { return };
    if PROFILE_WINDOW_PENDING.lock().unwrap_or_else(|error| error.into_inner()).is_some() {
        return;
    }
    let Some(store) = app.try_state::<Store>() else {
        return;
    };
    if store.guard().settings.mini_player {
        return;
    }
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    if let Some(geometry) = read_frame(&window) {
        if !geometry.maximized {
            remember_normal_frame(geometry.clone());
        }
        remember_last_frame(geometry);
    }
}

#[cfg(desktop)]
fn remember_normal_frame(geometry: WindowGeometry) {
    let mut recorded = NORMAL_FRAME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *recorded = Some(geometry);
}

#[cfg(desktop)]
fn last_normal_frame() -> Option<WindowGeometry> {
    let recorded = NORMAL_FRAME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    recorded.clone()
}

#[cfg(desktop)]
fn remember_last_frame(geometry: WindowGeometry) {
    let mut recorded = LAST_FRAME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *recorded = Some(geometry);
}

#[cfg(desktop)]
fn last_frame() -> Option<WindowGeometry> {
    let recorded = LAST_FRAME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    recorded.clone()
}

#[cfg(desktop)]
fn remember_mini_return_frame(geometry: Option<WindowGeometry>) {
    let mut recorded = MINI_RETURN_FRAME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *recorded = geometry;
}

#[cfg(desktop)]
fn mini_return_frame() -> Option<WindowGeometry> {
    let recorded = MINI_RETURN_FRAME.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    recorded.clone()
}

/// Applies the remembered geometry to the main window, before it is shown.
#[cfg(desktop)]
pub fn restore_window_geometry<R: Runtime>(app: &AppHandle<R>, store: &Store) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // The frame the window opens at, for a maximise before the first resize.
    if let Ok(geometry) = read_window_geometry(&window) {
        remember_normal_frame(geometry.clone());
        remember_last_frame(geometry);
    }

    let state = store.snapshot();
    if !state.settings.remember_window {
        return;
    }
    let Some(geometry) = state.window else {
        return;
    };
    apply_geometry(app, &window, &geometry, SnapPart::Frame);
}

#[cfg(desktop)]
#[tauri::command]
pub fn save_window_geometry(app: AppHandle, store: State<'_, Store>) -> Result<(), String> {
    let _work = crate::profiles::Work::try_start()?;
    if PROFILE_WINDOW_PENDING.lock().unwrap_or_else(|error| error.into_inner()).is_some() {
        return Ok(());
    }
    let current = store.snapshot();
    if !current.settings.remember_window {
        return Ok(());
    }
    if current.settings.mini_player {
        return Ok(());
    }

    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };

    let Some(geometry) = read_frame(&window) else {
        return Ok(());
    };
    // Called on a timer, so a frame that has not moved is left alone.
    if current.window.as_ref() == Some(&geometry) {
        return Ok(());
    }
    store.update_saved(&app, |state| state.window = Some(geometry)).map(|_| ())
}

/// Forgets the remembered geometry, so the next launch uses the defaults.
#[cfg(desktop)]
#[tauri::command]
pub fn reset_window_geometry(app: AppHandle, store: State<'_, Store>) -> Result<(), String> {
    let _work = crate::profiles::Work::try_start()?;
    store.update_saved(&app, |state| state.window = None).map(|_| ())
}

/// Remembers the window's current frame against a `Ctrl+Shift+1..9` slot.
#[cfg(desktop)]
#[tauri::command]
pub fn save_window_slot(
    app: AppHandle,
    store: State<'_, Store>,
    slot: usize,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    if slot >= SLOT_COUNT {
        return Err(format!("slot {slot} is out of range"));
    }

    let Some(window) = app.get_webview_window("main") else {
        return Ok(store.snapshot());
    };

    let mini_player = store.snapshot().settings.mini_player;
    let geometry = if mini_player && !window.is_minimized().unwrap_or(false) {
        read_window_geometry_unclamped(&window).ok()
    } else if mini_player {
        None
    } else {
        read_frame(&window)
    };
    let Some(geometry) = geometry else {
        return Err("the window frame could not be read".to_string());
    };

    store.update_saved(&app, |state| {
        while state.window_slots.len() < SLOT_COUNT {
            state.window_slots.push(None);
        }
        state.window_slots[slot] = Some(WindowSlot { geometry, mini_player });
    })
}

/// Snaps the window back to the frame saved against a slot.
#[cfg(desktop)]
#[tauri::command]
pub fn apply_window_slot(
    app: AppHandle,
    store: State<'_, Store>,
    slot: usize,
    part: SnapPart,
) -> Result<(), String> {
    let _work = crate::profiles::Work::try_start()?;
    let state = store.snapshot();
    let Some(Some(saved)) = state.window_slots.get(slot) else {
        return Err("no window frame is saved for that slot".to_string());
    };
    if state.settings.mini_player && part != SnapPart::Position
        && !(part == SnapPart::Frame && saved.mini_player)
    {
        return Ok(());
    }
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    if state.settings.mini_player {
        if lands_on_screen(&app, &window, &saved.geometry) {
            let _ = window.set_position(tauri::PhysicalPosition::new(saved.geometry.x, saved.geometry.y));
        }
    } else {
        apply_geometry(&app, &window, &saved.geometry, part);
    }
    Ok(())
}

/// A phone's window fills the screen, so there is no frame to remember.
#[cfg(not(desktop))]
#[tauri::command]
pub fn save_window_geometry(app: AppHandle, store: State<'_, Store>) -> Result<(), String> {
    let _ = (app, store);
    Err("a phone's window fills the screen, so there is no frame to remember".to_string())
}

/// A phone's window fills the screen, so there is no frame to forget.
#[cfg(not(desktop))]
#[tauri::command]
pub fn reset_window_geometry(app: AppHandle, store: State<'_, Store>) -> Result<(), String> {
    let _ = (app, store);
    Err("a phone's window fills the screen, so there is no frame to forget".to_string())
}

/// A phone's window fills the screen, so there is no frame to save.
#[cfg(not(desktop))]
#[tauri::command]
pub fn save_window_slot(
    app: AppHandle,
    store: State<'_, Store>,
    slot: usize,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    let _ = (app, slot);
    Ok(store.snapshot())
}

/// A phone's window fills the screen, so there is no frame to snap to.
#[cfg(not(desktop))]
#[tauri::command]
pub fn apply_window_slot(
    app: AppHandle,
    store: State<'_, Store>,
    slot: usize,
    part: SnapPart,
) -> Result<(), String> {
    let _ = (app, store, slot, part);
    Err("a phone's window fills the screen, so there is no frame to snap to".to_string())
}

#[tauri::command(async)]
pub fn set_session(
    app: AppHandle,
    store: State<'_, Store>,
    session: Session,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    #[cfg(target_os = "linux")]
    if let Some(player) = app.try_state::<crate::linux_playback::NativePlayback>() {
        return player.save_frontend_session(&app, session);
    }
    store.update_saved(&app, |state| state.session = session)
}

#[tauri::command(async)]
pub fn toggle_like(
    app: AppHandle,
    store: State<'_, Store>,
    track_id: String,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    store.update_saved(&app, |state| {
        if let Some(index) = state.likes.iter().position(|t| *t == track_id) {
            state.likes.remove(index);
        } else {
            state.likes.push(track_id);
        }
    })
}

/// Likes or unlikes several songs at once, for a selection.
#[tauri::command(async)]
pub fn set_likes(
    app: AppHandle,
    store: State<'_, Store>,
    track_ids: Vec<String>,
    liked: bool,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    store.update_saved(&app, |state| {
        let mut held: HashSet<String> = state.likes.iter().cloned().collect();
        if liked {
            for track_id in track_ids {
                if held.insert(track_id.clone()) {
                    state.likes.push(track_id);
                }
            }
        } else {
            for track_id in track_ids {
                held.remove(&track_id);
            }
            state.likes.retain(|id| held.contains(id));
        }
    })
}

#[tauri::command(async)]
pub fn save_bookmark(
    app: AppHandle,
    store: State<'_, Store>,
    track_id: String,
    bookmark: Bookmark,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    store.update_saved(&app, |state| {
        let bookmarks = state.bookmarks.entry(track_id).or_default();
        if let Some(existing) = bookmarks.iter_mut().find(|entry| entry.id == bookmark.id) {
            *existing = bookmark;
        } else {
            bookmarks.push(bookmark);
        }
    })
}

#[tauri::command(async)]
pub fn delete_bookmark(
    app: AppHandle,
    store: State<'_, Store>,
    track_id: String,
    bookmark_id: String,
) -> Result<PersistedState, String> {
    let _work = crate::profiles::Work::try_start()?;
    store.update_saved(&app, |state| {
        if let Some(bookmarks) = state.bookmarks.get_mut(&track_id) {
            bookmarks.retain(|entry| entry.id != bookmark_id);
            if bookmarks.is_empty() {
                state.bookmarks.remove(&track_id);
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wave-state-{}", identity::new_id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn test_store(state: PersistedState) -> Store {
        Store { inner: Mutex::new(state), settings_operation: Mutex::new(()) }
    }

    fn patch(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn replacing_profile_state_does_not_change_the_previous_save() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first.json");
        let second = dir.path().join("second.json");
        let store = test_store(PersistedState::default());
        store.update_at_path(&first, |state| state.likes.push("first".into())).unwrap();
        let next = test_store(PersistedState::default());
        next.update_at_path(&second, |state| state.likes.push("second".into())).unwrap();
        store.replace(next);
        store.update_at_path(&second, |state| state.likes.push("new".into())).unwrap();
        assert_eq!(read_state_at_path(&first).unwrap().likes, ["first"]);
        assert_eq!(read_state_at_path(&second).unwrap().likes, ["second", "new"]);
        store.replace(Store::load_at_path(&first, false).unwrap());
        assert_eq!(store.snapshot().likes, ["first"]);
    }

    #[test]
    fn shuffle_mode_defaults_persists_and_rejects_unknown_values() {
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(old.shuffle_mode, "no-repeats");
        for mode in ["no-repeats", "true-random", "true-random-all", "artist-mix", "album-order", "genre-order", "artist-order"] {
            let settings = merge_settings(&old, patch(serde_json::json!({ "shuffleMode": mode }))).unwrap();
            let saved = serde_json::to_string(&settings).unwrap();
            let restored: Settings = serde_json::from_str(&saved).unwrap();
            assert_eq!(restored.shuffle_mode, mode);
        }
        let unknown = merge_settings(&old, patch(serde_json::json!({ "shuffleMode": "unknown" }))).unwrap();
        assert_eq!(unknown.shuffle_mode, "no-repeats");
    }

    #[test]
    fn automix_fade_modes_default_migrate_and_round_trip() {
        let defaults: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(defaults.automix.fade_mode, "default");
        assert!(!defaults.automix.enabled);

        for (enabled, expected) in [(true, "advanced"), (false, "default")] {
            let mut legacy: Settings = serde_json::from_value(serde_json::json!({
                "automix": { "enabled": enabled }
            })).unwrap();
            assert_eq!(legacy.automix.fade_mode, "legacy");
            sanitise_settings(&mut legacy);
            assert_eq!(legacy.automix.fade_mode, expected);
            assert_eq!(legacy.automix.enabled, enabled);
        }

        for (mode, enabled) in [("none", false), ("default", false), ("advanced", true)] {
            let changed = merge_settings(&defaults, patch(serde_json::json!({
                "automix": { "fadeMode": mode }
            }))).unwrap();
            assert_eq!(changed.automix.fade_mode, mode);
            assert_eq!(changed.automix.enabled, enabled);
            let restored: Settings = serde_json::from_value(serde_json::to_value(changed).unwrap()).unwrap();
            assert_eq!(restored.automix.fade_mode, mode);
            assert_eq!(restored.automix.enabled, enabled);
        }
    }

    #[test]
    fn bookmarks_default_and_survive_state_round_trips() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = test_store(serde_json::from_str("{}").unwrap());
        assert!(store.snapshot().bookmarks.is_empty());
        let bookmark = Bookmark { id: "one".into(), name: "A place".into(), position_ms: 42_000 };
        store.update_at_path(&path, |state| {
            state.bookmarks.insert("book".into(), vec![bookmark.clone()]);
        }).unwrap();
        let restored = Store::load_at_path(&path, false).unwrap().snapshot();
        assert_eq!(restored.bookmarks["book"], vec![bookmark]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn corrupt_state_recovers_the_previous_save_and_preserves_the_damage() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let backup = state_backup_path(&path);
        let mut state = PersistedState::default();
        state.likes.push("kept".into());
        write_state(&path, &state).unwrap();
        assert_eq!(read_state_file(&backup).unwrap().unwrap().likes, ["kept"]);

        state.likes.push("newer".into());
        write_state(&path, &state).unwrap();
        assert_eq!(read_state_at_path(&path).unwrap().likes, ["kept", "newer"]);
        let backup_bytes = fs::read(&backup).unwrap();
        let damaged = vec![0; 128];
        fs::write(&path, &damaged).unwrap();

        let store = Store::load_at_path(&path, false).unwrap();
        assert_eq!(store.snapshot().likes, ["kept"]);
        assert_eq!(fs::read(&path).unwrap(), damaged);
        assert_eq!(fs::read(&backup).unwrap(), backup_bytes);

        store.save_at_path(&path).unwrap();
        assert_eq!(read_state_at_path(&path).unwrap().likes, ["kept"]);
        assert_eq!(fs::read(&backup).unwrap(), backup_bytes);
        let saved = fs::read_dir(&dir).unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.file_name().unwrap().to_string_lossy().starts_with("state.json.corrupt-"))
            .unwrap();
        assert_eq!(fs::read(saved).unwrap(), damaged);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_or_damaged_state_never_discards_an_unreadable_recovery_copy() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let backup = state_backup_path(&path);
        let state = PersistedState {
            likes: vec!["saved".into()],
            ..PersistedState::default()
        };
        write_state(&path, &state).unwrap();
        fs::remove_file(&path).unwrap();
        assert_eq!(read_state_at_path(&path).unwrap().likes, ["saved"]);

        fs::write(&backup, b"bad backup").unwrap();
        assert!(read_state_at_path(&path).is_err());
        assert!(write_state(&path, &state).is_err());
        assert!(!path.exists());
        assert_eq!(fs::read(&backup).unwrap(), b"bad backup");

        fs::write(&path, b"bad state").unwrap();
        assert!(read_state_at_path(&path).is_err());
        assert!(write_state(&path, &state).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"bad state");
        assert_eq!(fs::read(&backup).unwrap(), b"bad backup");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn startup_backup_copies_valid_state_without_replacing_damaged_state() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let backup = state_backup_path(&path);
        let raw = br#"{"settings":{"volume":42}}"#;
        fs::write(&path, raw).unwrap();
        seed_state_backup(&path).unwrap();
        assert_eq!(fs::read(&backup).unwrap(), raw);

        fs::write(&path, b"bad state").unwrap();
        seed_state_backup(&path).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"bad state");
        assert_eq!(fs::read(&backup).unwrap(), raw);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn spotify_account_is_saved_and_old_state_remains_readable() {
        let dir = scratch();
        let path = dir.join("state.json");
        let store = test_store(serde_json::from_str("{}").unwrap());
        assert!(store.snapshot().spotify_account.is_none());
        let old: crate::spotify::SpotifyAccount = serde_json::from_value(serde_json::json!({
            "id": "old", "name": "Old", "playlists": [
                {"id": "one", "name": "One", "owner": "Old", "tracks": 1}
            ]
        })).unwrap();
        assert!(old.avatar_url.is_none());
        assert!(old.liked_songs.is_none());
        assert!(old.playlists[0].duration_ms.is_none());
        store.update_at_path(&path, |state| {
            state.spotify_account = Some(crate::spotify::SpotifyAccount {
                id: "listener".into(),
                name: "Listener".into(),
                avatar_url: Some("https://i.scdn.co/image/avatar".into()),
                liked_songs: Some(crate::spotify::SpotifyPlaylistSummary {
                    tracks: Some(3), duration_ms: Some(180_000),
                }),
                playlists: vec![crate::spotify::SpotifyPlaylist {
                    id: "playlist".into(), name: "Saved".into(), owner: "Listener".into(), tracks: Some(2),
                    duration_ms: Some(123_000),
                }],
            });
        }).unwrap();
        let saved = Store::load_at_path(&path, false).unwrap().snapshot().spotify_account.unwrap();
        assert_eq!(saved.id, "listener");
        assert_eq!(saved.avatar_url.as_deref(), Some("https://i.scdn.co/image/avatar"));
        let liked_songs = saved.liked_songs.unwrap();
        assert_eq!((liked_songs.tracks, liked_songs.duration_ms), (Some(3), Some(180_000)));
        assert_eq!(saved.playlists[0].name, "Saved");
        assert_eq!(saved.playlists[0].duration_ms, Some(123_000));
        store.update_at_path(&path, |state| state.spotify_account = None).unwrap();
        assert!(Store::load_at_path(&path, false).unwrap().snapshot().spotify_account.is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn installed_state_is_loaded_fresh_and_dev_changes_stay_separate() {
        let dir = scratch();
        let installed_path = dir.join("installed.json");
        let dev_path = dir.join("dev.json");
        let installed = PersistedState {
            settings: Settings { volume: 42, theme: "installed".into(), ..Settings::default() },
            likes: vec!["first".into()],
            session: Session {
                playback: Playback { order: vec!["first".into()], position_ms: 1234, ..Playback::default() },
                queue_open: true,
                ..Session::default()
            },
            window: Some(WindowGeometry { width: 900, height: 655, x: 12, y: 34, ..WindowGeometry::default() }),
            ..PersistedState::default()
        };
        write_state(&installed_path, &installed).unwrap();
        let original = fs::read(&installed_path).unwrap();

        let dev = Store::load_at_path(&installed_path, false).unwrap();
        let loaded = dev.snapshot();
        assert_eq!(loaded.settings.volume, 42);
        assert_eq!(loaded.settings.theme, "installed");
        assert_eq!(loaded.likes, vec!["first"]);
        assert_eq!(loaded.session.playback.order, vec!["first"]);
        assert_eq!(loaded.session.playback.position_ms, 1234);
        assert!(loaded.session.queue_open);
        assert_eq!(loaded.window, installed.window);

        dev.update_at_path(&dev_path, |state| {
            state.likes.push("dev-only".into());
            state.settings.volume = 10;
        }).unwrap();
        assert_eq!(fs::read(&installed_path).unwrap(), original);
        assert_eq!(Store::load_at_path(&dev_path, false).unwrap().snapshot().likes, vec!["first", "dev-only"]);

        let mut updated = installed;
        updated.likes.push("installed-later".into());
        updated.session.playback.position_ms = 4321;
        write_state(&installed_path, &updated).unwrap();
        let restarted = Store::load_at_path(&installed_path, false).unwrap().snapshot();
        assert_eq!(restarted.likes, vec!["first", "installed-later"]);
        assert_eq!(restarted.settings.volume, 42);
        assert_eq!(restarted.session.playback.position_ms, 4321);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn legacy_equaliser_output_settings_do_not_affect_restored_curves() {
        let value = serde_json::json!({
            "eqDeviceRules": { "device": "preset" },
            "eqOutputId": "device",
            "eqActivePresetId": "preset",
            "eqBands": [{ "id": "band", "gain": 4.0 }]
        });
        let settings: Settings = serde_json::from_value(value).unwrap();
        assert_eq!(settings.eq_active_preset_id.as_deref(), Some("preset"));
        assert_eq!(settings.eq_bands[0].gain, 4.0);
        let saved = serde_json::to_value(settings).unwrap();
        assert!(saved.get("eqDeviceRules").is_none());
        assert!(saved.get("eqOutputId").is_none());
    }

    #[test]
    fn window_slots_keep_mini_player_state_and_load_older_frames() {
        let raw = r#"{
            "windowSlots": [
                {"width": 900, "height": 655, "x": 40, "y": 60},
                {"width": 340, "height": 92, "x": 800, "y": 500, "miniPlayer": true}
            ]
        }"#;
        let mut state: PersistedState = serde_json::from_str(raw).unwrap();
        sanitise_geometries(&mut state);
        let old = state.window_slots[0].as_ref().unwrap();
        assert!(!old.mini_player);
        assert_eq!((old.geometry.width, old.geometry.height), (900, 655));
        let mini = state.window_slots[1].as_ref().unwrap();
        assert!(mini.mini_player);
        assert_eq!((mini.geometry.width, mini.geometry.height), (340, 92));
        assert_eq!((mini.geometry.x, mini.geometry.y), (800, 500));

        let restored: PersistedState = serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();
        assert_eq!(restored.window_slots, state.window_slots);
    }

    #[test]
    fn session_timestamps_default_for_old_state_and_round_trip() {
        let old: Session = serde_json::from_str(r#"{"playback":{"positionMs":42000}}"#).unwrap();
        assert_eq!(old.saved_at, 0);
        assert_eq!(old.playback.position_ms, 42_000);

        let current = Session {
            saved_at: 123_456,
            ..old
        };
        let json = serde_json::to_string(&current).unwrap();
        assert!(json.contains(r#""savedAt":123456"#));
        let restored: Session = serde_json::from_str(&json).unwrap();
        assert_eq!(restored.saved_at, 123_456);
        assert_eq!(restored.playback.position_ms, 42_000);
    }

    #[test]
    fn collection_playback_defaults_and_round_trips() {
        let legacy: PersistedState = serde_json::from_str("{}").unwrap();
        assert!(legacy.settings.resume_collections);
        assert!(legacy.session.collection_playback.is_empty());

        let mut session = legacy.session;
        session.collection_playback.insert("playlist".into(), Playback {
            source_id: Some("playlist".into()),
            source_order: vec!["a".into(), "b".into()],
            order: vec!["b".into(), "a".into()],
            cursor: 1,
            position_ms: 42_000,
            shuffle: true,
            ..Playback::default()
        });
        let json = serde_json::to_string(&session).unwrap();
        let restored: Session = serde_json::from_str(&json).unwrap();
        let playback = &restored.collection_playback["playlist"];
        assert_eq!(playback.order, ["b", "a"]);
        assert_eq!(playback.cursor, 1);
        assert_eq!(playback.position_ms, 42_000);
        assert!(playback.shuffle);

        let disabled = merge_settings(&legacy.settings, patch(serde_json::json!({
            "resumeCollections": false
        }))).unwrap();
        assert!(!disabled.resume_collections);
    }

    #[test]
    fn background_playback_defaults_on_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert!(old.background_playback);
        assert!(!old.stop_playback_on_close);
        let disabled = merge_settings(&old, patch(serde_json::json!({
            "backgroundPlayback": false,
            "stopPlaybackOnClose": true
        }))).unwrap();
        let json = serde_json::to_string(&disabled).unwrap();
        let restored: Settings = serde_json::from_str(&json).unwrap();
        assert!(!restored.background_playback);
        assert!(restored.stop_playback_on_close);
        assert_eq!(restored.volume, 42);
    }

    #[test]
    fn audiobooks_in_automatic_collections_default_off_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert!(!old.audiobooks_in_automatic_collections);
        let enabled = merge_settings(&old, patch(serde_json::json!({
            "audiobooksInAutomaticCollections": true
        }))).unwrap();
        let restored: Settings = serde_json::from_value(serde_json::to_value(enabled).unwrap()).unwrap();
        assert!(restored.audiobooks_in_automatic_collections);
        assert_eq!(restored.volume, 42);
    }

    #[test]
    fn android_close_playback_migration_runs_once() {
        let mut state: PersistedState = serde_json::from_str(
            r#"{"settings":{"backgroundPlayback":true,"stopPlaybackOnClose":true,"volume":42}}"#
        ).unwrap();
        migrate_android_playback_close(&mut state);
        assert!(!state.settings.stop_playback_on_close);
        assert_eq!(state.settings.volume, 42);

        state.settings.stop_playback_on_close = true;
        let mut restored: PersistedState = serde_json::from_str(&serde_json::to_string(&state).unwrap()).unwrap();
        migrate_android_playback_close(&mut restored);
        assert!(restored.settings.stop_playback_on_close);
    }

    #[test]
    fn mini_player_preferences_default_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert!(!old.mini_show_shuffle_repeat);
        assert!(old.mini_cover_background);
        let changed = merge_settings(&old, patch(serde_json::json!({
            "miniShowShuffleRepeat": true,
            "miniCoverBackground": false
        }))).unwrap();
        let restored: Settings = serde_json::from_value(serde_json::to_value(changed).unwrap()).unwrap();
        assert!(restored.mini_show_shuffle_repeat);
        assert!(!restored.mini_cover_background);
        assert_eq!(restored.volume, 42);
    }

    #[test]
    fn font_defaults_to_alte_haas_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert_eq!(old.font, "alte-haas");
        let changed = merge_settings(&old, patch(serde_json::json!({ "font": "inter" }))).unwrap();
        let restored: Settings = serde_json::from_value(serde_json::to_value(changed).unwrap()).unwrap();
        assert_eq!(restored.font, "inter");
        assert_eq!(restored.volume, 42);
    }

    #[test]
    fn automatic_collections_default_on_and_round_trip() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert!(old.show_automatic_collections);
        let disabled = merge_settings(&old, patch(serde_json::json!({
            "showAutomaticCollections": false
        }))).unwrap();
        let saved = serde_json::to_string(&disabled).unwrap();
        let restored: Settings = serde_json::from_str(&saved).unwrap();
        assert!(!restored.show_automatic_collections);
        assert_eq!(restored.volume, 42);
    }

    #[test]
    fn generated_playlist_length_defaults_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert_eq!(old.generated_playlist_songs, 50);
        assert!(old.generated_playlist_require_youtube_match);
        let changed = merge_settings(&old, patch(serde_json::json!({
            "generatedPlaylistSongs": 75,
            "generatedPlaylistRequireYoutubeMatch": false
        }))).unwrap();
        let restored: Settings = serde_json::from_value(serde_json::to_value(changed).unwrap()).unwrap();
        assert_eq!(restored.generated_playlist_songs, 75);
        assert!(!restored.generated_playlist_require_youtube_match);
        assert_eq!(restored.volume, 42);
        assert_eq!(merge_settings(&old, patch(serde_json::json!({ "generatedPlaylistSongs": 0 }))).unwrap().generated_playlist_songs, 1);
        assert_eq!(merge_settings(&old, patch(serde_json::json!({ "generatedPlaylistSongs": 101 }))).unwrap().generated_playlist_songs, 100);
    }

    #[test]
    fn audiobook_media_buttons_seek_defaults_on_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        assert!(old.audiobook_media_buttons_seek);
        let disabled = merge_settings(&old, patch(serde_json::json!({
            "audiobookMediaButtonsSeek": false
        }))).unwrap();
        let restored: Settings = serde_json::from_value(serde_json::to_value(disabled).unwrap()).unwrap();
        assert!(!restored.audiobook_media_buttons_seek);
        assert_eq!(restored.volume, 42);
    }

    #[test]
    fn audiobook_percentage_progress_defaults_off_and_round_trips() {
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert!(!old.audiobook_progress_percentage);
        assert!(!old.audiobook_percentage_on_elapsed);
        let existing: Settings = serde_json::from_str(r#"{"audiobookProgressPercentage":true}"#).unwrap();
        assert!(existing.audiobook_progress_percentage);
        assert!(!existing.audiobook_percentage_on_elapsed);
        let enabled = merge_settings(&old, patch(serde_json::json!({
            "audiobookProgressPercentage": true,
            "audiobookPercentageOnElapsed": true
        }))).unwrap();
        let saved = serde_json::to_string(&enabled).unwrap();
        let restored: Settings = serde_json::from_str(&saved).unwrap();
        assert!(restored.audiobook_progress_percentage);
        assert!(restored.audiobook_percentage_on_elapsed);
    }

    #[test]
    fn audiobook_identification_and_rewind_settings_round_trip() {
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert!(!old.audiobook_rewind_enabled);
        assert!(!old.audiobook_ignore_eq);
        assert!(!old.audiobook_ignore_normalisation);
        assert_eq!(old.audiobook_rewind_seconds, 30);
        assert_eq!(old.audiobook_min_minutes, 120);
        assert_eq!(old.audiobook_match_mode, "all");
        assert!(!old.audiobook_identify_by_genre);
        assert!(!old.audiobook_identify_by_length);
        assert_eq!(old.audiobook_extensions, ["m4b"]);
        let legacy: Settings = serde_json::from_str(r#"{"audiobookRewindMinMinutes":75,"audiobookRewindLongOnly":true}"#).unwrap();
        assert_eq!(legacy.audiobook_min_minutes, 75);
        let enabled = merge_settings(&old, patch(serde_json::json!({
            "audiobookRewindEnabled": true,
            "audiobookRewindSeconds": 999,
            "audiobookMinMinutes": 0,
            "audiobookIdentifyByGenre": true,
            "audiobookIdentifyByLength": true,
            "audiobookMatchMode": "one",
            "audiobookIgnoreEq": true,
            "audiobookIgnoreNormalisation": true,
            "audiobookExtensions": [".M4B", "mp3", "MP3", "CUSTOM~AUDIO", "bad/path"]
        }))).unwrap();
        assert_eq!(enabled.audiobook_rewind_seconds, 300);
        assert_eq!(enabled.audiobook_min_minutes, 1);
        assert_eq!(enabled.audiobook_extensions, ["m4b", "mp3", "custom~audio"]);
        let restored: Settings = serde_json::from_value(serde_json::to_value(&enabled).unwrap()).unwrap();
        assert!(restored.audiobook_identify_by_genre);
        assert!(restored.audiobook_identify_by_length);
        assert_eq!(restored.audiobook_match_mode, "one");
        assert!(restored.audiobook_ignore_eq);
        assert!(restored.audiobook_ignore_normalisation);
        assert_eq!(restored.audiobook_extensions, ["m4b", "mp3", "custom~audio"]);
        let off = merge_settings(&restored, patch(serde_json::json!({ "audiobookMatchMode": "off" }))).unwrap();
        let saved: Settings = serde_json::from_value(serde_json::to_value(&off).unwrap()).unwrap();
        assert_eq!(saved.audiobook_match_mode, "off");
        assert_eq!(saved.audiobook_extensions, restored.audiobook_extensions);
        let invalid = merge_settings(&restored, patch(serde_json::json!({ "audiobookMatchMode": "invalid" }))).unwrap();
        assert_eq!(invalid.audiobook_match_mode, "all");
    }

    #[test]
    fn headphone_boost_defaults_on_for_android_only() {
        let old: Settings = serde_json::from_str(r#"{"volume":42}"#).unwrap();
        let json = serde_json::to_value(&old).unwrap();
        assert_eq!(json.get("headphoneBoost").is_some(), cfg!(target_os = "android"));
        let result = merge_settings(&old, patch(serde_json::json!({ "headphoneBoost": false })));
        #[cfg(target_os = "android")]
        {
            assert!(old.headphone_boost);
            let disabled = result.unwrap();
            let restored: Settings = serde_json::from_value(serde_json::to_value(disabled).unwrap()).unwrap();
            assert!(!restored.headphone_boost);
        }
        #[cfg(not(target_os = "android"))]
        assert!(result.is_err());
    }

    #[test]
    fn collection_playback_ids_are_remapped_with_the_session() {
        let playback = Playback {
            source_id: Some("old-playlist".into()),
            source_order: vec!["old-track".into()],
            order: vec!["old-track".into()],
            position_ms: 42_000,
            ..Playback::default()
        };
        let mut session = Session {
            playback: playback.clone(),
            collection_playback: HashMap::from([("old-playlist".into(), playback)]),
            ..Session::default()
        };
        remap_session_playback(
            &mut session,
            &HashMap::from([("old-track".into(), "new-track".into())]),
            &HashMap::from([("old-playlist".into(), "new-playlist".into())]),
        );
        for playback in [&session.playback, &session.collection_playback["new-playlist"]] {
            assert_eq!(playback.source_id.as_deref(), Some("new-playlist"));
            assert_eq!(playback.order, ["new-track"]);
            assert_eq!(playback.source_order, ["new-track"]);
            assert_eq!(playback.position_ms, 42_000);
        }
    }

    #[test]
    fn local_api_setting_is_opt_in_and_round_trips() {
        let legacy: PersistedState = serde_json::from_value(serde_json::json!({
            "settings": { "volume": 42 }
        })).unwrap();
        assert!(!legacy.settings.local_api_enabled);
        let enabled = merge_settings(&legacy.settings, patch(serde_json::json!({
            "localApiEnabled": true
        }))).unwrap();
        let saved = serde_json::to_string(&enabled).unwrap();
        let restored: Settings = serde_json::from_str(&saved).unwrap();
        assert!(restored.local_api_enabled);
    }

    #[test]
    fn discord_setting_is_desktop_only_and_legacy_state_still_loads() {
        let legacy = serde_json::json!({ "settings": { "discordPresence": true, "discordShareCovers": true, "volume": 42 } });
        let state: PersistedState = serde_json::from_value(legacy).unwrap();
        assert_eq!(state.settings.volume, 42);
        let settings = serde_json::to_value(&state.settings).unwrap();
        assert_eq!(settings.get("discordPresence").is_some(), cfg!(desktop));
        assert!(settings.get("discordShareCovers").is_none());
        let result = merge_settings(&state.settings, patch(serde_json::json!({ "discordPresence": false })));
        assert_eq!(result.is_ok(), cfg!(desktop));
    }

    #[test]
    fn concurrent_settings_patches_merge_against_the_committed_state() {
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = Arc::new(test_store(PersistedState::default()));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (started_tx, started_rx) = mpsc::channel();
        let (finished_tx, finished_rx) = mpsc::channel();

        let first_store = Arc::clone(&store);
        let first_path = path.clone();
        let first = std::thread::spawn(move || {
            first_store.try_update_at_path(&first_path, |state| {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                state.settings = merge_settings(&state.settings, patch(serde_json::json!({
                    "theme": "first"
                })))?;
                Ok::<_, SettingsPatchError>(())
            }).unwrap();
        });
        entered_rx.recv().unwrap();

        let second_store = Arc::clone(&store);
        let second_path = path.clone();
        let second = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            patch_settings_at_path(&second_store, &second_path, patch(serde_json::json!({
                "volume": 42
            }))).unwrap();
            finished_tx.send(()).unwrap();
        });
        started_rx.recv().unwrap();
        assert!(finished_rx.recv_timeout(Duration::from_millis(100)).is_err());
        release_tx.send(()).unwrap();
        first.join().unwrap();
        second.join().unwrap();
        finished_rx.recv().unwrap();

        for settings in [store.snapshot().settings, read_state_at_path(&path).unwrap().settings] {
            assert_eq!(settings.theme, "first");
            assert_eq!(settings.volume, 42);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_settings_patches_do_not_change_memory_or_disk() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = test_store(PersistedState::default());
        store.save_at_path(&path).unwrap();
        let original = fs::read(&path).unwrap();

        for value in [
            serde_json::json!({ "theme": "first", "unknownSetting": true }),
            serde_json::json!({ "theme": "first", "volume": "bad" }),
        ] {
            let error = patch_settings_at_path(&store, &path, patch(value)).unwrap_err();
            assert!(matches!(error, SettingsPatchError::Invalid(_)));
            assert_eq!(store.snapshot().settings.theme, "adaptive");
            assert_eq!(store.snapshot().settings.volume, 70);
            assert_eq!(fs::read(&path).unwrap(), original);
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn settings_patch_supports_nullable_and_nested_fields() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let mut initial = PersistedState::default();
        initial.settings.show_titlebar = Some(true);
        let store = test_store(initial);
        let (_, result) = patch_settings_at_path(&store, &path, patch(serde_json::json!({
            "showTitlebar": null,
            "eqContextRules": [{ "kind": "album", "value": "album", "presetId": "preset" }]
        }))).unwrap();
        assert_eq!(result.settings.show_titlebar, None);
        assert_eq!(result.settings.eq_context_rules[0].preset_id, "preset");
        assert_eq!(result.settings.volume, 70);
        let saved = read_state_at_path(&path).unwrap();
        assert_eq!(saved.settings.show_titlebar, None);
        assert_eq!(saved.settings.eq_context_rules[0].preset_id, "preset");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn locked_settings_file_preserves_memory_and_disk_on_patch_failure() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = test_store(PersistedState::default());
        store.save_at_path(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let locked = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        assert!(read_state_at_path(&path).is_err());
        let error = patch_settings_at_path(&store, &path, patch(serde_json::json!({
            "volume": 42
        }))).unwrap_err();
        assert!(matches!(error, SettingsPatchError::Failed(_)));
        assert_eq!(store.snapshot().settings.volume, 70);
        drop(locked);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_settings_patch_restores_memory_and_preserves_disk() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = test_store(PersistedState::default());
        store.save_at_path(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let missing = dir.join("missing").join(STATE_FILE);

        let error = patch_settings_at_path(&store, &missing, patch(serde_json::json!({
            "volume": 42, "theme": "changed"
        }))).unwrap_err();
        assert!(matches!(error, SettingsPatchError::Failed(_)));
        assert_eq!(store.snapshot().settings.volume, 70);
        assert_eq!(store.snapshot().settings.theme, "adaptive");
        assert_eq!(fs::read(&path).unwrap(), original);

        let error = store.try_update_at_path(&path, |state| {
            state.settings.volume = 42;
            Err::<(), _>(SettingsPatchError::Invalid("bad patch".into()))
        }).unwrap_err();
        assert!(matches!(error, SettingsPatchError::Invalid(_)));
        assert_eq!(store.snapshot().settings.volume, 70);
        assert_eq!(fs::read(&path).unwrap(), original);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_edits_and_delayed_saves_preserve_the_latest_state() {
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = Arc::new(test_store(PersistedState::default()));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (second_tx, second_rx) = mpsc::channel();
        let first_store = Arc::clone(&store);
        let first_path = path.clone();
        let first = std::thread::spawn(move || {
            first_store.update_at_path(&first_path, |state| {
                state.likes.push("first".into());
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            }).unwrap();
        });
        entered_rx.recv().unwrap();
        let second_store = Arc::clone(&store);
        let second_path = path.clone();
        let second = std::thread::spawn(move || {
            second_store.update_at_path(&second_path, |state| {
                second_tx.send(()).unwrap();
                state.likes.push("second".into());
            }).unwrap();
        });
        assert!(second_rx.recv_timeout(Duration::from_millis(100)).is_err());
        release_tx.send(()).unwrap();
        first.join().unwrap();
        second.join().unwrap();
        second_rx.recv().unwrap();

        store.edit(|state| state.settings.volume = 42);
        store.save_at_path(&path).unwrap();
        let saved = read_state_at_path(&path).unwrap();
        assert_eq!(saved.likes, vec!["first", "second"]);
        assert_eq!(saved.settings.volume, 42);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn playlist_refresh_reads_and_publishes_in_the_same_order() {
        use std::sync::{mpsc, Arc};
        use std::time::Duration;

        let store = Arc::new(test_store(PersistedState::default()));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (second_tx, second_rx) = mpsc::channel();
        let first_store = Arc::clone(&store);
        let first = std::thread::spawn(move || {
            crate::playlists::refresh_with(&first_store, || {
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                Ok(vec![Playlist { id: "old".into(), ..Playlist::default() }])
            }).unwrap();
        });
        entered_rx.recv().unwrap();
        let second_store = Arc::clone(&store);
        let second = std::thread::spawn(move || {
            crate::playlists::refresh_with(&second_store, || {
                second_tx.send(()).unwrap();
                Ok(vec![Playlist { id: "new".into(), ..Playlist::default() }])
            }).unwrap();
        });
        assert!(second_rx.recv_timeout(Duration::from_millis(100)).is_err());
        release_tx.send(()).unwrap();
        first.join().unwrap();
        second.join().unwrap();
        second_rx.recv().unwrap();
        assert_eq!(store.snapshot().playlists[0].id, "new");
    }

    #[cfg(windows)]
    #[test]
    fn windows_locked_state_is_never_deleted_when_replacement_fails() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let original = b"{\"settings\":{\"volume\":12}}";
        fs::write(&path, original).unwrap();
        let locked = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        assert!(write_state(&path, &PersistedState::default()).is_err());
        drop(locked);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_locked_recovery_copy_prevents_state_changes() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = test_store(PersistedState::default());
        store.save_at_path(&path).unwrap();
        let original = fs::read(&path).unwrap();
        let backup = state_backup_path(&path);
        let locked = fs::OpenOptions::new().read(true).share_mode(0).open(&backup).unwrap();
        assert!(store.update_at_path(&path, |state| state.settings.volume = 42).is_err());
        assert_eq!(store.snapshot().settings.volume, 70);
        drop(locked);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read(&backup).unwrap(), original);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_replacement_keeps_the_existing_file_and_cleans_the_temp() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let original = b"{\"settings\":{\"volume\":12}}";
        fs::write(&path, original).unwrap();

        let error = write_state_with(&path, &PersistedState::default(), |temp, target| {
            assert!(temp.is_file());
            assert_eq!(target, path);
            Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "locked"))
        }).unwrap_err();
        assert!(error.contains("could not replace"));
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read(state_backup_path(&path)).unwrap(), original);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_save_rolls_back_the_in_memory_edit() {
        let dir = scratch();
        let path = dir.join("missing").join(STATE_FILE);
        let store = test_store(PersistedState::default());
        assert!(store.update_at_path(&path, |state| state.likes.push("unsaved".into())).is_err());
        assert!(store.snapshot().likes.is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_playlist_refresh_preserves_the_cached_playlists() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let store = test_store(PersistedState {
            playlists: vec![Playlist { id: "kept".into(), name: "Kept".into(), ..Playlist::default() }],
            ..PersistedState::default()
        });
        let error = crate::playlists::refresh_with(&store, || Err("catalog unavailable".into())).unwrap_err();
        assert_eq!(error, "catalog unavailable");
        assert_eq!(store.snapshot().playlists[0].id, "kept");
        store.save_at_path(&path).unwrap();
        assert_eq!(read_state_at_path(&path).unwrap().playlists[0].id, "kept");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_state_defaults_but_invalid_existing_state_is_preserved() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        assert_eq!(read_state_at_path(&path).unwrap().settings.volume, 70);
        for raw in ["", "not json", "{"] {
            fs::write(&path, raw).unwrap();
            assert!(read_state_at_path(&path).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        }
        assert!(read_state_at_path(&dir).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn titlebar_setting_defaults_to_automatic_and_round_trips() {
        let old: Settings = serde_json::from_str(r#"{ "volume": 42 }"#).unwrap();
        assert_eq!(old.show_titlebar, None);
        assert_eq!(old.volume, 42);

        for preference in [None, Some(true), Some(false)] {
            let settings = Settings {
                show_titlebar: preference,
                volume: 42,
                ..Settings::default()
            };
            let json = serde_json::to_string(&settings).unwrap();
            let restored: Settings = serde_json::from_str(&json).unwrap();
            assert_eq!(restored.show_titlebar, preference);
            assert_eq!(restored.volume, 42);
        }
    }

    #[cfg(desktop)]
    #[test]
    fn small_frames_remain_visible_without_the_normal_window_height() {
        assert!(frame_overlap_is_visible(340, 92, 340, 92));
        assert!(frame_overlap_is_visible(340, 46, 340, 92));
        assert!(!frame_overlap_is_visible(340, 45, 340, 92));
        assert!(frame_overlap_is_visible(120, 120, 900, 655));
        assert!(!frame_overlap_is_visible(119, 120, 900, 655));
    }

    #[cfg(desktop)]
    #[test]
    fn hyprland_disables_mini_player_without_losing_the_normal_frame() {
        assert!(is_hyprland_environment(Some("instance"), None, None));
        assert!(is_hyprland_environment(None, Some("wlroots:Hyprland"), None));
        assert!(is_hyprland_environment(None, None, Some("hyprland")));
        assert!(!is_hyprland_environment(Some(""), Some("GNOME"), Some("gnome")));

        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let normal = frame(900, 655, false);
        let state = PersistedState {
            settings: Settings { mini_player: true, ..Settings::default() },
            window: Some(normal.clone()),
            ..PersistedState::default()
        };
        write_state(&path, &state).unwrap();

        let hyprland = Store::load_at_path(&path, true).unwrap().snapshot();
        assert!(!hyprland.settings.mini_player);
        assert_eq!(hyprland.window, Some(normal));
        assert!(Store::load_at_path(&path, false).unwrap().snapshot().settings.mini_player);
        assert!(validate_mini_player(&state.settings, true).unwrap_err().to_string().contains("Hyprland"));
        assert!(validate_mini_player(&state.settings, false).is_ok());
        assert!(validate_mini_player(&hyprland.settings, true).is_ok());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(desktop)]
    #[test]
    fn mini_player_setting_and_normal_frame_survive_a_restart() {
        let dir = scratch();
        let path = dir.join(STATE_FILE);
        let normal = frame(900, 655, true);
        let store = test_store(PersistedState {
            window: Some(normal.clone()),
            ..PersistedState::default()
        });

        patch_settings_at_path(&store, &path, patch(serde_json::json!({
            "miniPlayer": true, "miniCorner": 2
        }))).unwrap();
        store.update_at_path(&path, |state| state.session.saved_at = 123).unwrap();

        let restored = read_state_at_path(&path).unwrap();
        assert!(restored.settings.mini_player);
        assert_eq!(restored.settings.mini_corner, 2);
        assert_eq!(restored.window, Some(normal.clone()));
        assert_eq!(restored.session.saved_at, 123);

        let restarted = test_store(restored);
        patch_settings_at_path(&restarted, &path, patch(serde_json::json!({
            "miniPlayer": false
        }))).unwrap();
        let restored = read_state_at_path(&path).unwrap();
        assert!(!restored.settings.mini_player);
        assert_eq!(restored.window, Some(normal));
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(desktop)]
    fn frame(width: u32, height: u32, maximized: bool) -> WindowGeometry {
        WindowGeometry {
            width,
            height,
            x: 40,
            y: 60,
            monitor: None,
            maximized,
        }
    }

    #[cfg(desktop)]
    #[test]
    fn a_maximised_window_remembers_the_size_it_had_before() {
        let kept = frame_to_remember(
            Some(frame(1920, 1080, true)),
            Some(frame(900, 655, false)),
            None,
        ).unwrap();

        assert_eq!(kept.width, 900);
        assert_eq!(kept.height, 655);
        assert_eq!(kept.x, 40);
        assert!(kept.maximized);
    }

    #[cfg(desktop)]
    #[test]
    fn a_maximised_window_with_nothing_remembered_keeps_its_own_frame() {
        let live = frame(1920, 1080, true);

        assert_eq!(frame_to_remember(Some(live.clone()), None, None), Some(live));
    }

    #[cfg(desktop)]
    #[test]
    fn a_window_that_was_not_maximised_keeps_its_own_frame() {
        let live = frame(900, 655, false);

        assert_eq!(
            frame_to_remember(Some(live.clone()), Some(frame(400, 300, false)), None),
            Some(live),
        );
    }

    #[cfg(desktop)]
    #[test]
    fn a_minimised_window_keeps_its_last_frame_after_moving() {
        let old = frame(900, 655, false);
        let mut moved = old.clone();
        moved.x = 2100;
        moved.monitor = Some("second".into());
        let last = frame_to_remember(Some(moved.clone()), Some(old.clone()), None);

        assert_eq!(frame_to_remember(None, Some(old), last), Some(moved));
        assert_eq!(frame_to_remember(None, None, None), None);
    }

    #[cfg(desktop)]
    #[test]
    fn a_maximised_window_moved_to_another_monitor_keeps_that_monitor() {
        let mut normal = frame(900, 655, false);
        normal.monitor = Some("first".into());
        let mut live = frame(1920, 1080, true);
        live.x = 1920;
        live.y = 0;
        live.monitor = Some("second".into());

        let kept = frame_to_remember(Some(live), Some(normal), None).unwrap();
        assert_eq!((kept.width, kept.height), (900, 655));
        assert_eq!((kept.x, kept.y), (1920, 0));
        assert_eq!(kept.monitor.as_deref(), Some("second"));
        assert!(kept.maximized);
        assert_eq!(frame_to_remember(None, None, Some(kept.clone())), Some(kept));
    }

    #[cfg(desktop)]
    #[test]
    fn an_unknown_current_monitor_does_not_discard_the_normal_position() {
        let mut normal = frame(900, 655, false);
        normal.monitor = Some("second".into());
        normal.x = 2100;
        let live = frame(1920, 1080, true);

        let kept = frame_to_remember(Some(live), Some(normal.clone()), None).unwrap();
        assert_eq!((kept.x, kept.y), (normal.x, normal.y));
        assert_eq!(kept.monitor, normal.monitor);
    }

    #[test]
    fn a_playlist_saved_before_generated_playlists_still_loads() {
        let raw = r#"{ "id": "p", "name": "Old", "trackIds": ["one"], "createdAt": 5 }"#;
        let playlist: Playlist = serde_json::from_str(raw).unwrap();

        assert_eq!(playlist.track_ids, vec!["one"]);
        assert_eq!(playlist.kind, CUSTOM_KIND);
        assert!(playlist.entries.is_empty());
        assert!(playlist.pending.is_empty());
    }

    #[test]
    fn a_pending_song_keeps_the_shape_the_ui_reads() {
        let track = PendingTrack::from_meta(
            &TrackMeta {
                title: "Hey Jude".to_string(),
                artists: vec!["The Beatles".to_string()],
                album: "Past Masters".to_string(),
                cover_url: Some("https://cdn/cover.jpg".to_string()),
                track_number: Some(4),
                ..TrackMeta::default()
            },
            "deezer",
            "116348632",
        );

        let json = serde_json::to_string(&track).unwrap();
        assert!(json.contains("\"coverUrl\""));
        assert!(json.contains("\"trackNumber\":4"));
        // Where it came from stays in the catalog.
        assert!(!json.contains("sourceId"));
        assert!(!json.contains("deezer"));

        let meta = track.meta();
        assert_eq!(meta.title, "Hey Jude");
        assert_eq!(meta.artists, vec!["The Beatles"]);
        assert_eq!(meta.track_number, Some(4));
    }

    #[test]
    fn a_youtube_matched_pending_song_reuses_its_saved_video() {
        let track = PendingTrack::from_meta(
            &TrackMeta {
                title: "Hey Jude".to_string(),
                artists: vec!["The Beatles".to_string()],
                youtube_id: Some("dQw4w9WgXcQ".to_string()),
                ..TrackMeta::default()
            },
            "youtube",
            "dQw4w9WgXcQ",
        );

        assert_eq!(track.source, "youtube");
        assert_eq!(track.source_id, "dQw4w9WgXcQ");
        assert_eq!(track.meta().youtube_id.as_deref(), Some("dQw4w9WgXcQ"));
    }
}
