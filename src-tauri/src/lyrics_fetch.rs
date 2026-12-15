use std::fs;
use std::io::Write;
use std::path::Path;
use std::thread::sleep;
use std::time::Duration;

use lofty::config::WriteOptions;
use lofty::prelude::{ItemKey, TagExt, TaggedFileExt};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::catalog::Catalog;
use crate::import_source::fold;
use crate::library::{self, library_root, lyrics_path, track_label, Track};
use crate::progress::{Output, Reporter};
use crate::source::{client, encode};

const LRCLIB: &str = "https://lrclib.net/api";

/// LRCLIB asks callers to say who they are.
const AGENT: &str = "Wave/0.1 ( https://lrclib.net )";

/// NetEase only answers to something that looks like a browser.
const BROWSER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) \
     Chrome/120.0 Safari/537.36";

/// A pause between lookups so the API is not hammered, matching the script.
const DELAY_MS: u64 = 500;

const STRAY_LENGTH_MS: u64 = 60_000;

/// Follows one lyrics fetch, song by song.
pub const PROGRESS_EVENT: &str = "lyrics-fetch";

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsOutcome {
    /// Looked up and written.
    pub fetched: usize,
    /// Of those, the ones with timings, which the player can scroll.
    pub synced: usize,
    /// Already had lyrics, so they were left alone.
    pub skipped: usize,
    /// LRCLIB had nothing for them.
    pub missing: usize,
    /// No tags to look a song up by.
    pub untagged: usize,
    pub errors: Vec<String>,
}

/// One LRCLIB result.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Found {
    plain_lyrics: String,
    synced_lyrics: String,
    track_name: String,
    duration: f64,
}

impl Found {
    fn has_lyrics(&self) -> bool {
        !self.plain_lyrics.trim().is_empty() || !self.synced_lyrics.trim().is_empty()
    }
}

pub fn fill(app: &AppHandle, track_ids: &[String]) -> Result<LyricsOutcome, String> {
    run_inner(app, track_ids, &mut Reporter::quiet(), false)
}

pub fn run(app: &AppHandle, track_ids: &[String], output: Output) -> Result<LyricsOutcome, String> {
    let mut report = Reporter::new(app, PROGRESS_EVENT, output);
    let outcome = run_inner(app, track_ids, &mut report, true);

    match &outcome {
        Ok(outcome) => report.phase("done", &summary(outcome)),
        Err(error) => report.phase("failed", error),
    }

    outcome
}

fn run_inner(
    app: &AppHandle,
    track_ids: &[String],
    report: &mut Reporter,
    request_content_write: bool,
) -> Result<LyricsOutcome, String> {
    let root = library_root(app)?;
    let catalog = app.state::<Catalog>();

    let wanted = library::songs(app, &catalog, track_ids);
    if wanted.is_empty() {
        return Err("there is nothing in that collection to look lyrics up for".to_string());
    }

    report.phase(
        "lyrics",
        &format!("Looking up lyrics for {} songs.", wanted.len()),
    );
    report.count(wanted.len());

    let mut outcome = LyricsOutcome::default();

    for (position, track) in wanted.iter().enumerate() {
        let label = track_label(track);
        report.at(position + 1, &label);

        if track.lyrics_path.is_some() {
            outcome.skipped += 1;
            continue;
        }

        // Without an artist there is nothing to match on, exactly as the script
        // skips a file whose tags it cannot use.
        if track.artist.as_deref().unwrap_or_default().trim().is_empty() {
            outcome.untagged += 1;
            continue;
        }

        match look_up(&root, &catalog, track) {
            Ok(Some(found)) => {
                match file_lyrics(&root, &catalog, track, &found, request_content_write) {
                    Ok(true) => {
                        if !found.synced_lyrics.trim().is_empty() {
                            outcome.synced += 1;
                        }
                        outcome.fetched += 1;
                    }
                    Ok(false) => outcome.skipped += 1,
                    Err(error) => {
                        outcome.errors.push(format!("{label}: {error}"));
                        report.fail(format!("{label}: {error}"));
                    }
                }
            }
            Ok(None) => outcome.missing += 1,
            Err(error) => {
                outcome.errors.push(format!("{label}: {error}"));
                report.fail(format!("{label}: {error}"));
            }
        }

        sleep(Duration::from_millis(DELAY_MS));
    }

    Ok(outcome)
}

