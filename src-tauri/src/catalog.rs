use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
#[cfg(desktop)]
use rusqlite::OpenFlags;

use crate::identity;
use crate::library::CONFIG_DIR;
use crate::state::{PendingTrack, Playlist, GENERATED_KIND};

pub const CATALOG_FILE: &str = "library.db";

const SCHEMA_VERSION: i64 = 6;

pub const LAYOUT_VERSION_KEY: &str = "layout_version";
pub const LAYOUT_VERSION: &str = "2";

const TRACK_COLUMNS: &str = "id, rel_path, original_name, bytes, modified_ms, content_hash, \
     title, artist, album, album_artist, track_no, disc_no, year, genre, duration_ms, codec, \
     bitrate, sample_rate, has_embedded_art, cover_path, lyrics_path, lufs, peak, \
     loudness_bytes, missing, added_at, updated_at, \
     (SELECT value FROM meta WHERE key = 'youtube:' || tracks.id), \
     (SELECT value FROM meta WHERE key = 'editor-cuts:' || tracks.id), \
     (SELECT value FROM meta WHERE key = 'tidal:' || tracks.id), \
     (SELECT value FROM meta WHERE key = 'download-source:' || tracks.id)";

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS tracks (
  id               TEXT PRIMARY KEY,
  rel_path         TEXT NOT NULL,
  original_name    TEXT NOT NULL DEFAULT '',
  bytes            INTEGER NOT NULL DEFAULT 0,
  modified_ms      INTEGER NOT NULL DEFAULT 0,
  content_hash     TEXT,
  title            TEXT NOT NULL DEFAULT '',
  artist           TEXT,
  album            TEXT,
  album_artist     TEXT,
  track_no         INTEGER,
  disc_no          INTEGER,
  year             INTEGER,
  genre            TEXT,
  duration_ms      INTEGER NOT NULL DEFAULT 0,
  codec            TEXT NOT NULL DEFAULT '',
  bitrate          INTEGER,
  sample_rate      INTEGER,
  has_embedded_art INTEGER NOT NULL DEFAULT 0,
  cover_path       TEXT,
  lyrics_path      TEXT,
  lufs             REAL,
  peak             REAL,
  loudness_bytes   INTEGER,
  missing          INTEGER NOT NULL DEFAULT 0,
  added_at         INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS tracks_rel_path ON tracks (rel_path);
CREATE INDEX IF NOT EXISTS tracks_content_hash ON tracks (content_hash);
CREATE TABLE IF NOT EXISTS playlists (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'custom',
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id TEXT NOT NULL REFERENCES playlists (id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL,
  position    INTEGER NOT NULL,
  PRIMARY KEY (playlist_id, position)
);
CREATE INDEX IF NOT EXISTS playlist_tracks_track ON playlist_tracks (track_id);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"#;

const PENDING_TABLE: &str = r#"
CREATE TABLE IF NOT EXISTS pending_tracks (
  id           TEXT PRIMARY KEY,
  playlist_id  TEXT NOT NULL REFERENCES playlists (id) ON DELETE CASCADE,
  title        TEXT NOT NULL DEFAULT '',
  artists      TEXT NOT NULL DEFAULT '',
  album        TEXT NOT NULL DEFAULT '',
  album_artist TEXT NOT NULL DEFAULT '',
  genres       TEXT NOT NULL DEFAULT '',
  isrc         TEXT NOT NULL DEFAULT '',
  cover_url    TEXT,
  cover_path   TEXT,
  release_date TEXT NOT NULL DEFAULT '',
  track_number INTEGER,
  disc_number  INTEGER,
  source       TEXT NOT NULL DEFAULT '',
  source_id    TEXT NOT NULL DEFAULT '',
  added_at     INTEGER NOT NULL DEFAULT 0,
  duration_ms  INTEGER,
  synced_lyrics TEXT
);
CREATE INDEX IF NOT EXISTS pending_tracks_playlist ON pending_tracks (playlist_id);
"#;

const PENDING_COLUMNS: &str = "id, title, artists, album, album_artist, genres, isrc, cover_url, \
     cover_path, release_date, track_number, disc_number, source, source_id, duration_ms, synced_lyrics";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioCut {
    pub start_ms: u64,
    pub end_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EditorLyric {
    pub id: u64,
    pub time_ms: Option<u64>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemovedLyric {
    pub line: EditorLyric,
    pub source_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EditorCut {
    pub start_ms: u64,
    pub end_ms: u64,
    pub ranges: Vec<AudioCut>,
    pub lyric_ranges: Vec<AudioCut>,
    pub with_lyrics: bool,
    pub removed_lyrics: Vec<RemovedLyric>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EditorCutRecord {
    pub version: u32,
    pub source_hash: String,
    pub cuts: Vec<EditorCut>,
    pub saved_lyric_ids: Vec<u64>,
    pub lyrics_snapshot: Option<String>,
}

impl EditorCutRecord {
    pub fn audio_cuts(&self, duration_ms: u64) -> Result<Vec<AudioCut>, String> {
        if self.version != 1 {
            return Err("This song's cut record uses an unsupported version.".to_string());
        }
        let mut ranges: Vec<AudioCut> = self.cuts.iter().flat_map(|cut| cut.ranges.iter().cloned()).collect();
        ranges.sort_by_key(|cut| cut.start_ms);
        if ranges.len() > 100 || self.cuts.iter().any(|cut| cut.start_ms >= cut.end_ms || cut.ranges.is_empty()) {
            return Err("The song's cut record is invalid.".to_string());
        }
        let mut end = 0;
        let mut removed = 0;
        for cut in &ranges {
            if cut.start_ms < end || cut.start_ms >= cut.end_ms || cut.end_ms > duration_ms {
                return Err("Cut ranges must be within the audio and must not overlap.".to_string());
            }
            end = cut.end_ms;
            removed += cut.end_ms - cut.start_ms;
        }
        if !ranges.is_empty() && removed >= duration_ms {
            return Err("The cuts cannot remove the entire song.".to_string());
        }
        let mut lyric_ranges: Vec<_> = self.cuts.iter().flat_map(|cut| cut.lyric_ranges.iter()).collect();
        lyric_ranges.sort_by_key(|cut| cut.start_ms);
        let mut lyric_end = 0;
        for range in lyric_ranges {
            if range.start_ms < lyric_end || range.start_ms >= range.end_ms || range.end_ms > duration_ms {
                return Err("The song's lyric cut record is invalid.".to_string());
            }
            lyric_end = range.end_ms;
        }
        let mut lyric_ids = HashSet::new();
        if self.saved_lyric_ids.iter().chain(self.cuts.iter().flat_map(|cut|
            cut.removed_lyrics.iter().map(|removed| &removed.line.id)))
            .any(|id| !lyric_ids.insert(*id))
            || self.cuts.iter().any(|cut| !cut.with_lyrics && (!cut.lyric_ranges.is_empty() || !cut.removed_lyrics.is_empty()))
        {
            return Err("The song's lyric cut record is invalid.".to_string());
        }
        Ok(ranges)
    }
}

#[derive(Debug, Clone, Default)]
pub struct TrackRow {
    pub id: String,
    /// The audio file, relative to the library root.
    pub rel_path: String,
    /// The name the file arrived under. Never used to identify anything.
    pub original_name: String,
    pub bytes: u64,
    pub modified_ms: i64,
    pub content_hash: Option<String>,
    pub title: String,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub track_no: Option<u32>,
    pub disc_no: Option<u32>,
    pub year: Option<u16>,
    pub genre: Option<String>,
    pub duration_ms: u64,
    pub codec: String,
    pub bitrate: Option<u32>,
    pub sample_rate: Option<u32>,
    pub has_embedded_art: bool,
    pub cover_path: Option<String>,
    pub lyrics_path: Option<String>,
    pub lufs: Option<f32>,
    pub peak: Option<f32>,
    /// The size the loudness reading was taken from.
    pub loudness_bytes: Option<u64>,
    /// Set when the audio is not where the row expects it. The row stays, so
    /// likes, playlists and history survive a file being moved away.
    pub missing: bool,
    pub added_at: i64,
    pub updated_at: i64,
    pub youtube_id: Option<String>,
    pub editor_cuts: Option<EditorCutRecord>,
    pub tidal_id: Option<String>,
    pub download_source: Option<String>,
}

pub struct Catalog {
    root: std::sync::RwLock<PathBuf>,
    path: std::sync::RwLock<PathBuf>,
    connection: Mutex<Connection>,
    library_operation: Mutex<()>,
}

impl Catalog {
    pub fn open(root: &Path) -> Result<Self, String> {
        let dir = root.join(CONFIG_DIR);
        std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
        let path = dir.join(CATALOG_FILE);

        let connection = Connection::open(&path)
            .map_err(|e| format!("could not open {}: {e}", path.display()))?;
        connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| format!("could not prepare {}: {e}", path.display()))?;

        let catalog = Self {
            root: std::sync::RwLock::new(root.to_path_buf()),
            path: std::sync::RwLock::new(path),
            connection: Mutex::new(connection),
            library_operation: Mutex::new(()),
        };
        catalog.create_schema()?;
        Ok(catalog)
    }

    /// Opens an installed app's catalog without creating or migrating it.
    #[cfg(desktop)]
    pub fn open_shared(root: &Path) -> Result<Self, String> {
        let path = root.join(CONFIG_DIR).join(CATALOG_FILE);
        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ).map_err(|e| format!("could not open {}: {e}", path.display()))?;

        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| format!("could not read the shared catalog version: {e}"))?;
        if version != SCHEMA_VERSION {
            return Err(format!(
                "the installed catalog version is {version}, but this build needs {SCHEMA_VERSION}; use an isolated library until the versions match"
            ));
        }
        let layout: Option<String> = connection
            .query_row("SELECT value FROM meta WHERE key = ?1", params![LAYOUT_VERSION_KEY], |row| row.get(0))
            .optional()
            .map_err(|e| format!("could not read the shared library layout: {e}"))?;
        if layout.as_deref() != Some(LAYOUT_VERSION) {
            return Err("the installed library needs an upgrade; use an isolated library until the installed app has upgraded it".to_string());
        }
        connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| format!("could not prepare {}: {e}", path.display()))?;

        Ok(Self {
            root: std::sync::RwLock::new(root.to_path_buf()),
            path: std::sync::RwLock::new(path),
            connection: Mutex::new(connection),
            library_operation: Mutex::new(()),
        })
    }

    pub fn reorder_playlist(&self, id: &str, entries: &[String]) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        let present = present_ids(&transaction)?;
        let mut pending = HashSet::new();
        {
            let mut statement = transaction
                .prepare("SELECT id FROM pending_tracks WHERE playlist_id = ?1")
                .map_err(|e| format!("could not read the waiting songs: {e}"))?;
            let rows = statement
                .query_map(params![id], |row| row.get::<_, String>(0))
                .map_err(|e| format!("could not read the waiting songs: {e}"))?;
            for row in rows {
                pending.insert(row.map_err(|e| format!("could not read a waiting song: {e}"))?);
            }
        }
        let mut stored = Vec::new();
        {
            let mut statement = transaction
                .prepare("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position")
                .map_err(|e| format!("could not read the playlist: {e}"))?;
            let rows = statement
                .query_map(params![id], |row| row.get::<_, String>(0))
                .map_err(|e| format!("could not read the playlist: {e}"))?;
            for row in rows {
                stored.push(row.map_err(|e| format!("could not read a playlist entry: {e}"))?);
            }
        }
        let visible = |entry: &String| present.contains(entry) || pending.contains(entry);
        let mut counts = HashMap::new();
        for entry in stored.iter().filter(|entry| visible(entry)) {
            *counts.entry(entry.as_str()).or_insert(0usize) += 1;
        }
        for entry in entries {
            match counts.get_mut(entry.as_str()) {
                Some(count) if *count > 0 => *count -= 1,
                _ => return Err("the playlist changed; refresh it and try again".to_string()),
            }
        }
        if counts.values().any(|count| *count != 0) {
            return Err("the playlist changed; refresh it and try again".to_string());
        }
        let mut reordered = entries.iter();
        for entry in &mut stored {
            if visible(entry) {
                *entry = reordered.next().expect("visible entries were checked").clone();
            }
        }
        write_entries(&transaction, id, &stored)?;
        transaction
            .execute(
                "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
                params![id, identity::now_ms()],
            )
            .map_err(|e| format!("could not stamp the playlist: {e}"))?;
        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn save_song_edit(
        &self,
        row: &TrackRow,
        replace_audio: bool,
        cuts: Option<Option<&EditorCutRecord>>,
    ) -> Result<(), String> {
        if let Some(Some(cuts)) = cuts {
            if row.content_hash.as_deref() != Some(cuts.source_hash.as_str()) {
                return Err("The cut record belongs to different audio.".to_string());
            }
            cuts.audio_cuts(row.duration_ms)?;
        }
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        write_row(&transaction, row)?;
        if replace_audio {
            transaction.execute(
                "UPDATE tracks SET lufs = NULL, peak = NULL, loudness_bytes = NULL WHERE id = ?1",
                params![row.id],
            ).map_err(|e| format!("could not clear the old loudness reading: {e}"))?;
            transaction.execute(
                "INSERT INTO meta (key, value) VALUES ('edited-audio:' || ?1, '1') \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![row.id],
            ).map_err(|e| format!("could not record the audio edit: {e}"))?;
        }
        if let Some(cuts) = cuts {
            write_editor_cuts(&transaction, &row.id, cuts)?;
        }
        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self, String> {
        let connection =
            Connection::open_in_memory().map_err(|e| format!("could not open a catalog: {e}"))?;
        connection
            .execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| format!("could not prepare a catalog: {e}"))?;

        let catalog = Self {
            root: std::sync::RwLock::new(PathBuf::new()),
            path: std::sync::RwLock::new(PathBuf::new()),
            connection: Mutex::new(connection),
            library_operation: Mutex::new(()),
        };
        catalog.create_schema()?;
        Ok(catalog)
    }

    fn create_schema(&self) -> Result<(), String> {
        let connection = self.guard();
        let found: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(|e| format!("could not read the catalog version: {e}"))?;

        if found == 0 {
            connection
                .execute_batch(&format!("{SCHEMA}{PENDING_TABLE}"))
                .map_err(|e| format!("could not create the catalog: {e}"))?;
        } else if found < SCHEMA_VERSION {
            if !has_column(&connection, "playlists", "kind") {
                connection
                    .execute_batch(
                        "ALTER TABLE playlists ADD COLUMN kind TEXT NOT NULL DEFAULT 'custom'",
                    )
                    .map_err(|e| format!("could not add the playlist kind: {e}"))?;
            }
            connection
                .execute_batch(PENDING_TABLE)
                .map_err(|e| format!("could not add the waiting songs: {e}"))?;
            if !has_column(&connection, "pending_tracks", "cover_path") {
                connection
                    .execute_batch("ALTER TABLE pending_tracks ADD COLUMN cover_path TEXT")
                    .map_err(|e| format!("could not add the waiting covers: {e}"))?;
            }
            if !has_column(&connection, "pending_tracks", "duration_ms") {
                connection
                    .execute_batch("ALTER TABLE pending_tracks ADD COLUMN duration_ms INTEGER")
                    .map_err(|e| format!("could not add the waiting lengths: {e}"))?;
            }
            if !has_column(&connection, "pending_tracks", "synced_lyrics") {
                connection
                    .execute_batch("ALTER TABLE pending_tracks ADD COLUMN synced_lyrics TEXT")
                    .map_err(|e| format!("could not add the waiting lyrics: {e}"))?;
            }
        }

        create_fold_indexes(&connection)?;

        if found < SCHEMA_VERSION {
            return stamp(&connection);
        }
        Ok(())
    }

    fn guard(&self) -> MutexGuard<'_, Connection> {
        // A poisoned lock only means another command panicked mid-write.
        self.connection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn root(&self) -> PathBuf {
        self.root.read().unwrap_or_else(|error| error.into_inner()).clone()
    }

    pub fn replace(&self, next: Self) {
        let mut connection = self.guard();
        let mut root = self.root.write().unwrap_or_else(|error| error.into_inner());
        let mut path = self.path.write().unwrap_or_else(|error| error.into_inner());
        *connection = next.connection.into_inner().unwrap_or_else(|error| error.into_inner());
        *root = next.root.into_inner().unwrap_or_else(|error| error.into_inner());
        *path = next.path.into_inner().unwrap_or_else(|error| error.into_inner());
    }

    pub fn file_size(&self) -> u64 {
        let path = self.path.read().unwrap_or_else(|error| error.into_inner());
        std::fs::metadata(&*path).map(|meta| meta.len()).unwrap_or(0)
    }

    pub fn meta(&self, key: &str) -> Option<String> {
        self.guard()
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |row| {
                row.get(0)
            })
            .optional()
            .ok()
            .flatten()
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        self.guard()
            .execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .map(|_| ())
            .map_err(|e| format!("could not record {key}: {e}"))
    }

    pub fn library_source_checks(&self) -> Result<HashMap<String, String>, String> {
        let connection = self.guard();
        let mut statement = connection.prepare(
            "SELECT substr(key, 22), value FROM meta WHERE key GLOB 'library-source-check:*'",
        ).map_err(|e| format!("could not read library update checks: {e}"))?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| format!("could not read library update checks: {e}"))?;
        rows.collect::<rusqlite::Result<HashMap<_, _>>>()
            .map_err(|e| format!("could not read library update checks: {e}"))
    }

    pub fn clear_library_source_checks(&self) -> Result<(), String> {
        self.guard().execute("DELETE FROM meta WHERE key GLOB 'library-source-check:*'", [])
            .map(|_| ())
            .map_err(|e| format!("could not reset library update checks: {e}"))
    }

    pub fn editor_cuts(&self, id: &str) -> Result<Option<EditorCutRecord>, String> {
        Ok(self.track(id)?.and_then(|row| row.editor_cuts))
    }

    pub fn set_editor_cuts(&self, id: &str, cuts: Option<&EditorCutRecord>) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection.transaction().map_err(|e| format!("could not start a catalog write: {e}"))?;
        let row = transaction.query_row(
            &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE id = ?1"),
            params![id], read_track,
        ).optional().map_err(|e| format!("could not read the song: {e}"))?
            .ok_or_else(|| "That song is no longer in the library.".to_string())?;
        if let Some(cuts) = cuts {
            if row.content_hash.as_deref() != Some(cuts.source_hash.as_str()) {
                return Err("The cut record belongs to different audio.".to_string());
            }
            cuts.audio_cuts(row.duration_ms)?;
        }
        write_editor_cuts(&transaction, id, cuts)?;
        transaction.commit().map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn set_youtube_id(&self, id: &str, video_id: &str) -> Result<(), String> {
        let video_id = crate::youtube::video_id(video_id).ok_or("Invalid YouTube video ID.")?;
        self.guard().execute(
            "INSERT OR IGNORE INTO meta (key, value) \
             SELECT 'youtube:' || id, ?2 FROM tracks WHERE id = ?1",
            params![id, video_id],
        ).map(|_| ()).map_err(|e| format!("could not save the YouTube source: {e}"))
    }

    pub fn set_tidal_id(&self, id: &str, tidal_id: &str) -> Result<(), String> {
        if tidal_id.is_empty() || !tidal_id.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err("Invalid Tidal track ID.".to_string());
        }
        self.guard().execute(
            "INSERT OR IGNORE INTO meta (key, value) \
             SELECT 'tidal:' || id, ?2 FROM tracks WHERE id = ?1",
            params![id, tidal_id],
        ).map(|_| ()).map_err(|e| format!("could not save the Tidal source: {e}"))
    }

    pub fn set_download_source(&self, id: &str, source: &str) -> Result<(), String> {
        if !matches!(source, "tidal" | "youtube" | "unknown") {
            return Err("Invalid download source.".to_string());
        }
        self.guard().execute(
            "INSERT OR IGNORE INTO meta (key, value) \
             SELECT 'download-source:' || id, ?2 FROM tracks WHERE id = ?1",
            params![id, source],
        ).map(|_| ()).map_err(|e| format!("could not save the download source: {e}"))
    }

    pub fn preserve_unknown_source(&self, id: &str) -> Result<(), String> {
        self.guard().execute(
            "INSERT OR IGNORE INTO meta (key, value) \
             SELECT 'download-source:' || id, 'unknown' FROM tracks WHERE id = ?1 \
             AND NOT EXISTS (SELECT 1 FROM meta WHERE key IN ('youtube:' || ?1, 'tidal:' || ?1))",
            params![id],
        ).map(|_| ()).map_err(|e| format!("could not preserve the download source: {e}"))
    }

    pub fn tracks(&self) -> Result<Vec<TrackRow>, String> {
        self.query_tracks(
            &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE missing = 0"),
            params![],
        )
    }

    /// How many songs the library holds, without reading any of them.
    pub fn present_count(&self) -> Result<usize, String> {
        self.guard()
            .query_row("SELECT COUNT(*) FROM tracks WHERE missing = 0", [], |row| {
                row.get::<_, i64>(0)
            })
            .map(|count| count.max(0) as usize)
            .map_err(|e| format!("could not read the catalog: {e}"))
    }

    /// One page of the library, in the same title order a whole listing uses,
    /// so the whole library does not have to be read to answer a page of it.
    pub fn tracks_page(&self, offset: usize, limit: usize) -> Result<Vec<TrackRow>, String> {
        // A negative limit is SQLite's own "no limit".
        let limit = i64::try_from(limit).unwrap_or(-1);
        self.query_tracks(
            &format!(
                "SELECT {TRACK_COLUMNS} FROM tracks WHERE missing = 0 \
                 ORDER BY lower(title), id LIMIT ?1 OFFSET ?2"
            ),
            params![limit, offset as i64],
        )
    }

    /// The rows for a set of ids, in a few queries rather than one each.
    pub fn tracks_by_ids(&self, ids: &[String]) -> Result<HashMap<String, TrackRow>, String> {
        let mut found = HashMap::new();
        if ids.is_empty() {
            return Ok(found);
        }

        let connection = self.guard();
        // Chunked, so a long queue does not have to fit in one statement.
        for chunk in ids.chunks(500) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let mut statement = connection
                .prepare(&format!(
                    "SELECT {TRACK_COLUMNS} FROM tracks WHERE id IN ({placeholders})"
                ))
                .map_err(|e| format!("could not read the catalog: {e}"))?;
            let rows = statement
                .query_map(params_from_iter(chunk.iter()), read_track)
                .map_err(|e| format!("could not read the catalog: {e}"))?;
            for row in rows {
                let row = row.map_err(|e| format!("could not read a catalog row: {e}"))?;
                found.insert(row.id.clone(), row);
            }
        }
        Ok(found)
    }

    /// Every row there is, the ones whose audio is gone included, keyed by id.
    /// A scan reads this once instead of a query per song directory.
    pub fn rows_by_id(&self) -> Result<HashMap<String, TrackRow>, String> {
        Ok(self
            .query_tracks(&format!("SELECT {TRACK_COLUMNS} FROM tracks"), params![])?
            .into_iter()
            .map(|row| (row.id.clone(), row))
            .collect())
    }

    pub fn track(&self, id: &str) -> Result<Option<TrackRow>, String> {
        Ok(self
            .query_tracks(
                &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE id = ?1"),
                params![id],
            )?
            .into_iter()
            .next())
    }

    /// The row holding this audio, preferring one whose file is still there.
    pub fn find_by_hash(&self, hash: &str) -> Result<Option<TrackRow>, String> {
        Ok(self
            .query_tracks(
                &format!(
                    "SELECT {TRACK_COLUMNS} FROM tracks WHERE content_hash = ?1 \
                     ORDER BY missing ASC, added_at ASC LIMIT 1"
                ),
                params![hash],
            )?
            .into_iter()
            .next())
    }

    /// Songs sharing these tags, which is what makes an import a near miss
    /// rather than a duplicate.
    pub fn find_by_tags(&self, title: &str, artist: &str, album: &str) -> Result<Vec<TrackRow>, String> {
        self.query_tracks(
            &format!(
                "SELECT {TRACK_COLUMNS} FROM tracks \
                 WHERE missing = 0 AND lower(trim(title)) = ?1 \
                   AND lower(trim(coalesce(artist, ''))) = ?2 \
                   AND lower(trim(coalesce(album, ''))) = ?3"
            ),
            params![fold(title), fold(artist), fold(album)],
        )
    }

    fn query_tracks(&self, sql: &str, parameters: impl rusqlite::Params) -> Result<Vec<TrackRow>, String> {
        let connection = self.guard();
        let mut statement = connection
            .prepare(sql)
            .map_err(|e| format!("could not read the catalog: {e}"))?;
        let rows = statement
            .query_map(parameters, read_track)
            .map_err(|e| format!("could not read the catalog: {e}"))?;

        let mut tracks = Vec::new();
        for row in rows {
            tracks.push(row.map_err(|e| format!("could not read a catalog row: {e}"))?);
        }
        Ok(tracks)
    }

    pub fn upsert_track(&self, row: &TrackRow) -> Result<(), String> {
        self.upsert_tracks(std::slice::from_ref(row))
    }

    pub fn upsert_edited_track(&self, row: &TrackRow, expected: &TrackRow) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        let previous = transaction.query_row(
            &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE id = ?1"),
            params![row.id], read_track,
        ).optional().map_err(|e| format!("could not read the song: {e}"))?
            .ok_or_else(|| "The song changed while its tags were being edited.".to_string())?;
        if row.id != expected.id || previous.rel_path != expected.rel_path
            || previous.bytes != expected.bytes || previous.modified_ms != expected.modified_ms
            || previous.content_hash != expected.content_hash || previous.editor_cuts != expected.editor_cuts
            || previous.lyrics_path != expected.lyrics_path || previous.missing
        {
            return Err("The song changed while its tags were being edited.".to_string());
        }
        let cuts = if let Some(mut cuts) = previous.editor_cuts {
            if previous.content_hash.as_deref() != Some(cuts.source_hash.as_str()) {
                return Err("The audio changed since its cuts were saved.".to_string());
            }
            cuts.audio_cuts(previous.duration_ms)?;
            cuts.source_hash = row.content_hash.clone()
                .ok_or_else(|| "The edited audio hash is unavailable.".to_string())?;
            cuts.audio_cuts(row.duration_ms)?;
            Some(cuts)
        } else {
            None
        };
        write_row(&transaction, row)?;
        if let Some(cuts) = &cuts {
            write_editor_cuts(&transaction, &row.id, Some(cuts))?;
        }
        transaction
            .execute(
                "UPDATE tracks SET loudness_bytes = ?2 WHERE id = ?1 AND loudness_bytes = ?3",
                params![row.id, row.bytes as i64, expected.bytes as i64],
            )
            .map_err(|e| format!("could not preserve a loudness reading: {e}"))?;
        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn upsert_tracks(&self, rows: &[TrackRow]) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        for row in rows {
            write_row(&transaction, row)?;
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    /// Brings the catalog in line with a scan: only the rows that actually
    /// changed are written, and a song the scan did not see is marked gone. A
    /// song that is still there and unchanged keeps its row untouched.
    pub fn sync_scan(
        &self,
        changed: &[TrackRow],
        seen: &[String],
        known: &[String],
    ) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        // A temp table rather than an `IN` list, so a large library does not
        // have to fit in one statement.
        transaction
            .execute_batch(
                "CREATE TEMP TABLE IF NOT EXISTS scan_seen (id TEXT PRIMARY KEY); \
                 CREATE TEMP TABLE IF NOT EXISTS scan_known (id TEXT PRIMARY KEY); \
                 DELETE FROM scan_seen; DELETE FROM scan_known;",
            )
            .map_err(|e| format!("could not prepare the scan: {e}"))?;
        {
            let mut statement = transaction
                .prepare("INSERT OR IGNORE INTO scan_seen (id) VALUES (?1)")
                .map_err(|e| format!("could not prepare the scan: {e}"))?;
            for id in seen {
                statement
                    .execute(params![id])
                    .map_err(|e| format!("could not note a scanned song: {e}"))?;
            }
        }
        {
            let mut statement = transaction
                .prepare("INSERT OR IGNORE INTO scan_known (id) VALUES (?1)")
                .map_err(|e| format!("could not prepare the scan: {e}"))?;
            for id in known {
                statement
                    .execute(params![id])
                    .map_err(|e| format!("could not note a known song: {e}"))?;
            }
        }

        transaction
            .execute(
                "UPDATE tracks SET missing = 1 WHERE missing = 0 \
                 AND id IN (SELECT id FROM scan_known) \
                 AND id NOT IN (SELECT id FROM scan_seen)",
                [],
            )
            .map_err(|e| format!("could not update the catalog: {e}"))?;

        for row in changed {
            write_row(&transaction, row)?;
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn set_cover(&self, id: &str, cover: Option<&str>) -> Result<(), String> {
        self.guard()
            .execute(
                "UPDATE tracks SET cover_path = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, cover, identity::now_ms()],
            )
            .map(|_| ())
            .map_err(|e| format!("could not link a cover: {e}"))
    }

    pub fn set_lyrics(&self, id: &str, lyrics: Option<&str>) -> Result<(), String> {
        self.guard()
            .execute(
                "UPDATE tracks SET lyrics_path = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, lyrics, identity::now_ms()],
            )
            .map(|_| ())
            .map_err(|e| format!("could not link lyrics: {e}"))
    }

    pub fn set_loudness(&self, id: &str, lufs: f32, peak: f32, bytes: u64) -> Result<(), String> {
        self.guard()
            .execute(
                "UPDATE tracks SET lufs = ?2, peak = ?3, loudness_bytes = ?4 WHERE id = ?1",
                params![id, f64::from(lufs), f64::from(peak), bytes as i64],
            )
            .map(|_| ())
            .map_err(|e| format!("could not save a loudness reading: {e}"))
    }

    pub fn set_loudness_estimate(&self, row: &TrackRow, lufs: f32, stamp: &str) -> Result<bool, String> {
        let mut connection = self.guard();
        let transaction = connection.transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        let changed = transaction
            .execute(
                "UPDATE tracks SET lufs = ?2, peak = NULL, loudness_bytes = ?3 \
                 WHERE id = ?1 AND bytes = ?3 AND modified_ms = ?4 AND rel_path = ?5 \
                 AND missing = 0 AND (loudness_bytes IS NULL OR loudness_bytes != bytes OR peak IS NULL)",
                params![row.id, f64::from(lufs), row.bytes as i64, row.modified_ms, row.rel_path],
            )
            .map_err(|e| format!("could not save a loudness estimate: {e}"))? > 0;
        if changed {
            transaction.execute(
                "INSERT INTO meta (key, value) VALUES ('loudness-estimate:' || ?1, ?2) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![row.id, stamp],
            ).map_err(|e| format!("could not record the loudness estimate: {e}"))?;
            transaction.execute(
                "DELETE FROM meta WHERE key = 'loudness-attempt:' || ?1", params![row.id],
            ).map_err(|e| format!("could not clear the loudness attempt: {e}"))?;
        }
        transaction.commit().map_err(|e| format!("could not finish a catalog write: {e}"))?;
        Ok(changed)
    }

    pub fn mark_loudness_attempt(&self, row: &TrackRow, stamp: &str) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection.transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        let changed = transaction
            .execute(
                "INSERT INTO meta (key, value) \
                 SELECT 'loudness-attempt:' || id, ?5 FROM tracks \
                 WHERE id = ?1 AND bytes = ?2 AND modified_ms = ?3 AND rel_path = ?4 AND missing = 0 \
                 AND (loudness_bytes IS NULL OR loudness_bytes != bytes OR peak IS NULL) \
                 AND (lufs IS NULL OR peak IS NOT NULL OR loudness_bytes IS NULL OR loudness_bytes != bytes \
                      OR NOT EXISTS (SELECT 1 FROM meta WHERE key = 'loudness-estimate:' || tracks.id AND value = ?5)) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![row.id, row.bytes as i64, row.modified_ms, row.rel_path, stamp],
            )
            .map_err(|e| format!("could not record the loudness attempt: {e}"))? > 0;
        if changed {
            transaction.execute(
                "UPDATE tracks SET lufs = NULL, loudness_bytes = NULL \
                 WHERE id = ?1 AND peak IS NULL",
                params![row.id],
            ).map_err(|e| format!("could not clear the old loudness estimate: {e}"))?;
        }
        transaction.commit().map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn delete_tracks(&self, ids: &[String]) -> Result<(), String> {
        if ids.is_empty() {
            return Ok(());
        }

        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        for id in ids {
            transaction
                .execute("DELETE FROM meta WHERE key IN ('youtube:' || ?1, 'tidal:' || ?1, 'download-source:' || ?1, 'edited-audio:' || ?1, 'editor-cuts:' || ?1, 'loudness-attempt:' || ?1, 'loudness-estimate:' || ?1, 'library-source-check:' || ?1)", params![id])
                .map_err(|e| format!("could not remove the song details: {e}"))?;
            transaction
                .execute("DELETE FROM playlist_tracks WHERE track_id = ?1", params![id])
                .map_err(|e| format!("could not drop a playlist entry: {e}"))?;
            transaction
                .execute("DELETE FROM tracks WHERE id = ?1", params![id])
                .map_err(|e| format!("could not drop a song: {e}"))?;
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    /// Songs present, and rows waiting for their audio to come back.
    pub fn counts(&self) -> (usize, usize) {
        let connection = self.guard();
        let present: i64 = connection
            .query_row("SELECT COUNT(*) FROM tracks WHERE missing = 0", [], |row| row.get(0))
            .unwrap_or(0);
        let missing: i64 = connection
            .query_row("SELECT COUNT(*) FROM tracks WHERE missing = 1", [], |row| row.get(0))
            .unwrap_or(0);
        (present as usize, missing as usize)
    }

    pub fn playlists(&self) -> Result<Vec<Playlist>, String> {
        let connection = self.guard();

        let mut rows: Vec<(String, String, String, i64)> = Vec::new();
        {
            let mut statement = connection
                .prepare("SELECT id, name, kind, created_at FROM playlists")
                .map_err(|e| format!("could not read the playlists: {e}"))?;
            let found = statement
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .map_err(|e| format!("could not read the playlists: {e}"))?;
            for row in found {
                rows.push(row.map_err(|e| format!("could not read a playlist: {e}"))?);
            }
        }

        let mut contents: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut statement = connection
                .prepare(
                    "SELECT playlist_id, track_id FROM playlist_tracks \
                     ORDER BY playlist_id, position",
                )
                .map_err(|e| format!("could not read the playlists: {e}"))?;
            let found = statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|e| format!("could not read the playlists: {e}"))?;
            for row in found {
                let (playlist_id, entry) =
                    row.map_err(|e| format!("could not read a playlist entry: {e}"))?;
                contents.entry(playlist_id).or_default().push(entry);
            }
        }

        let present = present_ids(&connection)?;

        let mut waiting: HashMap<String, PendingTrack> = HashMap::new();
        {
            let mut statement = connection
                .prepare(&format!("SELECT {PENDING_COLUMNS} FROM pending_tracks"))
                .map_err(|e| format!("could not read the waiting songs: {e}"))?;
            let found = statement
                .query_map([], read_pending)
                .map_err(|e| format!("could not read the waiting songs: {e}"))?;
            for row in found {
                let track = row.map_err(|e| format!("could not read a waiting song: {e}"))?;
                waiting.insert(track.id.clone(), track);
            }
        }

        let mut playlists: Vec<Playlist> = rows
            .into_iter()
            .map(|(id, name, kind, created_at)| {
                let mut entries = Vec::new();
                let mut track_ids = Vec::new();
                let mut pending = Vec::new();

                for entry in contents.remove(&id).unwrap_or_default() {
                    if let Some(track) = waiting.get(&entry) {
                        entries.push(entry);
                        let mut track = track.clone();
                        track.cover_path = absolute(&self.root(), track.cover_path.as_deref());
                        pending.push(track);
                    } else if present.contains(&entry) {
                        entries.push(entry.clone());
                        track_ids.push(entry);
                    }
                }

                Playlist {
                    id,
                    name,
                    track_ids,
                    created_at: created_at.max(0) as u64,
                    kind,
                    entries,
                    pending,
                }
            })
            .collect();

        playlists.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        Ok(playlists)
    }

    /// Names are not identities any more, but two playlists nobody can tell
    /// apart are still worth refusing.
    pub fn playlist_name_taken(&self, name: &str, except: Option<&str>) -> bool {
        self.guard()
            .query_row(
                "SELECT id FROM playlists WHERE lower(trim(name)) = ?1",
                params![fold(name)],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .is_some_and(|found| Some(found.as_str()) != except)
    }

    pub fn create_playlist(&self, name: &str) -> Result<String, String> {
        let id = identity::new_id();
        let now = identity::now_ms();
        self.guard()
            .execute(
                "INSERT INTO playlists (id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
                params![id, name, now],
            )
            .map_err(|e| format!("could not create the playlist: {e}"))?;
        Ok(id)
    }

    pub fn resolve_imported_pending(
        &self,
        playlist_id: &str,
        matches: &[(String, String)],
    ) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        for (pending_id, track_id) in matches {
            let changed = transaction.execute(
                "UPDATE playlist_tracks SET track_id = ?3 WHERE playlist_id = ?1 AND track_id = ?2 \
                 AND EXISTS (SELECT 1 FROM pending_tracks WHERE playlist_id = ?1 AND id = ?2 AND source IN ('wavelist', 'wavelist-tidal')) \
                 AND EXISTS (SELECT 1 FROM tracks WHERE id = ?3 AND missing = 0)",
                params![playlist_id, pending_id, track_id],
            ).map_err(|e| format!("could not resolve a playlist entry: {e}"))?;
            if changed > 0 {
                transaction.execute(
                    "DELETE FROM pending_tracks WHERE playlist_id = ?1 AND id = ?2 AND source IN ('wavelist', 'wavelist-tidal')",
                    params![playlist_id, pending_id],
                ).map_err(|e| format!("could not remove a waiting song: {e}"))?;
            }
        }
        transaction.commit().map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn rename_playlist(&self, id: &str, name: &str) -> Result<(), String> {
        let changed = self
            .guard()
            .execute(
                "UPDATE playlists SET name = ?2, updated_at = ?3 WHERE id = ?1",
                params![id, name, identity::now_ms()],
            )
            .map_err(|e| format!("could not rename the playlist: {e}"))?;

        if changed == 0 {
            return Err("that playlist is gone".to_string());
        }
        Ok(())
    }

    pub fn delete_playlist(&self, id: &str) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection.transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        transaction.execute("DELETE FROM playlists WHERE id = ?1", params![id])
            .map_err(|e| format!("could not delete the playlist: {e}"))?;
        transaction.execute("DELETE FROM meta WHERE key = 'playlist-source:' || ?1", params![id])
            .map_err(|e| format!("could not remove the playlist source: {e}"))?;
        transaction.commit().map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    /// The songs a playlist holds, including any the library no longer has.
    /// Only the editing commands use this; readers get the filtered list.
    pub fn playlist_entries(&self, id: &str) -> Result<Vec<String>, String> {
        let connection = self.guard();
        let mut statement = connection
            .prepare("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position")
            .map_err(|e| format!("could not read the playlist: {e}"))?;
        let rows = statement
            .query_map(params![id], |row| row.get::<_, String>(0))
            .map_err(|e| format!("could not read the playlist: {e}"))?;

        let mut tracks = Vec::new();
        for row in rows {
            tracks.push(row.map_err(|e| format!("could not read a playlist entry: {e}"))?);
        }
        Ok(tracks)
    }


    pub fn library_operation(&self) -> MutexGuard<'_, ()> {
        self.library_operation
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    pub fn set_playlist_entries(&self, id: &str, track_ids: &[String]) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        write_entries(&transaction, id, track_ids)?;

        transaction
            .execute(
                "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
                params![id, identity::now_ms()],
            )
            .map_err(|e| format!("could not stamp the playlist: {e}"))?;

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn refresh_playlist_entries(
        &self,
        id: &str,
        expected: &[String],
        entries: &[String],
        pending: &[PendingTrack],
        expected_source: Option<&str>,
        source: &str,
    ) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection.transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;
        let exists: bool = transaction.query_row(
            "SELECT EXISTS (SELECT 1 FROM playlists WHERE id = ?1)", params![id], |row| row.get(0),
        ).map_err(|e| format!("could not read the playlist: {e}"))?;
        let current_source: Option<String> = transaction.query_row(
            "SELECT value FROM meta WHERE key = 'playlist-source:' || ?1", params![id], |row| row.get(0),
        ).optional().map_err(|e| format!("could not read the playlist source: {e}"))?;
        let current = {
            let mut statement = transaction.prepare(
                "SELECT track_id FROM playlist_tracks WHERE playlist_id = ?1 ORDER BY position",
            ).map_err(|e| format!("could not read the playlist: {e}"))?;
            let rows = statement.query_map(params![id], |row| row.get::<_, String>(0))
                .map_err(|e| format!("could not read the playlist: {e}"))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| format!("could not read the playlist: {e}"))?
        };
        if !exists || current != expected || current_source.as_deref() != expected_source {
            return Err("The playlist changed while it was being checked. Refresh it again.".to_string());
        }

        write_entries(&transaction, id, entries)?;
        let retained: HashSet<&str> = entries.iter().map(String::as_str).collect();
        for old in &current {
            if !retained.contains(old.as_str()) {
                transaction.execute(
                    "DELETE FROM pending_tracks WHERE playlist_id = ?1 AND id = ?2", params![id, old],
                ).map_err(|e| format!("could not remove a waiting song: {e}"))?;
            }
        }
        for track in pending {
            write_pending(&transaction, id, track)?;
        }
        transaction.execute(
            "INSERT INTO meta (key, value) VALUES ('playlist-source:' || ?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value", params![id, source],
        ).map_err(|e| format!("could not save the playlist source: {e}"))?;
        transaction.execute(
            "UPDATE playlists SET updated_at = ?2 WHERE id = ?1", params![id, identity::now_ms()],
        ).map_err(|e| format!("could not stamp the playlist: {e}"))?;
        transaction.commit().map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    #[cfg(any(target_os = "android", test))]
    pub fn is_pending_entry(&self, playlist_id: &str, track_id: &str) -> Result<bool, String> {
        self.guard().query_row(
            "SELECT EXISTS (SELECT 1 FROM pending_tracks p \
             JOIN playlist_tracks t ON t.playlist_id = p.playlist_id AND t.track_id = p.id \
             WHERE p.playlist_id = ?1 AND p.id = ?2)",
            params![playlist_id, track_id],
            |row| row.get(0),
        ).map_err(|e| format!("could not read the waiting song: {e}"))
    }

    /// The songs a playlist is still waiting on.
    pub fn pending_tracks(&self, playlist_id: &str) -> Result<Vec<PendingTrack>, String> {
        let connection = self.guard();
        let mut statement = connection
            .prepare(&format!(
                "SELECT {PENDING_COLUMNS} FROM pending_tracks WHERE playlist_id = ?1 \
                 ORDER BY added_at, id"
            ))
            .map_err(|e| format!("could not read the waiting songs: {e}"))?;
        let rows = statement
            .query_map(params![playlist_id], read_pending)
            .map_err(|e| format!("could not read the waiting songs: {e}"))?;

        let mut found = Vec::new();
        for row in rows {
            let mut track = row.map_err(|e| format!("could not read a waiting song: {e}"))?;
            track.cover_path = absolute(&self.root(), track.cover_path.as_deref());
            found.push(track);
        }
        Ok(found)
    }

    /// Writes a generated playlist and its waiting songs in one go, so a
    /// half-written playlist can never be read.
    pub fn create_generated_playlist(
        &self,
        name: &str,
        entries: &[String],
        pending: &[PendingTrack],
    ) -> Result<String, String> {
        self.create_playlist_with_pending(name, GENERATED_KIND, entries, pending)
    }

    pub fn create_imported_playlist(
        &self,
        name: &str,
        entries: &[String],
        pending: &[PendingTrack],
    ) -> Result<String, String> {
        self.create_playlist_with_pending(name, crate::state::CUSTOM_KIND, entries, pending)
    }

    fn create_playlist_with_pending(
        &self,
        name: &str,
        kind: &str,
        entries: &[String],
        pending: &[PendingTrack],
    ) -> Result<String, String> {
        let id = identity::new_id();
        let now = identity::now_ms();
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        transaction
            .execute(
                "INSERT INTO playlists (id, name, kind, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?4)",
                params![id, name, kind, now],
            )
            .map_err(|e| format!("could not create the playlist: {e}"))?;

        write_entries(&transaction, &id, entries)?;
        for track in pending {
            write_pending(&transaction, &id, track)?;
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))?;
        Ok(id)
    }

    /// Replaces waiting entries without overwriting concurrent playlist edits.
    pub fn resolve_pending(
        &self,
        id: &str,
        resolved: &[(String, String)],
    ) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        for (pending_id, track_id) in resolved {
            let changed = transaction
                .execute(
                    "UPDATE playlist_tracks SET track_id = ?3 WHERE playlist_id = ?1 AND track_id = ?2 \
                     AND EXISTS (SELECT 1 FROM pending_tracks WHERE playlist_id = ?1 AND id = ?2) \
                     AND EXISTS (SELECT 1 FROM tracks WHERE id = ?3 AND missing = 0)",
                    params![id, pending_id, track_id],
                )
                .map_err(|e| format!("could not resolve a playlist entry: {e}"))?;
            if changed > 0 {
                transaction
                    .execute(
                        "DELETE FROM pending_tracks WHERE playlist_id = ?1 AND id = ?2",
                        params![id, pending_id],
                    )
                    .map_err(|e| format!("could not drop a waiting song: {e}"))?;
            }
        }

        transaction
            .execute(
                "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
                params![id, identity::now_ms()],
            )
            .map_err(|e| format!("could not stamp the playlist: {e}"))?;

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn add_to_playlist(&self, id: &str, track_ids: &[String]) -> Result<(), String> {
        if track_ids.is_empty() {
            return Ok(());
        }

        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        let mut held: HashSet<String> = HashSet::new();
        let mut next_position: i64 = 0;
        {
            let mut statement = transaction
                .prepare("SELECT track_id, position FROM playlist_tracks WHERE playlist_id = ?1")
                .map_err(|e| format!("could not read the playlist: {e}"))?;
            let rows = statement
                .query_map(params![id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })
                .map_err(|e| format!("could not read the playlist: {e}"))?;
            for row in rows {
                let (track_id, position) =
                    row.map_err(|e| format!("could not read a playlist entry: {e}"))?;
                held.insert(track_id);
                next_position = next_position.max(position + 1);
            }
        }

        let mut added = false;
        for track_id in track_ids {
            if !held.insert(track_id.clone()) {
                continue;
            }
            transaction
                .execute(
                    "INSERT INTO playlist_tracks (playlist_id, track_id, position) \
                     VALUES (?1, ?2, ?3)",
                    params![id, track_id, next_position],
                )
                .map_err(|e| format!("could not write a playlist entry: {e}"))?;
            next_position += 1;
            added = true;
        }

        if added {
            transaction
                .execute(
                    "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
                    params![id, identity::now_ms()],
                )
                .map_err(|e| format!("could not stamp the playlist: {e}"))?;
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    pub fn remove_from_playlist(&self, id: &str, track_ids: &[String]) -> Result<(), String> {
        if track_ids.is_empty() {
            return Ok(());
        }

        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        let mut removed = 0usize;
        {
            let mut statement = transaction
                .prepare("DELETE FROM playlist_tracks WHERE playlist_id = ?1 AND track_id = ?2")
                .map_err(|e| format!("could not prepare the playlist: {e}"))?;
            for track_id in track_ids {
                removed += statement
                    .execute(params![id, track_id])
                    .map_err(|e| format!("could not drop a playlist entry: {e}"))?;
            }
        }

        if removed > 0 {
            for track_id in track_ids {
                transaction.execute(
                    "DELETE FROM pending_tracks WHERE playlist_id = ?1 AND id = ?2",
                    params![id, track_id],
                ).map_err(|e| format!("could not remove a waiting song: {e}"))?;
            }
            transaction
                .execute(
                    "UPDATE playlists SET updated_at = ?2 WHERE id = ?1",
                    params![id, identity::now_ms()],
                )
                .map_err(|e| format!("could not stamp the playlist: {e}"))?;
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }

    /// Writes playlists wholesale, for the migration.
    pub fn insert_playlists(&self, playlists: &[Playlist]) -> Result<(), String> {
        let mut connection = self.guard();
        let transaction = connection
            .transaction()
            .map_err(|e| format!("could not start a catalog write: {e}"))?;

        for playlist in playlists {
            transaction
                .execute(
                    "INSERT INTO playlists (id, name, kind, created_at, updated_at) \
                     VALUES (?1, ?2, ?3, ?4, ?4) \
                     ON CONFLICT(id) DO UPDATE SET name = excluded.name",
                    params![
                        playlist.id,
                        playlist.name,
                        playlist.kind,
                        playlist.created_at as i64
                    ],
                )
                .map_err(|e| format!("could not write a playlist: {e}"))?;

            transaction
                .execute(
                    "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
                    params![playlist.id],
                )
                .map_err(|e| format!("could not rewrite a playlist: {e}"))?;

            for (position, track_id) in playlist.track_ids.iter().enumerate() {
                transaction
                    .execute(
                        "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
                        params![playlist.id, track_id, position as i64],
                    )
                    .map_err(|e| format!("could not write a playlist entry: {e}"))?;
            }
        }

        transaction
            .commit()
            .map_err(|e| format!("could not finish a catalog write: {e}"))
    }
}

/// Case and stray spacing are not differences between two songs.
fn fold(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn write_editor_cuts(transaction: &rusqlite::Transaction<'_>, id: &str, cuts: Option<&EditorCutRecord>) -> Result<(), String> {
    if let Some(cuts) = cuts {
        let json = serde_json::to_string(cuts).map_err(|e| format!("could not encode the cut record: {e}"))?;
        transaction.execute(
            "INSERT INTO meta (key, value) VALUES ('editor-cuts:' || ?1, ?2) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![id, json],
        ).map_err(|e| format!("could not save the cut record: {e}"))?;
    } else {
        transaction.execute("DELETE FROM meta WHERE key = 'editor-cuts:' || ?1", params![id])
            .map_err(|e| format!("could not remove the cut record: {e}"))?;
    }
    Ok(())
}

/// Writes a row without changing its loudness reading.
fn write_row(transaction: &rusqlite::Transaction<'_>, row: &TrackRow) -> Result<(), String> {
    transaction
        .execute(
            "INSERT INTO tracks (
                id, rel_path, original_name, bytes, modified_ms, content_hash, title,
                artist, album, album_artist, track_no, disc_no, year, genre, duration_ms,
                codec, bitrate, sample_rate, has_embedded_art, cover_path, lyrics_path,
                missing, added_at, updated_at
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
                ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24
             )
             ON CONFLICT(id) DO UPDATE SET
                rel_path = excluded.rel_path,
                original_name = excluded.original_name,
                bytes = excluded.bytes,
                modified_ms = excluded.modified_ms,
                content_hash = excluded.content_hash,
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                album_artist = excluded.album_artist,
                track_no = excluded.track_no,
                disc_no = excluded.disc_no,
                year = excluded.year,
                genre = excluded.genre,
                duration_ms = excluded.duration_ms,
                codec = excluded.codec,
                bitrate = excluded.bitrate,
                sample_rate = excluded.sample_rate,
                has_embedded_art = excluded.has_embedded_art,
                cover_path = excluded.cover_path,
                lyrics_path = excluded.lyrics_path,
                missing = excluded.missing,
                updated_at = excluded.updated_at",
            params![
                row.id,
                row.rel_path,
                row.original_name,
                row.bytes as i64,
                row.modified_ms,
                row.content_hash,
                row.title,
                row.artist,
                row.album,
                row.album_artist,
                row.track_no.map(i64::from),
                row.disc_no.map(i64::from),
                row.year.map(i64::from),
                row.genre,
                row.duration_ms as i64,
                row.codec,
                row.bitrate.map(i64::from),
                row.sample_rate.map(i64::from),
                i64::from(row.has_embedded_art),
                row.cover_path,
                row.lyrics_path,
                i64::from(row.missing),
                row.added_at,
                row.updated_at,
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("could not write {}: {e}", row.title))
}

fn read_track(row: &Row<'_>) -> rusqlite::Result<TrackRow> {
    Ok(TrackRow {
        id: row.get(0)?,
        rel_path: row.get(1)?,
        original_name: row.get(2)?,
        bytes: row.get::<_, i64>(3)? as u64,
        modified_ms: row.get(4)?,
        content_hash: row.get(5)?,
        title: row.get(6)?,
        artist: row.get(7)?,
        album: row.get(8)?,
        album_artist: row.get(9)?,
        track_no: row.get::<_, Option<i64>>(10)?.map(|value| value as u32),
        disc_no: row.get::<_, Option<i64>>(11)?.map(|value| value as u32),
        year: row.get::<_, Option<i64>>(12)?.map(|value| value as u16),
        genre: row.get(13)?,
        duration_ms: row.get::<_, i64>(14)? as u64,
        codec: row.get(15)?,
        bitrate: row.get::<_, Option<i64>>(16)?.map(|value| value as u32),
        sample_rate: row.get::<_, Option<i64>>(17)?.map(|value| value as u32),
        has_embedded_art: row.get::<_, i64>(18)? != 0,
        cover_path: row.get(19)?,
        lyrics_path: row.get(20)?,
        lufs: row.get::<_, Option<f64>>(21)?.map(|value| value as f32),
        peak: row.get::<_, Option<f64>>(22)?.map(|value| value as f32),
        loudness_bytes: row.get::<_, Option<i64>>(23)?.map(|value| value as u64),
        missing: row.get::<_, i64>(24)? != 0,
        added_at: row.get(25)?,
        updated_at: row.get(26)?,
        youtube_id: row.get(27)?,
        editor_cuts: row.get::<_, Option<String>>(28)?
            .map(|text| serde_json::from_str(&text).map_err(|error|
                rusqlite::Error::FromSqlConversionFailure(28, rusqlite::types::Type::Text, Box::new(error))))
            .transpose()?,
        tidal_id: row.get(29)?,
        download_source: row.get(30)?,
    })
}

fn read_pending(row: &Row<'_>) -> rusqlite::Result<PendingTrack> {
    Ok(PendingTrack {
        id: row.get(0)?,
        title: row.get(1)?,
        artists: read_list(row.get(2)?),
        album: row.get(3)?,
        album_artist: row.get(4)?,
        genres: read_list(row.get(5)?),
        isrc: row.get(6)?,
        cover_url: row.get(7)?,
        cover_path: row.get(8)?,
        release_date: row.get(9)?,
        track_number: row.get::<_, Option<i64>>(10)?.map(|value| value as u32),
        disc_number: row.get::<_, Option<i64>>(11)?.map(|value| value as u32),
        source: row.get(12)?,
        source_id: row.get(13)?,
        duration_ms: row.get::<_, Option<i64>>(14)?.map(|value| value as u64),
        synced_lyrics: row.get(15)?,
    })
}

fn absolute(root: &Path, relative: Option<&str>) -> Option<String> {
    relative.map(|path| root.join(path).to_string_lossy().into_owned())
}

/// The lists are stored as JSON, so a genre holding a comma survives.
fn read_list(text: String) -> Vec<String> {
    serde_json::from_str(&text).unwrap_or_default()
}

fn write_list(values: &[String]) -> String {
    serde_json::to_string(values).unwrap_or_else(|_| "[]".to_string())
}

/// The entries of a playlist, rewritten in one go.
fn write_entries(
    transaction: &rusqlite::Transaction<'_>,
    id: &str,
    entries: &[String],
) -> Result<(), String> {
    transaction
        .execute("DELETE FROM playlist_tracks WHERE playlist_id = ?1", params![id])
        .map_err(|e| format!("could not rewrite the playlist: {e}"))?;

    for (position, entry) in entries.iter().enumerate() {
        transaction
            .execute(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?1, ?2, ?3)",
                params![id, entry, position as i64],
            )
            .map_err(|e| format!("could not write the playlist: {e}"))?;
    }

    Ok(())
}

fn write_pending(
    transaction: &rusqlite::Transaction<'_>,
    playlist_id: &str,
    track: &PendingTrack,
) -> Result<(), String> {
    transaction
        .execute(
            "INSERT INTO pending_tracks (id, playlist_id, title, artists, album, album_artist, \
             genres, isrc, cover_url, cover_path, release_date, track_number, disc_number, source, \
             source_id, added_at, duration_ms, synced_lyrics) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)",
            params![
                track.id,
                playlist_id,
                track.title,
                write_list(&track.artists),
                track.album,
                track.album_artist,
                write_list(&track.genres),
                track.isrc,
                track.cover_url,
                track.cover_path,
                track.release_date,
                track.track_number.map(i64::from),
                track.disc_number.map(i64::from),
                track.source,
                track.source_id,
                identity::now_ms(),
                track.duration_ms.map(|value| value as i64),
                track.synced_lyrics,
            ],
        )
        .map(|_| ())
        .map_err(|e| format!("could not write a waiting song: {e}"))
}

/// The library songs whose audio is still where the row expects it.
fn present_ids(connection: &Connection) -> Result<HashSet<String>, String> {
    let mut statement = connection
        .prepare("SELECT id FROM tracks WHERE missing = 0")
        .map_err(|e| format!("could not read the catalog: {e}"))?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| format!("could not read the catalog: {e}"))?;

    let mut found = HashSet::new();
    for row in rows {
        found.insert(row.map_err(|e| format!("could not read a catalog row: {e}"))?);
    }
    Ok(found)
}

fn stamp(connection: &Connection) -> Result<(), String> {
    connection
        .execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))
        .map_err(|e| format!("could not stamp the catalog version: {e}"))
}

