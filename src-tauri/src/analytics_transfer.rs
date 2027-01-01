use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use tauri::{AppHandle, Manager};

use crate::analytics::Analytics;
use crate::catalog::Catalog;
use crate::import_source;
use crate::source::TrackMeta;
use crate::transfer;

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Backup {
    format: String,
    version: u32,
    tracks: Vec<Track>,
    sessions: Vec<Session>,
    plays: Vec<Play>,
    events: Vec<Event>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Track {
    id: String,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    album_artist: Option<String>,
    genre: Option<String>,
    year: Option<i64>,
    duration_ms: Option<i64>,
    media_type: Option<String>,
    codec: Option<String>,
    first_seen_at: Option<i64>,
    last_seen_at: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Session {
    id: i64,
    started_at: i64,
    ended_at: i64,
    plays: i64,
    ms_played: i64,
}

#[derive(Debug, Serialize, Deserialize)]
struct Play {
    listen_id: String,
    track_id: String,
    started_at: i64,
    ended_at: Option<i64>,
    ms_played: i64,
    duration_ms: i64,
    completed: bool,
    reason: String,
    source_id: Option<String>,
    source_name: Option<String>,
    source_kind: Option<String>,
    shuffle: bool,
    repeat: Option<String>,
    session_id: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Event {
    id: i64,
    at: i64,
    kind: String,
    track_id: Option<String>,
    playlist_id: Option<String>,
    value: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryCursor {
    pub started_at: i64,
    pub listen_id: String,
}

#[derive(Debug, Serialize)]
struct HistoryEntry {
    play: Play,
    track: Option<Track>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryPage {
    items: Vec<HistoryEntry>,
    next_cursor: Option<HistoryCursor>,
}

fn rows<T>(
    conn: &Connection,
    sql: &str,
    map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    conn.prepare(sql)?.query_map([], map)?.collect()
}

fn window_rows<T>(
    conn: &Connection,
    sql: &str,
    from: i64,
    to: i64,
    map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    conn.prepare(sql)?.query_map(params![from, to], map)?.collect()
}

fn read_track(row: &Row<'_>, offset: usize) -> rusqlite::Result<Track> {
    Ok(Track {
        id: row.get(offset)?,
        title: row.get(offset + 1)?,
        artist: row.get(offset + 2)?,
        album: row.get(offset + 3)?,
        album_artist: row.get(offset + 4)?,
        genre: row.get(offset + 5)?,
        year: row.get(offset + 6)?,
        duration_ms: row.get(offset + 7)?,
        media_type: row.get(offset + 8)?,
        codec: row.get(offset + 9)?,
        first_seen_at: row.get(offset + 10)?,
        last_seen_at: row.get(offset + 11)?,
    })
}

fn read_play(row: &Row<'_>, offset: usize) -> rusqlite::Result<Play> {
    Ok(Play {
        listen_id: row.get(offset)?,
        track_id: row.get(offset + 1)?,
        started_at: row.get(offset + 2)?,
        ended_at: row.get(offset + 3)?,
        ms_played: row.get(offset + 4)?,
        duration_ms: row.get(offset + 5)?,
        completed: row.get(offset + 6)?,
        reason: row.get(offset + 7)?,
        source_id: row.get(offset + 8)?,
        source_name: row.get(offset + 9)?,
        source_kind: row.get(offset + 10)?,
        shuffle: row.get(offset + 11)?,
        repeat: row.get(offset + 12)?,
        session_id: row.get(offset + 13)?,
    })
}

pub(crate) fn history(
    analytics: &Analytics,
    from: i64,
    to: i64,
    after: Option<&HistoryCursor>,
    limit: usize,
) -> Result<HistoryPage, String> {
    let conn = analytics.guard();
    let mut stmt = conn
        .prepare(
            "SELECT p.listen_id, p.track_id, p.started_at, p.ended_at, p.ms_played, \
                    p.duration_ms, p.completed, p.reason, p.source_id, p.source_name, \
                    p.source_kind, p.shuffle, p.repeat, p.session_id, \
                    t.track_id, t.title, t.artist, t.album, t.album_artist, t.genre, \
                    t.year, t.duration_ms, t.media_type, t.codec, t.first_seen_at, t.last_seen_at \
             FROM plays p LEFT JOIN tracks t ON t.track_id = p.track_id \
             WHERE p.started_at >= ?1 AND p.started_at < ?2 \
               AND (?3 IS NULL OR p.started_at > ?3 OR (p.started_at = ?3 AND p.listen_id > ?4)) \
             ORDER BY p.started_at, p.listen_id LIMIT ?5",
        )
        .map_err(|e| format!("Could not read the listening record: {e}"))?;
    let mut items = stmt
        .query_map(
            params![
                from,
                to,
                after.map(|cursor| cursor.started_at),
                after.map(|cursor| &cursor.listen_id),
                (limit + 1) as i64,
            ],
            |row| {
                Ok(HistoryEntry {
                    play: read_play(row, 0)?,
                    track: if row.get::<_, Option<String>>(14)?.is_some() {
                        Some(read_track(row, 14)?)
                    } else {
                        None
                    },
                })
            },
        )
        .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
        .map_err(|e| format!("Could not read the listening record: {e}"))?;

    let next_cursor = if items.len() > limit {
        items.pop();
        items.last().map(|item| HistoryCursor {
            started_at: item.play.started_at,
            listen_id: item.play.listen_id.clone(),
        })
    } else {
        None
    };
    Ok(HistoryPage { items, next_cursor })
}

pub(crate) fn snapshot(analytics: &Analytics) -> Result<Backup, String> {
    let mut conn = analytics.guard();
    let tx = conn.transaction()
        .map_err(|e| format!("Could not read the listening record: {e}"))?;
    let read = || -> rusqlite::Result<Backup> {
        Ok(Backup {
            format: "wave-analytics".into(),
            version: 1,
            tracks: rows(
                &tx,
                "SELECT track_id, title, artist, album, album_artist, genre, year, duration_ms, media_type, codec, first_seen_at, last_seen_at FROM tracks",
                |r| read_track(r, 0),
            )?,
            sessions: rows(
                &tx,
                "SELECT id, started_at, ended_at, plays, ms_played FROM sessions",
                |r| {
                    Ok(Session {
                        id: r.get(0)?,
                        started_at: r.get(1)?,
                        ended_at: r.get(2)?,
                        plays: r.get(3)?,
                        ms_played: r.get(4)?,
                    })
                },
            )?,
            plays: rows(
                &tx,
                "SELECT listen_id, track_id, started_at, ended_at, ms_played, duration_ms, completed, reason, source_id, source_name, source_kind, shuffle, repeat, session_id FROM plays",
                |r| read_play(r, 0),
            )?,
            events: rows(
                &tx,
                "SELECT id, at, kind, track_id, playlist_id, value FROM events",
                |r| {
                    Ok(Event {
                        id: r.get(0)?,
                        at: r.get(1)?,
                        kind: r.get(2)?,
                        track_id: r.get(3)?,
                        playlist_id: r.get(4)?,
                        value: r.get(5)?,
                    })
                },
            )?,
        })
    };
    let backup = read().map_err(|e| format!("Could not read the listening record: {e}"))?;
    tx.commit().map_err(|e| format!("Could not read the listening record: {e}"))?;
    Ok(backup)
}

pub(crate) fn snapshot_window_bytes(
    analytics: &Analytics,
    from: i64,
    to: i64,
    cache: &Path,
) -> Result<Vec<u8>, String> {
    let backup = snapshot_window(analytics, from, to)?;
    fs::create_dir_all(cache).map_err(|e| format!("Could not prepare the analytics database: {e}"))?;
    let directory = tempfile::Builder::new().prefix("swell-db-").tempdir_in(cache)
        .map_err(|e| format!("Could not prepare the analytics database: {e}"))?;
    let exported = Analytics::open_dir(directory.path())?;
    replace_record(&exported, &backup)?;
    {
        let conn = exported.guard();
        let busy: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .map_err(|e| format!("Could not finish the analytics database: {e}"))?;
        if busy != 0 {
            return Err("Could not finish the analytics database.".into());
        }
        conn.query_row("PRAGMA journal_mode = DELETE", [], |_| Ok(()))
            .map_err(|e| format!("Could not finish the analytics database: {e}"))?;
    }
    let path = exported.path();
    drop(exported);
    fs::read(path).map_err(|e| format!("Could not read the analytics database: {e}"))
}

fn snapshot_window(
    analytics: &Analytics,
    from: i64,
    to: i64,
) -> Result<Backup, String> {
    let mut conn = analytics.guard();
    let tx = conn.transaction()
        .map_err(|e| format!("Could not read the listening record: {e}"))?;
    let read = || -> rusqlite::Result<Backup> {
        Ok(Backup {
            format: "wave-analytics".into(),
            version: 1,
            tracks: window_rows(
                &tx,
                "SELECT track_id, title, artist, album, album_artist, genre, year, duration_ms, media_type, codec, first_seen_at, last_seen_at \
                 FROM tracks WHERE track_id IN ( \
                     SELECT track_id FROM plays WHERE started_at >= ?1 AND started_at < ?2 \
                     UNION SELECT track_id FROM events WHERE at >= ?1 AND at < ?2 \
                 )",
                from,
                to,
                |r| read_track(r, 0),
            )?,
            sessions: Vec::new(),
            plays: window_rows(
                &tx,
                "SELECT listen_id, track_id, started_at, ended_at, ms_played, duration_ms, completed, reason, source_id, source_name, source_kind, shuffle, repeat, session_id \
                 FROM plays WHERE started_at >= ?1 AND started_at < ?2",
                from,
                to,
                |r| read_play(r, 0),
            )?,
            events: window_rows(
                &tx,
                "SELECT id, at, kind, track_id, playlist_id, value FROM events WHERE at >= ?1 AND at < ?2",
                from,
                to,
                |r| {
                    Ok(Event {
                        id: r.get(0)?,
                        at: r.get(1)?,
                        kind: r.get(2)?,
                        track_id: r.get(3)?,
                        playlist_id: r.get(4)?,
                        value: r.get(5)?,
                    })
                },
            )?,
        })
    };
    let mut backup = read().map_err(|e| format!("Could not read the listening record: {e}"))?;
    tx.commit().map_err(|e| format!("Could not read the listening record: {e}"))?;

    for track in &mut backup.tracks {
        track.first_seen_at = track.first_seen_at.filter(|at| *at >= from && *at < to);
        track.last_seen_at = track.last_seen_at.filter(|at| *at >= from && *at < to);
    }
    let mut sessions = BTreeMap::new();
    for play in &backup.plays {
        if let Some(id) = play.session_id {
            let end = play.ended_at.unwrap_or(play.started_at).max(play.started_at);
            let session = sessions.entry(id).or_insert(Session {
                id,
                started_at: play.started_at,
                ended_at: end,
                plays: 0,
                ms_played: 0,
            });
            session.started_at = session.started_at.min(play.started_at);
            session.ended_at = session.ended_at.max(end);
            session.plays += 1;
            session.ms_played = session.ms_played.checked_add(play.ms_played)
                .ok_or("Could not read the listening record: session duration is too large.")?;
        }
    }
    backup.sessions = sessions.into_values().collect();
    Ok(backup)
}

fn match_tracks(backup: &mut Backup, catalog: &Catalog, merge: bool) -> Result<HashSet<String>, String> {
    let present: HashSet<String> = catalog
        .tracks()?
        .into_iter()
        .map(|track| track.id)
        .collect();
    let imported: HashSet<&str> = backup
        .tracks
        .iter()
        .map(|track| track.id.as_str())
        .collect();
    let index = import_source::catalog_index(catalog)?;
    let candidates: Vec<(String, String)> = backup
        .tracks
        .iter()
        .filter(|track| !present.contains(&track.id))
        .filter_map(|track| {
            let meta = TrackMeta {
                title: track.title.clone().unwrap_or_default(),
                artists: track.artist.clone().into_iter().collect(),
                album: track.album.clone().unwrap_or_default(),
                album_artist: track.album_artist.clone().unwrap_or_default(),
                release_date: track.year.map(|year| year.to_string()).unwrap_or_default(),
                duration_ms: track.duration_ms.and_then(|ms| u64::try_from(ms).ok()),
                ..TrackMeta::default()
            };
            let id = import_source::held(&index, &meta)?;
            (merge || !imported.contains(id.as_str())).then(|| (track.id.clone(), id.clone()))
        })
        .collect();
    let mut counts = HashMap::new();
    for (_, id) in &candidates {
        *counts.entry(id.clone()).or_insert(0usize) += 1;
    }
    let matches: HashMap<String, String> = candidates
        .into_iter()
        .filter(|(_, id)| merge || counts[id] == 1)
        .collect();
    for track in &mut backup.tracks {
        if let Some(id) = matches.get(&track.id) {
            track.id = id.clone();
        }
    }
    for play in &mut backup.plays {
        if let Some(id) = matches.get(&play.track_id) {
            play.track_id = id.clone();
        }
    }
    for event in &mut backup.events {
        if let Some(id) = event.track_id.as_ref().and_then(|id| matches.get(id)) {
            event.track_id = Some(id.clone());
        }
    }
    Ok(present)
}

#[derive(Debug)]
pub(crate) enum MergeError {
    Invalid(String),
    Conflict(String),
    Failed(String),
}

impl From<rusqlite::Error> for MergeError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Failed(format!("Could not merge the listening record: {error}"))
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MergeSummary {
    pub added_tracks: usize,
    pub inserted_plays: usize,
    pub updated_plays: usize,
    pub ignored_events: usize,
}

struct ExistingPlay {
    track_id: String,
    started_at: i64,
    ended_at: Option<i64>,
    ms_played: i64,
    duration_ms: i64,
    completed: bool,
    reason: String,
    session_id: Option<i64>,
}

pub(crate) fn merge(
    analytics: &Analytics,
    catalog: &Catalog,
    mut backup: Backup,
) -> Result<MergeSummary, MergeError> {
    if backup.format != "wave-analytics" || backup.version != 1 {
        return Err(MergeError::Invalid("This is not a supported Wave listening record export.".into()));
    }
    let mut track_ids = HashSet::new();
    let mut listen_ids = HashSet::new();
    let mut session_ids = HashSet::new();
    if backup.tracks.iter().any(|track| track.id.is_empty() || !track_ids.insert(&track.id))
        || backup.sessions.iter().any(|session| {
            session.plays < 0 || session.ms_played < 0 || !session_ids.insert(session.id)
        })
        || backup.plays.iter().any(|play| {
            play.listen_id.is_empty()
                || play.track_id.is_empty()
                || play.ms_played < 0
                || play.duration_ms < 0
                || !listen_ids.insert(&play.listen_id)
                || play.session_id.is_some_and(|id| !session_ids.contains(&id))
        })
    {
        return Err(MergeError::Invalid("The listening record export contains invalid or duplicate data.".into()));
    }
    let present = match_tracks(&mut backup, catalog, true).map_err(MergeError::Failed)?;

    let sessions: HashMap<i64, &Session> = backup.sessions.iter().map(|s| (s.id, s)).collect();
    let mut conn = analytics.guard();
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut existing = HashMap::new();
    let mut session_map = HashMap::new();
    {
        let mut find = tx.prepare(
            "SELECT track_id, started_at, ended_at, ms_played, duration_ms, completed, reason, session_id \
             FROM plays WHERE listen_id = ?1",
        )?;
        for play in &backup.plays {
            let found = find.query_row(params![play.listen_id], |row| {
                Ok(ExistingPlay {
                    track_id: row.get(0)?,
                    started_at: row.get(1)?,
                    ended_at: row.get(2)?,
                    ms_played: row.get(3)?,
                    duration_ms: row.get(4)?,
                    completed: row.get(5)?,
                    reason: row.get(6)?,
                    session_id: row.get(7)?,
                })
            }).optional()?;
            if let Some(found) = found {
                if found.started_at != play.started_at {
                    return Err(MergeError::Conflict(format!(
                        "listen ID {} belongs to a different listen", play.listen_id
                    )));
                }
                if let (Some(source), Some(local)) = (play.session_id, found.session_id) {
                    session_map.entry(source).or_insert(local);
                }
                existing.insert(&play.listen_id, found);
            }
        }
    }

    let mut summary = MergeSummary {
        ignored_events: backup.events.len(),
        ..MergeSummary::default()
    };
    {
        let mut insert = tx.prepare(
            "INSERT INTO tracks (track_id, title, artist, album, album_artist, genre, year, \
             duration_ms, media_type, codec, first_seen_at, last_seen_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
             ON CONFLICT(track_id) DO NOTHING",
        )?;
        for track in &backup.tracks {
            summary.added_tracks += insert.execute(params![
                track.id, track.title, track.artist, track.album, track.album_artist, track.genre,
                track.year, track.duration_ms, track.media_type, track.codec,
                track.first_seen_at, track.last_seen_at,
            ])?;
        }
    }

    for play in &backup.plays {
        if let Some(old) = existing.get(&play.listen_id) {
            let remapped = old.track_id != play.track_id
                && !present.contains(&old.track_id)
                && present.contains(&play.track_id);
            if old.reason != "open" && play.reason == "open" {
                if remapped {
                    tx.execute(
                        "UPDATE plays SET track_id = ?2 WHERE listen_id = ?1",
                        params![play.listen_id, play.track_id],
                    )?;
                    summary.updated_plays += 1;
                }
                continue;
            }
            let ms_played = old.ms_played.max(play.ms_played);
            let duration_ms = old.duration_ms.max(play.duration_ms);
            let completed = old.completed || play.completed;
            let ended_at = if play.reason == "open" {
                old.ended_at
            } else {
                old.ended_at.max(play.ended_at)
            };
            let reason = if play.reason != "open"
                && (old.reason == "open"
                    || (!old.completed && (play.completed || play.ms_played > old.ms_played)))
            {
                &play.reason
            } else {
                &old.reason
            };
            if !remapped && (ms_played, duration_ms, completed, ended_at, reason.as_str())
                == (old.ms_played, old.duration_ms, old.completed, old.ended_at, old.reason.as_str())
            {
                continue;
            }
            tx.execute(
                "UPDATE plays SET ended_at = ?2, ms_played = ?3, duration_ms = ?4, \
                 completed = ?5, reason = ?6, track_id = ?7 WHERE listen_id = ?1",
                params![play.listen_id, ended_at, ms_played, duration_ms, completed, reason,
                    if remapped { &play.track_id } else { &old.track_id }],
            )?;
            if let Some(session_id) = old.session_id {
                tx.execute(
                    "UPDATE sessions SET ms_played = ms_played + ?2, \
                     ended_at = MAX(ended_at, ?3) WHERE id = ?1",
                    params![session_id, ms_played - old.ms_played, ended_at.unwrap_or(play.started_at)],
                )?;
            }
            summary.updated_plays += 1;
            continue;
        }

        let session_id = if let Some(source_id) = play.session_id {
            if let Some(id) = session_map.get(&source_id) {
                Some(*id)
            } else {
                let session = sessions[&source_id];
                tx.execute(
                    "INSERT INTO sessions (started_at, ended_at, plays, ms_played) VALUES (?1, ?2, 0, 0)",
                    params![session.started_at, session.ended_at],
                )?;
                let id = tx.last_insert_rowid();
                session_map.insert(source_id, id);
                Some(id)
            }
        } else {
            None
        };
        tx.execute(
            "INSERT INTO plays (listen_id, track_id, started_at, ended_at, ms_played, \
             duration_ms, completed, reason, source_id, source_name, source_kind, shuffle, repeat, session_id) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                play.listen_id, play.track_id, play.started_at, play.ended_at, play.ms_played,
                play.duration_ms, play.completed, play.reason, play.source_id, play.source_name,
                play.source_kind, play.shuffle, play.repeat, session_id,
            ],
        )?;
        if let Some(id) = session_id {
            tx.execute(
                "UPDATE sessions SET plays = plays + 1, ms_played = ms_played + ?2, \
                 started_at = MIN(started_at, ?3), ended_at = MAX(ended_at, ?4) WHERE id = ?1",
                params![id, play.ms_played, play.started_at, play.ended_at.unwrap_or(play.started_at)],
            )?;
        }
        summary.inserted_plays += 1;
    }
    tx.commit()?;
    Ok(summary)
}

fn restore(analytics: &Analytics, catalog: &Catalog, bytes: &[u8]) -> Result<(), String> {
    let mut backup: Backup = serde_json::from_slice(bytes)
        .map_err(|e| format!("Could not read the listening record export: {e}"))?;
    if backup.format != "wave-analytics" || backup.version != 1 {
        return Err("This is not a supported Wave listening record export.".into());
    }
    if backup.tracks.iter().any(|track| track.id.is_empty())
        || backup.plays.iter().any(|play| {
            play.listen_id.is_empty()
                || play.track_id.is_empty()
                || play.ms_played < 0
                || play.duration_ms < 0
        })
        || backup
            .sessions
            .iter()
            .any(|session| session.plays < 0 || session.ms_played < 0)
    {
        return Err("The listening record export contains invalid data.".into());
    }
    match_tracks(&mut backup, catalog, false)?;
    replace_record(analytics, &backup)
}

fn replace_record(analytics: &Analytics, backup: &Backup) -> Result<(), String> {
    let mut conn = analytics.guard();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let write = || -> rusqlite::Result<()> {
        tx.execute_batch(
            "DELETE FROM plays; DELETE FROM events; DELETE FROM sessions; DELETE FROM tracks;",
        )?;
        {
            let mut stmt = tx.prepare("INSERT INTO tracks (track_id, title, artist, album, album_artist, genre, year, duration_ms, media_type, codec, first_seen_at, last_seen_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)")?;
            for t in &backup.tracks {
                stmt.execute(params![
                    t.id,
                    t.title,
                    t.artist,
                    t.album,
                    t.album_artist,
                    t.genre,
                    t.year,
                    t.duration_ms,
                    t.media_type,
                    t.codec,
                    t.first_seen_at,
                    t.last_seen_at
                ])?;
            }
        }
        {
            let mut stmt = tx.prepare("INSERT INTO sessions (id, started_at, ended_at, plays, ms_played) VALUES (?1, ?2, ?3, ?4, ?5)")?;
            for s in &backup.sessions {
                stmt.execute(params![
                    s.id,
                    s.started_at,
                    s.ended_at,
                    s.plays,
                    s.ms_played
                ])?;
            }
        }
        {
            let mut stmt = tx.prepare("INSERT INTO plays (listen_id, track_id, started_at, ended_at, ms_played, duration_ms, completed, reason, source_id, source_name, source_kind, shuffle, repeat, session_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)")?;
            for p in &backup.plays {
                stmt.execute(params![
                    p.listen_id,
                    p.track_id,
                    p.started_at,
                    p.ended_at,
                    p.ms_played,
                    p.duration_ms,
                    p.completed,
                    p.reason,
                    p.source_id,
                    p.source_name,
                    p.source_kind,
                    p.shuffle,
                    p.repeat,
                    p.session_id
                ])?;
            }
        }
        {
            let mut stmt = tx.prepare("INSERT INTO events (id, at, kind, track_id, playlist_id, value) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")?;
            for e in &backup.events {
                stmt.execute(params![
                    e.id,
                    e.at,
                    e.kind,
                    e.track_id,
                    e.playlist_id,
                    e.value
                ])?;
            }
        }
        Ok(())
    };
    write().map_err(|e| format!("Could not import the listening record: {e}"))?;
    tx.commit()
        .map_err(|e| format!("Could not import the listening record: {e}"))
}

#[tauri::command]
pub async fn export_analytics(app: AppHandle, path: String) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let analytics = app.state::<Analytics>();
        if !analytics.path().as_os_str().is_empty()
            && fs::canonicalize(&path)
                .ok()
                .zip(fs::canonicalize(analytics.path()).ok())
                .is_some_and(|(target, database)| target == database)
        {
            return Err("Choose a different file from the listening database.".into());
        }
        let bytes = serde_json::to_vec(&snapshot(&analytics)?).map_err(|e| e.to_string())?;
        transfer::write_bytes(&app, &path, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn export_analytics_window(
    app: AppHandle,
    path: String,
    from: i64,
    to: i64,
) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let analytics = app.state::<Analytics>();
        if !analytics.path().as_os_str().is_empty()
            && fs::canonicalize(&path)
                .ok()
                .zip(fs::canonicalize(analytics.path()).ok())
                .is_some_and(|(target, database)| target == database)
        {
            return Err("Choose a different file from the listening database.".into());
        }
        let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        let bytes = snapshot_window_bytes(&analytics, from, to, &cache)?;
        transfer::write_bytes(&app, &path, &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn populated() -> Analytics {
        let analytics = Analytics::in_memory();
        analytics.guard().execute_batch("
            INSERT INTO tracks VALUES ('song', 'Title', 'Artist', 'Album', 'Artist', 'Rock', 2020, 180000, 'music', 'MP3', 10, 20);
            INSERT INTO sessions VALUES (7, 1000, 61000, 1, 60000);
            INSERT INTO plays VALUES ('listen', 'song', 1000, 61000, 60000, 180000, 1, 'ended', 'all', 'All songs', 'all', 1, 'off', 7);
            INSERT INTO events VALUES (5, 2000, 'like', 'song', NULL, NULL);
        ").unwrap();
        analytics
    }

    fn open_window_database(bytes: &[u8]) -> (tempfile::TempDir, Analytics) {
        assert!(bytes.starts_with(b"SQLite format 3\0"));
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("analytics.db");
        fs::write(&path, bytes).unwrap();
        let conn = Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let integrity: String = conn.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
        assert_eq!(integrity, "ok");
        drop(conn);
        let analytics = Analytics::open_dir(directory.path()).unwrap();
        (directory, analytics)
    }

    fn schema(conn: &Connection) -> (i64, Vec<(String, String, Option<String>)>) {
        let version = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        let objects = rows(conn, "SELECT type, name, sql FROM sqlite_master ORDER BY type, name", |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        }).unwrap();
        (version, objects)
    }

    #[test]
    fn window_database_filters_and_matches_swell() {
        let source = Analytics::in_memory();
        source.guard().execute_batch("
            INSERT INTO tracks (track_id, title, artist, genre, first_seen_at, last_seen_at) VALUES
                ('song', 'Song', 'Artist', 'Rock', 99999, 200000),
                ('event-only', 'Event', NULL, NULL, 100000, 199999),
                ('partial', 'Partial', NULL, NULL, 100000, 200000),
                ('outside', 'Outside', NULL, NULL, 1, 2);
            INSERT INTO sessions VALUES
                (7, 99999, 310000, 4, 201000),
                (8, 90000, 130000, 2, 20000),
                (9, 1, 2, 1, 1);
            INSERT INTO plays (listen_id, track_id, started_at, ended_at, ms_played, duration_ms, completed, reason, session_id) VALUES
                ('before', 'outside', 99999, 110000, 10000, 180000, 0, 'skipped', 7),
                ('start', 'song', 100000, 130000, 30000, 180000, 0, 'skipped', 7),
                ('cross', 'song', 199999, 260000, 61000, 180000, 1, 'ended', 7),
                ('end', 'outside', 200000, 310000, 100000, 180000, 1, 'ended', 7),
                ('open', 'missing', 120000, NULL, 10000, 180000, 0, 'open', 8),
                ('detached', 'partial', 150000, 155000, 5000, 180000, 0, 'skipped', NULL),
                ('unrelated', 'outside', 1, 2, 1, 180000, 0, 'skipped', 9);
            INSERT INTO events (id, at, kind, track_id) VALUES
                (1, 99999, 'like', 'outside'),
                (2, 100000, 'like', 'event-only'),
                (3, 100001, 'edit', NULL),
                (4, 199999, 'like', 'missing'),
                (5, 200000, 'unlike', 'outside');
        ").unwrap();

        let full_before = serde_json::to_value(snapshot(&source).unwrap()).unwrap();
        let bytes = snapshot_window_bytes(&source, 100000, 200000, &std::env::temp_dir()).unwrap();
        assert!(!bytes.windows(b"unrelated".len()).any(|value| value == b"unrelated"));
        let (_directory, target) = open_window_database(&bytes);
        assert_eq!(schema(&source.guard()), schema(&target.guard()));
        let backup = snapshot(&target).unwrap();
        let ids: HashSet<_> = backup.plays.iter().map(|play| play.listen_id.as_str()).collect();
        assert_eq!(ids, HashSet::from(["start", "cross", "open", "detached"]));
        let cross = backup.plays.iter().find(|play| play.listen_id == "cross").unwrap();
        assert_eq!((cross.ended_at, cross.ms_played, cross.duration_ms), (Some(260000), 61000, 180000));
        assert_eq!(backup.events.iter().map(|event| event.id).collect::<HashSet<_>>(), HashSet::from([2, 3, 4]));

        let tracks: HashMap<_, _> = backup.tracks.iter().map(|track| (track.id.as_str(), track)).collect();
        assert_eq!(tracks.len(), 3);
        assert_eq!((tracks["song"].first_seen_at, tracks["song"].last_seen_at), (None, None));
        assert_eq!((tracks["event-only"].first_seen_at, tracks["event-only"].last_seen_at), (Some(100000), Some(199999)));
        assert_eq!((tracks["partial"].first_seen_at, tracks["partial"].last_seen_at), (Some(100000), None));

        assert_eq!(backup.sessions.len(), 2);
        let session = &backup.sessions[0];
        assert_eq!((session.id, session.started_at, session.ended_at, session.plays, session.ms_played), (7, 100000, 260000, 2, 91000));
        let session = &backup.sessions[1];
        assert_eq!((session.id, session.started_at, session.ended_at, session.plays, session.ms_played), (8, 120000, 120000, 1, 10000));
        assert_eq!(serde_json::to_value(snapshot(&source).unwrap()).unwrap(), full_before);

        assert_eq!(
            serde_json::to_value(source.swell(100000, 200000, "day").unwrap()).unwrap(),
            serde_json::to_value(target.swell(100000, 200000, "day").unwrap()).unwrap()
        );
        let summary = target.swell(100000, 200000, "day").unwrap();
        assert_eq!((summary.listens, summary.plays, summary.ms_listened), (4, 2, 106000));
        assert_eq!(serde_json::to_value(snapshot(&target).unwrap()).unwrap(), serde_json::to_value(backup).unwrap());
    }

    #[test]
    fn empty_window_snapshot_has_no_unreferenced_rows() {
        let analytics = populated();
        let bytes = snapshot_window_bytes(&analytics, 1000, 1000, &std::env::temp_dir()).unwrap();
        let (_directory, target) = open_window_database(&bytes);
        let backup = snapshot(&target).unwrap();
        assert!(backup.tracks.is_empty());
        assert!(backup.sessions.is_empty());
        assert!(backup.plays.is_empty());
        assert!(backup.events.is_empty());
    }

    #[test]
    fn round_trip_replaces_all_rows_and_keeps_session_links() {
        let source = populated();
        let bytes = serde_json::to_vec(&snapshot(&source).unwrap()).unwrap();
        let target = populated();
        target
            .guard()
            .execute("INSERT INTO events (at, kind) VALUES (9, 'unlike')", [])
            .unwrap();
        restore(&target, &Catalog::in_memory().unwrap(), &bytes).unwrap();
        assert_eq!(
            serde_json::to_value(snapshot(&source).unwrap()).unwrap(),
            serde_json::to_value(snapshot(&target).unwrap()).unwrap()
        );
        let stats = target.stats().unwrap();
        assert_eq!(
            (
                stats.tracks,
                stats.plays,
                stats.sessions,
                stats.events,
                stats.ms_listened
            ),
            (1, 1, 1, 1, 60000)
        );
        assert_eq!(target.play_counts().unwrap().get("song"), Some(&1));
    }

    #[test]
    fn devices_merge_and_replay_snapshots_without_duplicate_listens() {
        let first = populated();
        let second = populated();
        second.guard().execute_batch(
            "UPDATE plays SET listen_id = 'device-b', started_at = 100000, ended_at = 160000;
             UPDATE sessions SET started_at = 100000, ended_at = 160000;",
        ).unwrap();
        let catalog = Catalog::in_memory().unwrap();

        let added = merge(&second, &catalog, snapshot(&first).unwrap()).unwrap();
        assert_eq!((added.inserted_plays, added.ignored_events), (1, 1));
        let replay = merge(&second, &catalog, snapshot(&first).unwrap()).unwrap();
        assert_eq!((replay.inserted_plays, replay.updated_plays), (0, 0));
        let joined = snapshot(&second).unwrap();
        assert_eq!((joined.plays.len(), joined.sessions.len(), joined.events.len()), (2, 2, 1));
        assert_ne!(joined.plays[0].session_id, joined.plays[1].session_id);

        let back = merge(&first, &catalog, joined).unwrap();
        assert_eq!(back.inserted_plays, 1);
        let again = merge(&second, &catalog, snapshot(&first).unwrap()).unwrap();
        assert_eq!((again.inserted_plays, again.updated_plays), (0, 0));
        assert_eq!(first.stats().unwrap().plays, 2);
        assert_eq!(second.stats().unwrap().plays, 2);
    }

    #[test]
    fn merge_updates_checkpoints_and_keeps_new_plays_in_the_same_session() {
        let source = populated();
        source.guard().execute_batch(
            "UPDATE plays SET ended_at = NULL, ms_played = 30000, completed = 0, reason = 'open';
             UPDATE sessions SET ms_played = 30000;",
        ).unwrap();
        let stale = snapshot(&source).unwrap();
        let target = Analytics::in_memory();
        let catalog = Catalog::in_memory().unwrap();
        merge(&target, &catalog, snapshot(&source).unwrap()).unwrap();

        source.guard().execute_batch(
            "UPDATE plays SET ended_at = 181000, ms_played = 180000, completed = 1, reason = 'ended';
             INSERT INTO plays (listen_id, track_id, started_at, ended_at, ms_played, duration_ms, completed, reason, session_id)
             VALUES ('next', 'song', 182000, 242000, 60000, 180000, 1, 'ended', 7);
             UPDATE sessions SET ended_at = 242000, plays = 2, ms_played = 240000;",
        ).unwrap();
        let changed = merge(&target, &catalog, snapshot(&source).unwrap()).unwrap();
        assert_eq!((changed.inserted_plays, changed.updated_plays), (1, 1));
        let record = snapshot(&target).unwrap();
        assert_eq!(record.sessions.len(), 1);
        assert_eq!((record.sessions[0].plays, record.sessions[0].ms_played), (2, 240000));
        assert!(record.plays.iter().all(|play| play.session_id == Some(record.sessions[0].id)));

        let replay = merge(&target, &catalog, stale).unwrap();
        assert_eq!(replay.updated_plays, 0);
        let record = snapshot(&target).unwrap();
        let finished = record.plays.iter().find(|play| play.listen_id == "listen").unwrap();
        assert_eq!((finished.ms_played, finished.completed, finished.reason.as_str()), (180000, true, "ended"));
    }

    #[test]
    fn merge_rejects_conflicts_and_rolls_back_failed_writes() {
        let source = populated();
        source.guard().execute(
            "INSERT INTO plays (listen_id, track_id, started_at, ms_played) VALUES ('rejected', 'song', 2000, 1000)",
            [],
        ).unwrap();
        let target = populated();
        let catalog = Catalog::in_memory().unwrap();
        let before = serde_json::to_value(snapshot(&target).unwrap()).unwrap();

        let mut duplicate = snapshot(&source).unwrap();
        duplicate.plays.push(serde_json::from_value(serde_json::to_value(&duplicate.plays[0]).unwrap()).unwrap());
        assert!(matches!(merge(&target, &catalog, duplicate), Err(MergeError::Invalid(_))));
        let mut conflict = snapshot(&source).unwrap();
        conflict.plays.iter_mut().find(|play| play.listen_id == "listen").unwrap().started_at += 1;
        assert!(matches!(merge(&target, &catalog, conflict), Err(MergeError::Conflict(_))));

        target.guard().execute_batch(
            "CREATE TRIGGER reject_merge BEFORE INSERT ON plays WHEN NEW.listen_id = 'rejected' \
             BEGIN SELECT RAISE(ABORT, 'rejected'); END;",
        ).unwrap();
        assert!(matches!(merge(&target, &catalog, snapshot(&source).unwrap()), Err(MergeError::Failed(_))));
        assert_eq!(serde_json::to_value(snapshot(&target).unwrap()).unwrap(), before);
    }

    #[test]
    fn merge_maps_multiple_remote_track_ids_to_one_local_song() {
        let source = populated();
        let mut backup = snapshot(&source).unwrap();
        let mut local_track: Track = serde_json::from_value(serde_json::to_value(&backup.tracks[0]).unwrap()).unwrap();
        local_track.id = "local".into();
        backup.tracks.push(local_track);
        let mut second_play: Play = serde_json::from_value(serde_json::to_value(&backup.plays[0]).unwrap()).unwrap();
        second_play.listen_id = "another".into();
        second_play.track_id = "local".into();
        backup.plays.push(second_play);

        let catalog = Catalog::in_memory().unwrap();
        catalog.upsert_track(&crate::catalog::TrackRow {
            id: "local".into(),
            rel_path: "local.mp3".into(),
            title: "Title".into(),
            artist: Some("Artist".into()),
            album: Some("Album".into()),
            album_artist: Some("Artist".into()),
            year: Some(2020),
            duration_ms: 180000,
            ..crate::catalog::TrackRow::default()
        }).unwrap();
        let target = Analytics::in_memory();
        merge(&target, &catalog, backup).unwrap();
        let record = snapshot(&target).unwrap();
        assert_eq!(record.tracks.len(), 1);
        assert!(record.plays.iter().all(|play| play.track_id == "local"));
    }

    #[test]
    fn merge_rematches_existing_listens_when_the_song_is_added_to_the_library() {
        let source = populated();
        let catalog = Catalog::in_memory().unwrap();
        let target = Analytics::in_memory();
        merge(&target, &catalog, snapshot(&source).unwrap()).unwrap();
        catalog.upsert_track(&crate::catalog::TrackRow {
            id: "local".into(),
            rel_path: "local.mp3".into(),
            title: "Title".into(),
            artist: Some("Artist".into()),
            album: Some("Album".into()),
            album_artist: Some("Artist".into()),
            year: Some(2020),
            duration_ms: 180000,
            ..crate::catalog::TrackRow::default()
        }).unwrap();

        let result = merge(&target, &catalog, snapshot(&source).unwrap()).unwrap();
        assert_eq!((result.inserted_plays, result.updated_plays), (0, 1));
        assert_eq!(target.play_counts().unwrap().get("local"), Some(&1));
        assert_eq!(merge(&target, &catalog, snapshot(&source).unwrap()).unwrap().updated_plays, 0);
    }

    #[test]
    fn history_pages_keep_tied_timestamps_and_missing_tracks() {
        let analytics = populated();
        analytics.guard().execute_batch("
            INSERT INTO plays (listen_id, track_id, started_at, ms_played) VALUES ('earlier', 'song', 999, 1000);
            INSERT INTO plays (listen_id, track_id, started_at, ms_played) VALUES ('other', 'missing', 1000, 2000);
            INSERT INTO plays (listen_id, track_id, started_at, ms_played) VALUES ('later', 'song', 2000, 3000);
        ").unwrap();

        let first = history(&analytics, 1000, 2000, None, 1).unwrap();
        assert_eq!(first.items.len(), 1);
        assert_eq!(first.items[0].play.listen_id, "listen");
        assert_eq!(
            first.items[0].track.as_ref().unwrap().title.as_deref(),
            Some("Title")
        );
        let response = serde_json::to_value(&first).unwrap();
        assert_eq!(response["items"][0]["play"]["listen_id"], "listen");
        assert_eq!(response["items"][0]["track"]["id"], "song");
        assert_eq!(response["nextCursor"]["listenId"], "listen");
        assert_eq!(response["nextCursor"]["startedAt"], 1000);
        let cursor = first.next_cursor.unwrap();
        assert_eq!(cursor.started_at, 1000);
        assert_eq!(cursor.listen_id, "listen");

        let second = history(&analytics, 1000, 2000, Some(&cursor), 1).unwrap();
        assert_eq!(second.items.len(), 1);
        assert_eq!(second.items[0].play.listen_id, "other");
        assert!(second.items[0].track.is_none());
        assert!(second.next_cursor.is_none());
    }

    #[test]
    fn snapshots_and_history_reflect_updated_and_removed_listens() {
        let analytics = populated();
        analytics
            .guard()
            .execute(
                "UPDATE plays SET reason = 'open', completed = 0 WHERE listen_id = 'listen'",
                [],
            )
            .unwrap();
        let open = history(&analytics, 0, 2000, None, 10).unwrap();
        assert_eq!(open.items[0].play.reason, "open");

        analytics
            .record_play(&crate::analytics::PlayRecord {
                listen_id: "listen".into(),
                track_id: "song".into(),
                started_at: 1000,
                ended_at: Some(181000),
                ms_played: 180000,
                duration_ms: 180000,
                completed: true,
                reason: "ended".into(),
                source_id: None,
                source_name: None,
                source_kind: None,
                shuffle: false,
                repeat: None,
            })
            .unwrap();
        let updated = history(&analytics, 0, 2000, None, 10).unwrap();
        assert_eq!(updated.items[0].play.ms_played, 180000);
        assert!(updated.items[0].play.completed);
        let export = serde_json::to_value(snapshot(&analytics).unwrap()).unwrap();
        assert_eq!(export["format"], "wave-analytics");
        assert_eq!(export["version"], 1);
        assert_eq!(export["plays"][0]["listen_id"], "listen");
        assert_eq!(export["plays"][0]["ms_played"], 180000);
        assert_eq!(export["events"].as_array().unwrap().len(), 1);

        analytics.clear().unwrap();
        let empty = snapshot(&analytics).unwrap();
        assert!(empty.plays.is_empty());
        assert!(empty.tracks.is_empty());
        assert!(empty.sessions.is_empty());
        assert!(empty.events.is_empty());
    }

    #[test]
    fn a_failed_clear_does_not_leave_a_partial_snapshot() {
        let analytics = populated();
        analytics
            .guard()
            .execute_batch(
                "CREATE TRIGGER reject_event_deletion BEFORE DELETE ON events \
                 BEGIN SELECT RAISE(ABORT, 'rejected'); END;",
            )
            .unwrap();
        let before = serde_json::to_value(snapshot(&analytics).unwrap()).unwrap();
        assert!(analytics.clear().is_err());
        assert_eq!(
            serde_json::to_value(snapshot(&analytics).unwrap()).unwrap(),
            before
        );
    }

    #[cfg(desktop)]
    #[test]
    fn concurrent_exports_keep_sessions_and_plays_consistent() {
        use std::sync::{Arc, Barrier};

        let dir = std::env::temp_dir().join(format!("wave-export-{}", crate::identity::new_id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("analytics.db");
        populated().guard().execute("VACUUM INTO ?1", params![path.to_string_lossy()]).unwrap();
        let reader = Analytics::open_shared(&dir).unwrap();
        let writer = Analytics::open_shared(&dir).unwrap();
        writer.guard().query_row("PRAGMA journal_mode = WAL", [], |_| Ok(())).unwrap();

        let barrier = Arc::new(Barrier::new(2));
        let start = barrier.clone();
        let thread = std::thread::spawn(move || {
            start.wait();
            for index in 0..100 {
                let mut conn = writer.guard();
                let tx = conn.transaction().unwrap();
                let track_id = format!("track-{index}");
                tx.execute("INSERT INTO tracks (track_id) VALUES (?1)", params![track_id]).unwrap();
                tx.execute(
                    "INSERT INTO plays (listen_id, track_id, started_at, ms_played, session_id) VALUES (?1, ?2, ?3, 1000, 7)",
                    params![format!("concurrent-{index}"), track_id, 70_000 + index],
                ).unwrap();
                tx.execute("UPDATE sessions SET plays = plays + 1, ms_played = ms_played + 1000 WHERE id = 7", []).unwrap();
                tx.commit().unwrap();
                std::thread::yield_now();
            }
        });
        barrier.wait();
        for _ in 0..100 {
            let backup = snapshot(&reader).unwrap();
            assert_eq!(backup.sessions[0].plays, backup.plays.len() as i64);
            assert_eq!(backup.sessions[0].ms_played, backup.plays.iter().map(|play| play.ms_played).sum::<i64>());
            let window = snapshot_window(&reader, 0, 1_000_000).unwrap();
            assert_eq!(window.sessions[0].plays, window.plays.len() as i64);
            assert_eq!(window.sessions[0].ms_played, window.plays.iter().map(|play| play.ms_played).sum::<i64>());
            let tracks: HashSet<_> = window.tracks.iter().map(|track| track.id.as_str()).collect();
            assert!(window.plays.iter().all(|play| tracks.contains(play.track_id.as_str())));
            std::thread::yield_now();
        }
        thread.join().unwrap();
        drop(reader);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_imports_leave_the_existing_record_untouched() {
        let target = populated();
        let before = serde_json::to_value(snapshot(&target).unwrap()).unwrap();
        let mut invalid = before.clone();
        invalid["version"] = 2.into();
        let catalog = Catalog::in_memory().unwrap();
        assert!(restore(&target, &catalog, &serde_json::to_vec(&invalid).unwrap()).is_err());
        assert!(restore(&target, &catalog, b"not json").is_err());
        invalid = before.clone();
        invalid["plays"][0]["session_id"] = 999.into();
        assert!(restore(&target, &catalog, &serde_json::to_vec(&invalid).unwrap()).is_err());
        invalid = before.clone();
        let duplicate = invalid["events"][0].clone();
        invalid["events"].as_array_mut().unwrap().push(duplicate);
        assert!(restore(&target, &catalog, &serde_json::to_vec(&invalid).unwrap()).is_err());
        assert_eq!(
            serde_json::to_value(snapshot(&target).unwrap()).unwrap(),
            before
        );
    }

    #[test]
    fn matches_history_to_a_single_library_track_without_guessing_ambiguous_matches() {
        let source = populated();
        let bytes = serde_json::to_vec(&snapshot(&source).unwrap()).unwrap();
        let catalog = Catalog::in_memory().unwrap();
        let row = |id: &str| crate::catalog::TrackRow {
            id: id.into(),
            rel_path: format!("{id}.mp3"),
            title: "Title".into(),
            artist: Some("Artist".into()),
            album: Some("Album".into()),
            album_artist: Some("Artist".into()),
            year: Some(2020),
            duration_ms: 180000,
            ..crate::catalog::TrackRow::default()
        };
        catalog.upsert_track(&row("new")).unwrap();
        let target = Analytics::in_memory();
        restore(&target, &catalog, &bytes).unwrap();
        let backup = snapshot(&target).unwrap();
        assert_eq!(backup.tracks[0].id, "new");
        assert_eq!(backup.plays[0].track_id, "new");
        assert_eq!(backup.events[0].track_id.as_deref(), Some("new"));

        catalog.upsert_track(&row("another")).unwrap();
        restore(&target, &catalog, &bytes).unwrap();
        let backup = snapshot(&target).unwrap();
        assert_eq!(backup.tracks[0].id, "song");
        assert_eq!(backup.plays[0].track_id, "song");
    }
}

#[tauri::command]
pub async fn import_analytics(app: AppHandle, path: String) -> Result<(), String> {
    let work = crate::profiles::Work::start();
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let bytes = transfer::read_bytes(&app, &path)?;
        restore(&app.state::<Analytics>(), &app.state::<Catalog>(), &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}