/// Writes what was found: timings beside the song, plain text inside it.
fn file_lyrics(root: &Path, catalog: &Catalog, track: &Track, found: &Found, request_content_write: bool) -> Result<bool, String> {
    let _operation = catalog.library_operation();
    let mut known = crate::import::fetched_track(root, catalog, track)?;
    let dir = library::track_dir(root, &track.id);
    if known.lyrics_path.as_deref().is_some_and(|path| root.join(path).is_file())
        || library::lyrics_in(&dir).is_some()
    {
        return Ok(false);
    }
    let synced = found.synced_lyrics.trim();
    let plain = found.plain_lyrics.trim();
    let sidecar = if !synced.is_empty() {
        synced
    } else if track.path.starts_with("content://") {
        plain
    } else {
        ""
    };
    if !sidecar.is_empty() {
        let target = lyrics_path(root, &track.id);
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&target)
            .map_err(|e| format!("could not write {}: {e}", target.display()))?;
        file.write_all(sidecar.as_bytes())
            .map_err(|e| format!("could not write {}: {e}", target.display()))?;
        if let Some(relative) = library::relative(root, &target) {
            catalog.set_lyrics(&track.id, Some(&relative))?;
            known.lyrics_path = Some(relative);
        }
    }

    if !plain.is_empty() {
        #[cfg(target_os = "android")]
        if track.path.starts_with("content://") {
            if !request_content_write {
                return Ok(true);
            }
            library::edit_content_tags(root, catalog, &known, |path| {
                embed(&path.to_string_lossy(), plain)?;
                let tagged = crate::audio_io::read_tags(path).map_err(|e| format!("could not read the saved lyrics: {e}"))?;
                let lyrics = tagged.primary_tag().or_else(|| tagged.first_tag())
                    .and_then(|tag| tag.get_string(ItemKey::UnsyncLyrics));
                if lyrics != Some(plain) {
                    return Err("The audio format could not preserve the lyrics.".to_string());
                }
                Ok(true)
            }, |_| Ok(())).map_err(|error| format!("Lyrics were saved in Wave, but could not be embedded in the audio: {error}"))?;
            return Ok(true);
        }
        #[cfg(not(target_os = "android"))]
        let _ = request_content_write;
        let written = embed(&track.path, plain);
        let refreshed = crate::import::refresh_after_tags(root, catalog, &known);
        written?;
        refreshed?;
    }

    Ok(true)
}

/// Adds the plain lyrics to the file's own tags, keeping everything else.
fn embed(path: &str, plain: &str) -> Result<(), String> {
    let path = Path::new(path);

    // The tag is cloned out so the reader is closed before the file is written.
    let mut tag = {
        let tagged = crate::audio_io::read_tags(path)
            .map_err(|e| format!("could not read {}: {e}", path.display()))?;
        tagged
            .primary_tag()
            .or_else(|| tagged.first_tag())
            .cloned()
            .unwrap_or_else(|| lofty::tag::Tag::new(tagged.file_type().primary_tag_type()))
    };

    tag.insert_text(ItemKey::UnsyncLyrics, plain.to_string());
    tag.save_to_path(path, WriteOptions::default())
        .map_err(|e| format!("could not write lyrics into {}: {e}", path.display()))
}

/// Where lyrics are looked for, in the order they are tried. The first source
/// with anything for a song wins.
const SOURCES: [Source; 3] = [Source::Lrclib, Source::LyricsOvh, Source::NetEase];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    /// Timed and plain lyrics, matched on artist, title, album and duration.
    Lrclib,
    /// Plain lyrics only, matched on artist and title.
    LyricsOvh,
    /// Usually timed. Undocumented, so it is tried last.
    NetEase,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Source::Lrclib => "LRCLIB",
            Source::LyricsOvh => "lyrics.ovh",
            Source::NetEase => "NetEase",
        }
    }

    fn look_up(self, track: &Track, length: u64) -> Result<Option<Found>, String> {
        match self {
            Source::Lrclib => lrclib(track, length),
            Source::LyricsOvh => lyrics_ovh(track),
            Source::NetEase => netease(track),
        }
    }
}