fn create_fold_indexes(connection: &Connection) -> Result<(), String> {
    let wanted = [
        ("tracks", "title", "tracks_fold_title", "lower(trim(title))"),
        (
            "tracks",
            "artist",
            "tracks_fold_artist",
            "lower(trim(coalesce(artist, '')))",
        ),
        (
            "tracks",
            "album",
            "tracks_fold_album",
            "lower(trim(coalesce(album, '')))",
        ),
        ("playlists", "name", "playlists_fold_name", "lower(trim(name))"),
    ];

    for (table, column, name, expression) in wanted {
        if !has_column(connection, table, column) {
            continue;
        }
        connection
            .execute_batch(&format!(
                "CREATE INDEX IF NOT EXISTS {name} ON {table} ({expression})"
            ))
            .map_err(|e| format!("could not index {table}: {e}"))?;
    }

    Ok(())
}

/// Whether a table already has a column, which is what makes an upgrade safe to
/// run twice.
fn has_column(connection: &Connection, table: &str, column: &str) -> bool {
    let Ok(mut statement) = connection.prepare(&format!("PRAGMA table_info({table})")) else {
        return false;
    };
    statement
        .query_map([], |row| row.get::<_, String>(1))
        .map(|names| names.flatten().any(|name| name == column))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::CUSTOM_KIND;

    #[test]
    fn replacing_catalog_switches_its_database_and_root_together() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        let catalog = Catalog::open(&first).unwrap();
        catalog.create_playlist("First").unwrap();
        let next = Catalog::open(&second).unwrap();
        next.create_playlist("Second").unwrap();
        catalog.replace(next);
        assert_eq!(catalog.root(), second);
        assert_eq!(catalog.playlists().unwrap()[0].name, "Second");
        catalog.create_playlist("Another").unwrap();
        catalog.replace(Catalog::open(&first).unwrap());
        assert_eq!(catalog.root(), first);
        assert_eq!(catalog.playlists().unwrap()[0].name, "First");
        assert_eq!(catalog.playlists().unwrap().len(), 1);
    }

    #[test]
    fn trusted_tag_edits_rebind_only_matching_cut_records() {
        let catalog = Catalog::in_memory().unwrap();
        let original = song("one", "One", "original");
        catalog.upsert_track(&original).unwrap();
        let mut cuts = EditorCutRecord {
            version: 1,
            source_hash: "original".into(),
            cuts: vec![EditorCut {
                start_ms: 100, end_ms: 200,
                ranges: vec![AudioCut { start_ms: 100, end_ms: 200 }],
                lyric_ranges: vec![], with_lyrics: false, removed_lyrics: vec![],
            }],
            saved_lyric_ids: vec![],
            lyrics_snapshot: None,
        };
        catalog.set_editor_cuts("one", Some(&cuts)).unwrap();
        let known = catalog.track("one").unwrap().unwrap();
        let mut tagged = known.clone();
        tagged.content_hash = Some("tagged".into());
        catalog.upsert_edited_track(&tagged, &known).unwrap();
        assert_eq!(catalog.editor_cuts("one").unwrap().unwrap().source_hash, "tagged");
        assert!(catalog.upsert_edited_track(&tagged, &known).is_err());
        cuts.source_hash = "stale".into();
        assert!(catalog.set_editor_cuts("one", Some(&cuts)).is_err());
        tagged.content_hash = Some("external".into());
        catalog.upsert_track(&tagged).unwrap();
        let external = catalog.track("one").unwrap().unwrap();
        tagged.content_hash = Some("edited-after-external".into());
        assert!(catalog.upsert_edited_track(&tagged, &external).is_err());
        assert_eq!(catalog.editor_cuts("one").unwrap().unwrap().source_hash, "tagged");
        assert_eq!(catalog.track("one").unwrap().unwrap().content_hash.as_deref(), Some("external"));
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wave-catalog-{name}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn one_playlist(catalog: &Catalog, id: &str) -> Playlist {
        catalog
            .playlists()
            .unwrap()
            .into_iter()
            .find(|list| list.id == id)
            .expect("the playlist is there")
    }

    fn song(id: &str, title: &str, hash: &str) -> TrackRow {
        TrackRow {
            id: id.to_string(),
            rel_path: format!("songs/{id}/audio.mp3"),
            original_name: format!("{title}.mp3"),
            bytes: 1024,
            modified_ms: 5,
            content_hash: Some(hash.to_string()),
            title: title.to_string(),
            artist: Some("An Artist".to_string()),
            duration_ms: 1000,
            codec: "MP3".to_string(),
            added_at: 1,
            updated_at: 1,
            ..TrackRow::default()
        }
    }

    #[test]
    fn reordering_visible_entries_keeps_missing_entries_and_duplicates() {
        let catalog = Catalog::in_memory().unwrap();
        for id in ["one", "two", "missing"] {
            catalog.upsert_track(&song(id, id, id)).unwrap();
        }
        let id = catalog.create_generated_playlist(
            "Ordered",
            &["one".into(), "missing".into(), "waiting".into(), "two".into(), "one".into()],
            &[waiting("waiting", "Waiting")],
        ).unwrap();
        catalog.sync_scan(
            &[],
            &["one".into(), "two".into()],
            &["one".into(), "two".into(), "missing".into()],
        ).unwrap();

        catalog.reorder_playlist(&id, &["two".into(), "one".into(), "waiting".into(), "one".into()]).unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["two", "missing", "one", "waiting", "one"]);
        assert_eq!(one_playlist(&catalog, &id).entries, vec!["two", "one", "waiting", "one"]);
        catalog.upsert_track(&song("missing", "missing", "missing")).unwrap();
        assert_eq!(one_playlist(&catalog, &id).entries, vec!["two", "missing", "one", "waiting", "one"]);

        let before = catalog.playlist_entries(&id).unwrap();
        assert!(catalog.reorder_playlist(&id, &["two".into(), "one".into()]).is_err());
        assert!(catalog.reorder_playlist(&id, &["two".into(), "missing".into(), "one".into(), "waiting".into(), "waiting".into()]).is_err());
        assert_eq!(catalog.playlist_entries(&id).unwrap(), before);
    }

    #[test]
    fn scan_never_marks_rows_created_after_its_snapshot_missing() {
        let catalog = Catalog::in_memory().unwrap();
        catalog.upsert_track(&song("old", "Old", "old")).unwrap();
        let known: Vec<String> = catalog.rows_by_id().unwrap().into_keys().collect();
        catalog.upsert_track(&song("new", "New", "new")).unwrap();
        catalog.sync_scan(&[], &[], &known).unwrap();
        assert!(catalog.track("old").unwrap().unwrap().missing);
        assert!(!catalog.track("new").unwrap().unwrap().missing);
    }

    #[test]
    fn opening_an_invalid_catalog_fails_without_replacing_it() {
        let root = scratch("invalid-catalog");
        let dir = root.join(CONFIG_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CATALOG_FILE);
        std::fs::write(&path, b"not a database").unwrap();
        assert!(Catalog::open(&root).is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"not a database");
    }

    #[cfg(desktop)]
    #[test]
    fn shared_catalog_reuses_installed_songs_and_playlists() {
        let root = scratch("shared-catalog");
        let installed = Catalog::open(&root).unwrap();
        installed.set_meta(LAYOUT_VERSION_KEY, LAYOUT_VERSION).unwrap();
        installed.upsert_track(&song("one", "One", "hash-one")).unwrap();

        let shared = Catalog::open_shared(&root).unwrap();
        assert_eq!(shared.tracks().unwrap().len(), 1);
        let id = shared.create_playlist("Shared playlist").unwrap();
        assert_eq!(one_playlist(&installed, &id).name, "Shared playlist");

        drop(shared);
        drop(installed);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn upgrades_version_five_catalog_and_keeps_pending_metadata() {
        let root = scratch("pending-lyrics-upgrade");
        std::fs::create_dir_all(root.join(CONFIG_DIR)).unwrap();
        let connection = Connection::open(root.join(CONFIG_DIR).join(CATALOG_FILE)).unwrap();
        let old_pending = PENDING_TABLE.replace("  duration_ms  INTEGER,\n  synced_lyrics TEXT", "  duration_ms  INTEGER");
        connection.execute_batch(&format!("{SCHEMA}{old_pending} PRAGMA user_version = 5;")).unwrap();
        connection.execute("INSERT INTO playlists (id, name) VALUES ('p', 'Playlist')", []).unwrap();
        connection.execute("INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES ('p', 'waiting', 0)", []).unwrap();
        connection.execute("INSERT INTO pending_tracks (id, playlist_id, title) VALUES ('waiting', 'p', 'Song')", []).unwrap();
        drop(connection);
        let catalog = Catalog::open(&root).unwrap();
        let pending = catalog.pending_tracks("p").unwrap();
        assert_eq!(pending[0].title, "Song");
        assert_eq!(pending[0].synced_lyrics, None);
        assert!(has_column(&catalog.guard(), "pending_tracks", "synced_lyrics"));
        drop(catalog);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(desktop)]
    #[test]
    fn shared_catalog_never_creates_or_upgrades_an_installed_catalog() {
        let root = scratch("shared-catalog-compatibility");
        assert!(Catalog::open_shared(&root).is_err());
        assert!(!root.join(CONFIG_DIR).exists());

        let installed = Catalog::open(&root).unwrap();
        installed.set_meta(LAYOUT_VERSION_KEY, LAYOUT_VERSION).unwrap();
        installed.guard().execute_batch("PRAGMA user_version = 1;").unwrap();
        drop(installed);
        let path = root.join(CONFIG_DIR).join(CATALOG_FILE);
        let before = std::fs::read(&path).unwrap();
        let error = Catalog::open_shared(&root).err().unwrap();
        assert!(error.contains("catalog version"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), before);

        let connection = Connection::open(&path).unwrap();
        connection.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};")).unwrap();
        connection.execute("DELETE FROM meta WHERE key = ?1", params![LAYOUT_VERSION_KEY]).unwrap();
        drop(connection);
        let before = std::fs::read(&path).unwrap();
        let error = Catalog::open_shared(&root).err().unwrap();
        assert!(error.contains("library needs an upgrade"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn round_trips_a_track() {
        let root = scratch("round-trip");
        let catalog = Catalog::open(&root).unwrap();

        let mut row = song("one", "One", "hash-one");
        row.artist = Some("An Artist".to_string());
        row.album = Some("An Album".to_string());
        row.track_no = Some(3);
        row.disc_no = Some(2);
        row.year = Some(1997);
        row.genre = Some("Rock".to_string());
        row.bitrate = Some(320);
        row.sample_rate = Some(44_100);
        row.has_embedded_art = true;
        catalog.upsert_track(&row).unwrap();

        let read = catalog.track("one").unwrap().unwrap();
        assert_eq!(read.title, "One");
        assert_eq!(read.track_no, Some(3));
        assert_eq!(read.disc_no, Some(2));
        assert_eq!(read.year, Some(1997));
        assert_eq!(read.genre.as_deref(), Some("Rock"));
        assert_eq!(read.bitrate, Some(320));
        assert_eq!(read.sample_rate, Some(44_100));
        assert!(read.has_embedded_art);
        assert!(!read.missing);
        assert_eq!(catalog.counts(), (1, 0));

        drop(catalog);
        let again = Catalog::open(&root).unwrap();
        assert_eq!(again.tracks().unwrap().len(), 1);
    }

    #[test]
    fn offline_library_and_pending_playlist_survive_restart() {
        let root = scratch("phone-offline-restart");
        let catalog = Catalog::open(&root).unwrap();
        catalog
            .upsert_track(&song("one", "One", "hash-one"))
            .unwrap();
        let id = catalog
            .create_generated_playlist(
                "Offline",
                &["one".into(), "waiting".into()],
                &[waiting("waiting", "Two")],
            )
            .unwrap();
        catalog
            .set_meta(LAYOUT_VERSION_KEY, LAYOUT_VERSION)
            .unwrap();
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        let playlist = one_playlist(&catalog, &id);
        assert_eq!(playlist.entries, vec!["one", "waiting"]);
        assert_eq!(playlist.track_ids, vec!["one"]);
        assert_eq!(playlist.pending[0].title, "Two");
        assert_eq!(
            catalog.meta(LAYOUT_VERSION_KEY).as_deref(),
            Some(LAYOUT_VERSION)
        );
        catalog
            .upsert_track(&song("two", "Two", "hash-two"))
            .unwrap();
        catalog
            .resolve_pending(&id, &[("waiting".into(), "two".into())])
            .unwrap();
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        assert_eq!(
            one_playlist(&catalog, &id).track_ids,
            vec!["one", "two"]
        );
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());
        drop(catalog);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_scan_never_wipes_a_loudness_reading() {
        let root = scratch("loudness");
        let catalog = Catalog::open(&root).unwrap();
        catalog.upsert_track(&song("one", "One", "h")).unwrap();
        catalog.set_loudness("one", -9.5, 0.98, 1024).unwrap();

        catalog.upsert_track(&song("one", "One", "h")).unwrap();

        let read = catalog.track("one").unwrap().unwrap();
        assert_eq!(read.lufs, Some(-9.5));
        assert_eq!(read.peak, Some(0.98));
        assert_eq!(read.loudness_bytes, Some(1024));
    }

    #[test]
    fn an_estimate_is_cached_without_replacing_a_full_reading() {
        let catalog = Catalog::in_memory().unwrap();
        let row = song("one", "One", "h");
        catalog.upsert_track(&row).unwrap();
        assert!(catalog.set_loudness_estimate(&row, -12.0, "stamp").unwrap());
        let estimated = catalog.track("one").unwrap().unwrap();
        assert_eq!((estimated.lufs, estimated.peak, estimated.loudness_bytes),
            (Some(-12.0), None, Some(row.bytes)));

        catalog.set_loudness(&row.id, -11.0, 0.8, row.bytes).unwrap();
        assert!(!catalog.set_loudness_estimate(&row, -12.0, "stamp").unwrap());
        let exact = catalog.track("one").unwrap().unwrap();
        assert_eq!((exact.lufs, exact.peak), (Some(-11.0), Some(0.8)));

        let mut stale = row.clone();
        stale.modified_ms += 1;
        assert!(!catalog.set_loudness_estimate(&stale, -15.0, "stamp").unwrap());
    }

    #[test]
    fn a_missing_song_keeps_its_row_but_leaves_the_library() {
        let root = scratch("missing");
        let catalog = Catalog::open(&root).unwrap();
        catalog.upsert_track(&song("one", "One", "h")).unwrap();

        catalog.sync_scan(&[], &[], &["one".into()]).unwrap();
        assert!(catalog.tracks().unwrap().is_empty());
        assert_eq!(catalog.counts(), (0, 1));
        assert!(catalog.track("one").unwrap().is_some());

        catalog.upsert_track(&song("one", "One", "h")).unwrap();
        assert_eq!(catalog.tracks().unwrap().len(), 1);
    }

    #[test]
    fn finds_a_song_by_its_audio_and_by_its_tags() {
        let root = scratch("lookup");
        let catalog = Catalog::open(&root).unwrap();
        catalog.upsert_track(&song("one", "Hey Jude", "hash-one")).unwrap();

        assert!(catalog.find_by_hash("hash-one").unwrap().is_some());
        assert!(catalog.find_by_hash("nothing").unwrap().is_none());

        let found = catalog.find_by_tags("  hey   jude ", "AN ARTIST", "").unwrap();
        assert_eq!(found.len(), 1);
        // A different artist is a different song.
        assert!(catalog
            .find_by_tags("Hey Jude", "Someone Else", "")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn playlists_keep_their_order_and_drop_songs_the_library_lost() {
        let root = scratch("playlists");
        let catalog = Catalog::open(&root).unwrap();
        for id in ["one", "two", "three"] {
            catalog.upsert_track(&song(id, id, id)).unwrap();
        }

        let id = catalog.create_playlist("A playlist").unwrap();
        assert!(catalog.playlist_name_taken("a PLAYLIST", None));
        assert!(!catalog.playlist_name_taken("A playlist", Some(&id)));

        catalog
            .set_playlist_entries(&id, &["three".into(), "one".into(), "two".into()])
            .unwrap();
        let read = one_playlist(&catalog, &id);
        assert_eq!(read.track_ids, vec!["three", "one", "two"]);
        assert_eq!(read.name, "A playlist");

        catalog.add_to_playlist(&id, &["two".into(), "one".into()]).unwrap();
        assert_eq!(one_playlist(&catalog, &id).track_ids, vec!["three", "one", "two"]);

        // A song the library no longer has leaves the list but keeps its place.
        catalog.sync_scan(&[], &[], &["one".into(), "two".into(), "three".into()]).unwrap();
        catalog.upsert_track(&song("one", "one", "one")).unwrap();
        assert_eq!(one_playlist(&catalog, &id).track_ids, vec!["one"]);
        assert_eq!(catalog.playlist_entries(&id).unwrap().len(), 3);

        catalog.remove_from_playlist(&id, &["one".into()]).unwrap();
        assert_eq!(
            catalog.playlist_entries(&id).unwrap(),
            vec!["three".to_string(), "two".to_string()]
        );
    }

    #[test]
    fn deleting_a_song_removes_it_from_every_playlist() {
        let root = scratch("delete");
        let catalog = Catalog::open(&root).unwrap();
        catalog.upsert_track(&song("one", "One", "h")).unwrap();
        catalog.set_meta("edited-audio:one", "1").unwrap();
        let id = catalog.create_playlist("A playlist").unwrap();
        catalog.set_playlist_entries(&id, &["one".into()]).unwrap();

        catalog.delete_tracks(&["one".to_string()]).unwrap();
        assert!(catalog.track("one").unwrap().is_none());
        assert!(catalog.playlist_entries(&id).unwrap().is_empty());
        assert!(catalog.meta("edited-audio:one").is_none());
    }

    #[test]
    fn a_deleted_playlist_takes_its_entries_with_it() {
        let root = scratch("cascade");
        let catalog = Catalog::open(&root).unwrap();
        catalog.upsert_track(&song("one", "One", "h")).unwrap();
        let id = catalog.create_playlist("A playlist").unwrap();
        catalog.set_playlist_entries(&id, &["one".into()]).unwrap();

        catalog.delete_playlist(&id).unwrap();
        assert!(catalog.playlists().unwrap().is_empty());
        assert!(catalog.playlist_entries(&id).unwrap().is_empty());
        assert!(catalog.track("one").unwrap().is_some());
    }

    #[test]
    fn remembers_where_the_storage_layout_has_got_to() {
        let root = scratch("meta");
        let catalog = Catalog::open(&root).unwrap();

        assert!(catalog.meta(LAYOUT_VERSION_KEY).is_none());
        catalog.set_meta(LAYOUT_VERSION_KEY, LAYOUT_VERSION).unwrap();
        assert_eq!(
            catalog.meta(LAYOUT_VERSION_KEY).as_deref(),
            Some(LAYOUT_VERSION)
        );
    }

    fn waiting(id: &str, title: &str) -> PendingTrack {
        PendingTrack {
            id: id.to_string(),
            title: title.to_string(),
            artists: vec!["An Artist".to_string()],
            album: "An Album".to_string(),
            genres: vec!["Trip-Hop".to_string()],
            cover_url: Some("https://cdn/cover.jpg".to_string()),
            track_number: Some(4),
            source: "deezer".to_string(),
            source_id: "116348632".to_string(),
            ..PendingTrack::default()
        }
    }

    #[test]
    fn a_generated_playlist_keeps_its_waiting_songs_in_place() {
        let root = scratch("pending");
        let catalog = Catalog::open(&root).unwrap();
        catalog.upsert_track(&song("one", "One", "h")).unwrap();

        let id = catalog
            .create_generated_playlist(
                "Made for you",
                &["one".to_string(), "waiting".to_string()],
                &[waiting("waiting", "Two")],
            )
            .unwrap();

        let read = one_playlist(&catalog, &id);
        assert_eq!(read.kind, GENERATED_KIND);
        assert_eq!(read.entries, vec!["one", "waiting"]);
        // Only the downloaded song is a library song.
        assert_eq!(read.track_ids, vec!["one"]);
        assert_eq!(read.pending.len(), 1);
        assert_eq!(read.pending[0].title, "Two");
        assert_eq!(read.pending[0].genres, vec!["Trip-Hop"]);
        assert_eq!(read.pending[0].track_number, Some(4));

        // A download lands on the entry the waiting song held.
        catalog.upsert_track(&song("two", "Two", "h2")).unwrap();
        catalog
            .resolve_pending(
                &id,
                &[("waiting".to_string(), "two".to_string())],
            )
            .unwrap();

        let read = one_playlist(&catalog, &id);
        assert_eq!(read.entries, vec!["one", "two"]);
        assert_eq!(read.track_ids, vec!["one", "two"]);
        assert!(read.pending.is_empty());
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());

        // A custom playlist still says so.
        let plain = catalog.create_playlist("By hand").unwrap();
        assert_eq!(one_playlist(&catalog, &plain).kind, CUSTOM_KIND);
    }

    #[test]
    fn a_generated_playlist_keeps_its_youtube_video_for_later_downloads() {
        let root = scratch("youtube-pending");
        let catalog = Catalog::open(&root).unwrap();
        let mut track = waiting("waiting", "Two");
        track.source = "youtube".to_string();
        track.source_id = "dQw4w9WgXcQ".to_string();
        let id = catalog.create_generated_playlist(
            "Matched",
            &[track.id.clone()],
            &[track],
        ).unwrap();
        drop(catalog);

        let catalog = Catalog::open(&root).unwrap();
        let pending = catalog.pending_tracks(&id).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].meta().youtube_id.as_deref(), Some("dQw4w9WgXcQ"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn pending_resolution_preserves_edits_and_other_completed_downloads() {
        let catalog = Catalog::in_memory().unwrap();
        for id in ["one", "two", "three"] {
            catalog.upsert_track(&song(id, id, id)).unwrap();
        }
        let id = catalog.create_generated_playlist(
            "Concurrent",
            &["waiting-a".into(), "waiting-b".into()],
            &[waiting("waiting-a", "A"), waiting("waiting-b", "B")],
        ).unwrap();

        catalog.add_to_playlist(&id, &["three".into()]).unwrap();
        catalog.resolve_pending(&id, &[("waiting-b".into(), "two".into())]).unwrap();
        catalog.resolve_pending(&id, &[("waiting-a".into(), "one".into())]).unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["one", "two", "three"]);

        catalog.remove_from_playlist(&id, &["one".into()]).unwrap();
        catalog.resolve_pending(&id, &[("waiting-a".into(), "one".into())]).unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["two", "three"]);
    }

    #[test]
    fn pending_resolution_keeps_metadata_when_a_matching_song_is_unavailable() {
        let catalog = Catalog::in_memory().unwrap();
        let mut missing = song("missing", "Missing", "hash");
        missing.missing = true;
        catalog.upsert_track(&missing).unwrap();
        let mut imported = waiting("imported", "Imported");
        imported.source = "wavelist".into();
        let id = catalog.create_generated_playlist(
            "Pending",
            &["downloaded".into(), "imported".into()],
            &[waiting("downloaded", "Downloaded"), imported],
        ).unwrap();

        catalog.resolve_pending(&id, &[("downloaded".into(), "deleted".into())]).unwrap();
        catalog.resolve_imported_pending(&id, &[("imported".into(), "missing".into())]).unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["downloaded", "imported"]);
        assert_eq!(catalog.pending_tracks(&id).unwrap().len(), 2);

        catalog.upsert_track(&song("available", "Available", "other")).unwrap();
        catalog.resolve_pending(&id, &[("downloaded".into(), "available".into())]).unwrap();
        catalog.resolve_imported_pending(&id, &[("imported".into(), "available".into())]).unwrap();
        assert_eq!(catalog.playlist_entries(&id).unwrap(), vec!["available", "available"]);
        assert!(catalog.pending_tracks(&id).unwrap().is_empty());
    }

    #[test]
    fn a_version_one_catalog_gains_the_waiting_table() {
        let root = scratch("upgrade");
        let dir = root.join(CONFIG_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CATALOG_FILE);

        // The catalog as it stood before generated playlists.
        {
            let old = Connection::open(&path).unwrap();
            old.execute_batch(
                "CREATE TABLE tracks (id TEXT PRIMARY KEY, missing INTEGER NOT NULL DEFAULT 0);\
                 CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, \
                   created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);\
                 CREATE TABLE playlist_tracks (playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, \
                   position INTEGER NOT NULL, PRIMARY KEY (playlist_id, position));\
                 PRAGMA user_version = 1;",
            )
            .unwrap();
            old.execute(
                "INSERT INTO playlists (id, name, created_at, updated_at) VALUES ('p', 'Old', 1, 1)",
                [],
            )
            .unwrap();
        }

        let catalog = Catalog::open(&root).unwrap();
        let lists = catalog.playlists().unwrap();
        assert_eq!(lists.len(), 1);
        assert_eq!(lists[0].name, "Old");
        assert_eq!(lists[0].kind, CUSTOM_KIND);
        assert!(lists[0].pending.is_empty());
        drop(catalog);

        // A stamp that did not land leaves the upgrade to run again.
        {
            let again = Connection::open(&path).unwrap();
            again.execute_batch("PRAGMA user_version = 1;").unwrap();
        }

        let catalog = Catalog::open(&root).unwrap();
        assert_eq!(catalog.playlists().unwrap().len(), 1);
    }

    #[test]
    fn a_version_two_catalog_gains_the_waiting_covers() {
        let root = scratch("upgrade-covers");
        let dir = root.join(CONFIG_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(CATALOG_FILE);

        // The catalog as it stood with generated playlists but no covers.
        {
            let old = Connection::open(&path).unwrap();
            old.execute_batch(
                "CREATE TABLE tracks (id TEXT PRIMARY KEY, missing INTEGER NOT NULL DEFAULT 0);\
                 CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, \
                   kind TEXT NOT NULL DEFAULT 'custom', created_at INTEGER NOT NULL DEFAULT 0, \
                   updated_at INTEGER NOT NULL DEFAULT 0);\
                 CREATE TABLE playlist_tracks (playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, \
                   position INTEGER NOT NULL, PRIMARY KEY (playlist_id, position));\
                 CREATE TABLE pending_tracks (id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL, \
                   title TEXT NOT NULL DEFAULT '', artists TEXT NOT NULL DEFAULT '', \
                   album TEXT NOT NULL DEFAULT '', album_artist TEXT NOT NULL DEFAULT '', \
                   genres TEXT NOT NULL DEFAULT '', isrc TEXT NOT NULL DEFAULT '', \
                   cover_url TEXT, release_date TEXT NOT NULL DEFAULT '', \
                   track_number INTEGER, disc_number INTEGER, \
                   source TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '', \
                   added_at INTEGER NOT NULL DEFAULT 0);\
                 PRAGMA user_version = 2;",
            )
            .unwrap();
            old.execute(
                "INSERT INTO playlists (id, name, kind, created_at, updated_at) \
                 VALUES ('p', 'Made for you', 'generated', 1, 1)",
                [],
            )
            .unwrap();
            old.execute(
                "INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES ('p', 'w', 0)",
                [],
            )
            .unwrap();
            old.execute(
                "INSERT INTO pending_tracks (id, playlist_id, title, artists) \
                 VALUES ('w', 'p', 'A pick', '[\"An Artist\"]')",
                [],
            )
            .unwrap();
        }

        let catalog = Catalog::open(&root).unwrap();
        let read = one_playlist(&catalog, "p");
        assert_eq!(read.entries, vec!["w"]);
        assert_eq!(read.pending.len(), 1);
        assert_eq!(read.pending[0].title, "A pick");
        assert_eq!(read.pending[0].artists, vec!["An Artist"]);
        // The new column is there, and the row that predates it still reads.
        assert!(read.pending[0].cover_path.is_none());
        drop(catalog);

        // A stamp that did not land leaves the upgrade to run again.
        {
            let again = Connection::open(&path).unwrap();
            again.execute_batch("PRAGMA user_version = 2;").unwrap();
        }

        let catalog = Catalog::open(&root).unwrap();
        assert_eq!(catalog.playlists().unwrap().len(), 1);
    }
}