fn look_up(root: &Path, catalog: &Catalog, track: &Track) -> Result<Option<Found>, String> {
    let length = {
        let _operation = catalog.library_operation();
        let known = crate::import::fetched_track(root, catalog, track)?;
        song_length(&library::audio_file(root, &known)?, track.duration_ms)
    };
    let mut refusals: Vec<String> = Vec::new();

    for source in SOURCES {
        match source.look_up(track, length) {
            Ok(Some(found)) if found.has_lyrics() => return Ok(Some(found)),
            Ok(_) => {}
            Err(error) => refusals.push(format!("{}: {error}", source.name())),
        }
    }

    if refusals.len() == SOURCES.len() {
        return Err(refusals.join("; "));
    }
    Ok(None)
}

fn song_length(path: &Path, duration_ms: u64) -> u64 {
    let recorded = crate::audio_io::read_tags(path)
        .ok()
        .and_then(|tagged| {
            tagged
                .primary_tag()
                .or_else(|| tagged.first_tag())
                .and_then(|tag| tag.get_string(ItemKey::Length))
                .and_then(|value| value.trim().parse::<u64>().ok())
        });

    match recorded {
        Some(length) if within_a_song(length, duration_ms) => length,
        _ => duration_ms,
    }
}

/// Whether a length is this file's song rather than a stray reading of it.
fn within_a_song(recorded: u64, own: u64) -> bool {
    own == 0 || recorded.abs_diff(own) <= STRAY_LENGTH_MS
}

fn lrclib(track: &Track, length: u64) -> Result<Option<Found>, String> {
    let artist = track.artist.clone().unwrap_or_default();
    let title = track.title.clone();

    let mut exact: Vec<(&str, String)> = vec![
        ("artist_name", artist.clone()),
        ("track_name", title.clone()),
    ];
    if let Some(album) = track.album.as_deref().filter(|album| !album.trim().is_empty()) {
        exact.push(("album_name", album.to_string()));
    }
    let seconds = length / 1000;
    if seconds > 0 {
        exact.push(("duration", seconds.to_string()));
    }

    if let Some(found) = lrclib_one(&format!("{LRCLIB}/get"), &exact)? {
        if found.has_lyrics() {
            return Ok(Some(found));
        }
    }

    let search: Vec<(&str, String)> = vec![
        ("artist_name", artist),
        ("track_name", title.clone()),
    ];
    let results = lrclib_list(&format!("{LRCLIB}/search"), &search)?;

    Ok(best_of(results, &title, seconds))
}

fn best_of(results: Vec<Found>, title: &str, seconds: u64) -> Option<Found> {
    let mut best: Option<(u8, u64, Found)> = None;

    for found in results {
        if !found.has_lyrics() {
            continue;
        }
        let Some(rank) = title_rank(&found.track_name, title) else {
            continue;
        };
        // A song of unknown length is judged on its name alone.
        let gap = if seconds == 0 {
            0
        } else {
            (found.duration - seconds as f64).abs().round() as u64
        };

        let closer = match &best {
            Some((ranked, gapped, _)) => (rank, gap) < (*ranked, *gapped),
            None => true,
        };
        if closer {
            best = Some((rank, gap, found));
        }
    }

    best.map(|(_, _, found)| found)
}

fn title_rank(record: &str, title: &str) -> Option<u8> {
    let wanted = title_words(title);
    let found = title_words(record);

    if wanted.is_empty() {
        return None;
    }
    if wanted == found {
        return Some(0);
    }
    wanted.iter().all(|word| found.contains(word)).then_some(1)
}

fn title_words(title: &str) -> Vec<String> {
    fold(title)
        .split(|character: char| !character.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_string)
        .collect()
}

/// Plain lyrics, with the artist and title as path segments.
fn lyrics_ovh(track: &Track) -> Result<Option<Found>, String> {
    let artist = track.artist.clone().unwrap_or_default();
    let url = format!(
        "https://api.lyrics.ovh/v1/{}/{}",
        encode(&artist),
        encode(&track.title)
    );

    let response = send(&url, &[], AGENT, None)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!("refused the lookup ({})", response.status().as_u16()));
    }

    #[derive(Deserialize, Default)]
    struct Reply {
        #[serde(default)]
        lyrics: String,
    }

    let body = response.text().unwrap_or_default();
    let reply: Reply =
        serde_json::from_str(&body).map_err(|e| format!("sent an odd reply: {e}"))?;

    Ok(Some(Found {
        plain_lyrics: clean_plain(&reply.lyrics),
        ..Found::default()
    }))
}

/// Search for the song, then ask for its lyrics.
fn netease(track: &Track) -> Result<Option<Found>, String> {
    let artist = track.artist.clone().unwrap_or_default();

    let search = netease_get(
        "https://music.163.com/api/search/get",
        &[
            ("s", format!("{artist} {}", track.title)),
            ("type", "1".to_string()),
            ("offset", "0".to_string()),
            ("limit", "5".to_string()),
        ],
    )?;
    if !search.status().is_success() {
        return Err(format!("refused the search ({})", search.status().as_u16()));
    }

    let body = search.text().unwrap_or_default();
    let found: NetEaseSearch =
        serde_json::from_str(&body).map_err(|e| format!("sent an odd reply: {e}"))?;

    let wanted = track.title.to_lowercase();
    let song = found
        .result
        .songs
        .iter()
        .find(|song| song.name.to_lowercase() == wanted)
        .or_else(|| found.result.songs.first());
    let Some(song) = song else {
        return Ok(None);
    };

    let lyric = netease_get(
        "https://music.163.com/api/song/lyric",
        &[
            ("id", song.id.to_string()),
            ("lv", "1".to_string()),
            ("kv", "1".to_string()),
            ("tv", "-1".to_string()),
        ],
    )?;
    if !lyric.status().is_success() {
        return Err(format!("refused the lyrics ({})", lyric.status().as_u16()));
    }

    let body = lyric.text().unwrap_or_default();
    let found: NetEaseLyric =
        serde_json::from_str(&body).map_err(|e| format!("sent an odd reply: {e}"))?;
    let text = found.lrc.lyric.trim();
    if text.is_empty() {
        return Ok(None);
    }

    // It usually sends timings, but not always.
    Ok(Some(if is_timed(text) {
        Found {
            synced_lyrics: text.to_string(),
            ..Found::default()
        }
    } else {
        Found {
            plain_lyrics: text.to_string(),
            ..Found::default()
        }
    }))
}

#[derive(Deserialize, Default)]
struct NetEaseSearch {
    #[serde(default)]
    result: NetEaseResult,
}

#[derive(Deserialize, Default)]
struct NetEaseResult {
    #[serde(default)]
    songs: Vec<NetEaseSong>,
}

#[derive(Deserialize, Default)]
struct NetEaseSong {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize, Default)]
struct NetEaseLyric {
    #[serde(default)]
    lrc: NetEaseLines,
}

#[derive(Deserialize, Default)]
struct NetEaseLines {
    #[serde(default)]
    lyric: String,
}

fn netease_get(url: &str, params: &[(&str, String)]) -> Result<reqwest::blocking::Response, String> {
    send(url, params, BROWSER_AGENT, Some("https://music.163.com"))
}

/// True when the text carries `[mm:ss]` style timings. NetEase mixes in tags
/// such as `[by:someone]`, which are not timings.
fn is_timed(text: &str) -> bool {
    text.lines().any(|line| {
        let Some(rest) = line.trim_start().strip_prefix('[') else {
            return false;
        };
        let Some((tag, _)) = rest.split_once(']') else {
            return false;
        };
        tag.contains(':') && tag.chars().all(|c| c.is_ascii_digit() || c == ':' || c == '.')
    })
}

/// lyrics.ovh opens with a French header line, which is not part of the song.
fn clean_plain(raw: &str) -> String {
    let mut lines: Vec<&str> = raw.lines().collect();

    while lines.first().is_some_and(|line| {
        let line = line.trim();
        line.is_empty() || line.to_lowercase().starts_with("paroles de la chanson")
    }) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|line| line.trim().is_empty()) {
        lines.pop();
    }

    lines.join("\n")
}

fn lrclib_one(url: &str, params: &[(&str, String)]) -> Result<Option<Found>, String> {
    let response = send(url, params, AGENT, None)?;

    // A miss is an answer rather than a failure.
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!("refused the lookup ({})", response.status().as_u16()));
    }

    let body = response.text().unwrap_or_default();
    serde_json::from_str(&body)
        .map(Some)
        .map_err(|e| format!("sent an odd reply: {e}"))
}

fn lrclib_list(url: &str, params: &[(&str, String)]) -> Result<Vec<Found>, String> {
    let response = send(url, params, AGENT, None)?;
    if !response.status().is_success() {
        return Err(format!("refused the search ({})", response.status().as_u16()));
    }

    let body = response.text().unwrap_or_default();
    serde_json::from_str(&body).map_err(|e| format!("sent an odd reply: {e}"))
}

fn send(
    url: &str,
    params: &[(&str, String)],
    agent: &str,
    referer: Option<&str>,
) -> Result<reqwest::blocking::Response, String> {
    let mut request = client()
        .get(url)
        .query(params)
        .header(reqwest::header::USER_AGENT, agent);

    if let Some(referer) = referer {
        request = request.header(reqwest::header::REFERER, referer);
    }

    request.send().map_err(|e| format!("could not be reached: {e}"))
}

fn summary(outcome: &LyricsOutcome) -> String {
    let mut parts = vec![format!("{} found", outcome.fetched)];
    if outcome.synced > 0 {
        parts.push(format!("{} with timings", outcome.synced));
    }
    if outcome.skipped > 0 {
        parts.push(format!("{} already had lyrics", outcome.skipped));
    }
    if outcome.untagged > 0 {
        parts.push(format!("{} with no artist tag", outcome.untagged));
    }
    if outcome.missing > 0 {
        parts.push(format!("{} not found", outcome.missing));
    }
    if !outcome.errors.is_empty() {
        parts.push(format!("{} failed", outcome.errors.len()));
    }
    parts.join(", ")
}

/// Looks lyrics up for the given songs. Runs on a blocking thread: the HTTP
/// client parks the calling thread, which is not allowed on a runtime worker.
#[tauri::command]
pub async fn fetch_lyrics(app: AppHandle, track_ids: Vec<String>) -> Result<LyricsOutcome, String> {
    let handle = app.clone();
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        #[cfg(target_os = "android")]
        let _guard = crate::library_work::Guard::start(&handle, "Finding lyrics");
        run(&handle, &track_ids, Output::Events)
    })
    .await
    .map_err(|e| format!("the lyrics fetch stopped unexpectedly: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fetched_lyrics_do_not_replace_new_lyrics_or_recreate_deleted_tracks() {
        let root = std::env::temp_dir().join(format!("wave-lyrics-fetch-{}", uuid::Uuid::new_v4()));
        let id = uuid::Uuid::new_v4().to_string();
        let dir = library::track_dir(&root, &id);
        fs::create_dir_all(&dir).unwrap();
        let audio = library::audio_path(&root, &id, "wav");
        fs::write(&audio, b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0").unwrap();
        let catalog = Catalog::in_memory().unwrap();
        let row = library::describe(&root, &id, &audio, "Song.wav", None).unwrap();
        catalog.upsert_track(&row).unwrap();
        let track = library::to_track(&row, &root);
        let lyrics = lyrics_path(&root, &id);
        fs::write(&lyrics, "user lyrics").unwrap();
        let found = Found { synced_lyrics: "[00:01]fetched".into(), ..Found::default() };
        assert!(!file_lyrics(&root, &catalog, &track, &found, true).unwrap());
        assert_eq!(fs::read_to_string(&lyrics).unwrap(), "user lyrics");
        catalog.delete_tracks(&[id]).unwrap();
        assert!(file_lyrics(&root, &catalog, &track, &found, true).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn synced_and_plain_lyrics_update_the_catalogue_together() {
        let root = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        fs::create_dir_all(library::track_dir(root.path(), &id)).unwrap();
        let audio = library::audio_path(root.path(), &id, "wav");
        fs::write(&audio, b"RIFF\x26\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x40\x1f\0\0\x80\x3e\0\0\x02\0\x10\0data\x02\0\0\0\0\0").unwrap();
        let catalog = Catalog::in_memory().unwrap();
        let row = library::describe(root.path(), &id, &audio, "Song.wav", None).unwrap();
        catalog.upsert_track(&row).unwrap();
        let track = library::to_track(&row, root.path());
        let found = Found { synced_lyrics: "[00:01]words".into(), plain_lyrics: "words".into(), ..Found::default() };
        assert!(file_lyrics(root.path(), &catalog, &track, &found, true).unwrap());
        let updated = catalog.track(&id).unwrap().unwrap();
        assert_eq!(fs::read_to_string(root.path().join(updated.lyrics_path.unwrap())).unwrap(), "[00:01]words");
        assert_eq!(updated.content_hash.as_deref(), Some(crate::identity::content_hash(&audio).unwrap().as_str()));
        let tagged = crate::audio_io::read_tags(&audio).unwrap();
        assert_eq!(tagged.primary_tag().unwrap().get_string(ItemKey::UnsyncLyrics), Some("words"));
    }

    #[test]
    fn counts_a_result_with_either_kind_of_lyrics() {
        let plain = Found {
            plain_lyrics: "words".to_string(),
            ..Found::default()
        };
        assert!(plain.has_lyrics());

        let synced = Found {
            synced_lyrics: "[00:01.00]words".to_string(),
            ..Found::default()
        };
        assert!(synced.has_lyrics());

        // Whitespace is not lyrics.
        let empty = Found {
            plain_lyrics: "   ".to_string(),
            synced_lyrics: "\n".to_string(),
            ..Found::default()
        };
        assert!(!empty.has_lyrics());
    }

    #[test]
    fn tells_timings_apart_from_other_tags() {
        assert!(is_timed("[00:12.34] words"));
        assert!(is_timed("[by:someone]\n[01:02] words"));
        // A metadata tag alone is not a timing.
        assert!(!is_timed("[by:someone]\nwords"));
        assert!(!is_timed("just words"));
    }

    #[test]
    fn drops_the_header_lyrics_ovh_prefixes() {
        let raw = "\r\nParoles de la chanson Hey Jude par The Beatles\r\n\r\nHey Jude, don't make it bad\r\n\r\n";
        assert_eq!(clean_plain(raw), "Hey Jude, don't make it bad");

        // Text without the header is left alone.
        assert_eq!(clean_plain("  one\n\ntwo\n"), "  one\n\ntwo");
    }

    fn found(title: &str, seconds: f64) -> Found {
        Found {
            synced_lyrics: "[00:01.00]words".to_string(),
            track_name: title.to_string(),
            duration: seconds,
            ..Found::default()
        }
    }

    #[test]
    fn takes_the_record_that_runs_the_songs_own_length() {
        let results = vec![
            found("Duality", 250.0),
            found("Duality", 252.0),
            found("Duality (Live)", 252.0),
        ];

        assert_eq!(
            best_of(results, "Duality", 252).map(|found| found.duration),
            Some(252.0)
        );
    }

    #[test]
    fn a_record_of_another_song_is_not_the_song() {
        assert!(best_of(vec![found("Surfacing", 252.0)], "Duality", 252).is_none());
        // A record with no words is nothing to write.
        let silent = Found {
            track_name: "Duality".to_string(),
            duration: 252.0,
            ..Found::default()
        };
        assert!(best_of(vec![silent], "Duality", 252).is_none());
    }

    #[test]
    fn ranks_a_record_on_how_it_names_the_song() {
        assert_eq!(title_rank("Duality", "Duality"), Some(0));
        assert_eq!(title_rank("Duality (Live)", "Duality"), Some(1));
        assert_eq!(title_rank("Surfacing", "Duality"), None);
        // Another spelling of the name is the same name.
        assert_eq!(title_rank("Freak on a Leash", "Freak On a Leash"), Some(0));
    }

    #[test]
    fn a_stray_length_in_a_tag_is_not_the_songs() {
        // A tagger that wrote seconds where milliseconds belong.
        assert!(!within_a_song(252, 252_000));
        assert!(within_a_song(252_500, 252_000));
        // With nothing to compare against, what was recorded is taken.
        assert!(within_a_song(252, 0));
    }

    #[test]
    fn sums_up_what_happened() {
        let outcome = LyricsOutcome {
            fetched: 10,
            synced: 8,
            skipped: 2,
            missing: 1,
            untagged: 0,
            errors: vec![],
        };
        assert_eq!(
            summary(&outcome),
            "10 found, 8 with timings, 2 already had lyrics, 1 not found"
        );
    }
}
