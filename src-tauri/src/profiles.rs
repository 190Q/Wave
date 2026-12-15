use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use base64::Engine;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, State};

const DEFAULT_ID: &str = "default";
const REGISTRY_FILE: &str = "profiles.sqlite3";
static WORK: Mutex<WorkState> = Mutex::new(WorkState { active: 0, switching: false });
static WORK_READY: Condvar = Condvar::new();
static PENDING_SWITCH: Mutex<Option<Switch>> = Mutex::new(None);

struct WorkState {
    active: usize,
    switching: bool,
}

pub struct Work;

impl Work {
    pub fn start() -> Self {
        let mut state = WORK.lock().unwrap_or_else(|error| error.into_inner());
        while state.switching {
            state = WORK_READY.wait(state).unwrap_or_else(|error| error.into_inner());
        }
        state.active += 1;
        Self
    }

    pub fn try_start() -> Result<Self, String> {
        let mut state = WORK.lock().unwrap_or_else(|error| error.into_inner());
        if state.switching {
            return Err("A profile switch is already in progress.".to_string());
        }
        state.active += 1;
        Ok(Self)
    }
}

impl Drop for Work {
    fn drop(&mut self) {
        let mut state = WORK.lock().unwrap_or_else(|error| error.into_inner());
        state.active -= 1;
        WORK_READY.notify_all();
    }
}

pub struct Switch;

impl Switch {
    pub fn start() -> Result<Self, String> {
        let mut state = WORK.lock().unwrap_or_else(|error| error.into_inner());
        if state.switching {
            return Err("A profile switch is already in progress.".to_string());
        }
        if state.active != 0 {
            return Err("Wait for the current library work to finish before switching profiles.".to_string());
        }
        state.switching = true;
        Ok(Self)
    }
}

impl Drop for Switch {
    fn drop(&mut self) {
        if std::thread::panicking() {
            return;
        }
        let mut state = WORK.lock().unwrap_or_else(|error| error.into_inner());
        state.switching = false;
        WORK_READY.notify_all();
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Profile {
    id: String,
    name: String,
    picture: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profiles {
    active_id: String,
    profiles: Vec<Profile>,
    restore_on_switch: bool,
}

pub struct Registry {
    conn: Mutex<Connection>,
    active_id: Mutex<String>,
    generation: AtomicI64,
    startup_restore: AtomicBool,
}

impl Registry {
    pub fn load<R: Runtime>(app: &AppHandle<R>) -> Result<Self, String> {
        let dir = registry_dir(app)?;
        fs::create_dir_all(&dir)
            .map_err(|error| format!("Could not create the profile registry directory: {error}"))?;
        Self::open(&dir.join(REGISTRY_FILE))
    }

    fn open(path: &Path) -> Result<Self, String> {
        let mut conn = Connection::open(path)
            .map_err(|error| format!("Could not open the profile registry: {error}"))?;
        conn.busy_timeout(Duration::from_secs(5)).map_err(|error| error.to_string())?;
        conn.execute_batch(
            "BEGIN IMMEDIATE;
             CREATE TABLE IF NOT EXISTS profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS selection (
                 singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                 active_id TEXT NOT NULL REFERENCES profiles(id),
                 restore_on_switch INTEGER NOT NULL DEFAULT 0,
                 generation INTEGER NOT NULL DEFAULT 0
             );
             INSERT OR IGNORE INTO profiles (id, name) VALUES ('default', 'Default');
             INSERT OR IGNORE INTO selection (singleton, active_id) VALUES (1, 'default');
             COMMIT;
             PRAGMA foreign_keys = ON;"
        ).map_err(|error| format!("Could not prepare the profile registry: {error}"))?;
        {
            let transaction = conn.transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|error| error.to_string())?;
            let has_generation = {
                let mut statement = transaction.prepare("PRAGMA table_info(selection)")
                    .map_err(|error| error.to_string())?;
                let columns = statement.query_map([], |row| row.get::<_, String>(1))
                    .map_err(|error| error.to_string())?;
                let mut found = false;
                for column in columns {
                    if column.map_err(|error| error.to_string())? == "generation" {
                        found = true;
                    }
                }
                found
            };
            if !has_generation {
                transaction.execute("ALTER TABLE selection ADD COLUMN generation INTEGER NOT NULL DEFAULT 0", [])
                    .map_err(|error| format!("Could not upgrade the profile registry: {error}"))?;
            }
            let columns = {
                let mut statement = transaction.prepare("PRAGMA table_info(profiles)")
                    .map_err(|error| error.to_string())?;
                let rows = statement.query_map([], |row| row.get::<_, String>(1))
                    .map_err(|error| error.to_string())?;
                rows.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?
            };
            if !columns.iter().any(|column| column == "position") {
                transaction.execute("ALTER TABLE profiles ADD COLUMN position INTEGER NOT NULL DEFAULT 0", [])
                    .map_err(|error| format!("Could not upgrade the profile registry: {error}"))?;
                transaction.execute("UPDATE profiles SET position = rowid", [])
                    .map_err(|error| format!("Could not order profiles: {error}"))?;
            }
            if !columns.iter().any(|column| column == "picture") {
                transaction.execute("ALTER TABLE profiles ADD COLUMN picture TEXT", [])
                    .map_err(|error| format!("Could not upgrade the profile registry: {error}"))?;
            }
            transaction.commit().map_err(|error| error.to_string())?;
        }
        let (active_id, startup_restore, generation): (String, bool, i64) = conn.query_row(
            "SELECT profiles.id, selection.restore_on_switch, selection.generation FROM selection JOIN profiles ON profiles.id = selection.active_id WHERE singleton = 1",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).map_err(|error| format!("Could not read the selected profile: {error}"))?;
        if !valid_id(&active_id) {
            return Err("The selected profile ID is invalid.".to_string());
        }
        Ok(Self {
            conn: Mutex::new(conn),
            active_id: Mutex::new(active_id),
            generation: AtomicI64::new(generation),
            startup_restore: AtomicBool::new(startup_restore),
        })
    }

    fn snapshot(&self) -> Result<Profiles, String> {
        let active_id = self.active_id();
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let mut statement = conn.prepare("SELECT id, name, picture FROM profiles ORDER BY position, rowid")
            .map_err(|error| format!("Could not read profiles: {error}"))?;
        let profiles = statement.query_map([], |row| Ok(Profile {
            id: row.get(0)?,
            name: row.get(1)?,
            picture: row.get(2)?,
        })).map_err(|error| format!("Could not read profiles: {error}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("Could not read profiles: {error}"))?;
        if profiles.iter().any(|profile| !valid_id(&profile.id)) {
            return Err("The profile registry contains an invalid ID.".to_string());
        }
        let (selected, restore, generation): (String, bool, i64) = conn.query_row(
            "SELECT active_id, restore_on_switch, generation FROM selection WHERE singleton = 1",
            [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).map_err(|error| format!("Could not read the selected profile: {error}"))?;
        Ok(Profiles {
            active_id: active_id.clone(),
            profiles,
            restore_on_switch: selected == active_id
                && generation == self.generation.load(Ordering::Relaxed) && restore,
        })
    }

    fn create(&self, name: &str) -> Result<Profiles, String> {
        let name = valid_name(name)?;
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        conn.execute("INSERT INTO profiles (id, name, position) VALUES (?1, ?2, (SELECT COALESCE(MAX(position), 0) + 1 FROM profiles))",
            params![crate::identity::new_id(), name])
            .map_err(|error| format!("Could not create the profile: {error}"))?;
        drop(conn);
        self.snapshot()
    }

    fn reorder(&self, ids: &[String]) -> Result<Profiles, String> {
        let mut conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let transaction = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let existing = {
            let mut statement = transaction.prepare("SELECT id FROM profiles")
                .map_err(|error| error.to_string())?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?;
            rows.collect::<Result<std::collections::HashSet<_>, _>>().map_err(|error| error.to_string())?
        };
        let requested: std::collections::HashSet<_> = ids.iter().cloned().collect();
        if requested.len() != ids.len() || requested != existing {
            return Err("The profiles changed; refresh and try again.".to_string());
        }
        for (position, id) in ids.iter().enumerate() {
            transaction.execute("UPDATE profiles SET position = ?1 WHERE id = ?2", params![position as i64, id])
                .map_err(|error| format!("Could not reorder profiles: {error}"))?;
        }
        transaction.commit().map_err(|error| error.to_string())?;
        drop(conn);
        self.snapshot()
    }

    fn set_picture(&self, id: &str, picture: Option<String>) -> Result<Profiles, String> {
        if let Some(data) = picture.as_deref() {
            let encoded = data.strip_prefix("data:image/png;base64,")
                .ok_or("The profile picture is invalid.")?;
            if encoded.len() > 700_000 {
                return Err("The profile picture is too large.".to_string());
            }
            let bytes = base64::engine::general_purpose::STANDARD.decode(encoded)
                .map_err(|_| "The profile picture is invalid.")?;
            if image::guess_format(&bytes).ok() != Some(image::ImageFormat::Png) {
                return Err("The profile picture is invalid.".to_string());
            }
            let image = crate::artwork::decode_cover(&bytes)
                .map_err(|_| "The profile picture is invalid.")?;
            if image.width() > 256 || image.height() > 256 {
                return Err("The profile picture is too large.".to_string());
            }
        }
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let changed = conn.execute("UPDATE profiles SET picture = ?1 WHERE id = ?2", params![picture, id])
            .map_err(|error| format!("Could not save the profile picture: {error}"))?;
        if changed == 0 {
            return Err("The profile no longer exists.".to_string());
        }
        drop(conn);
        self.snapshot()
    }

    fn delete(&self, id: &str) -> Result<Profiles, String> {
        if id == DEFAULT_ID {
            return Err("The default profile cannot be deleted.".to_string());
        }
        if !valid_id(id) {
            return Err("The profile no longer exists.".to_string());
        }
        let active_id = self.active_id();
        let mut conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let transaction = conn.transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let selected: String = transaction.query_row(
            "SELECT active_id FROM selection WHERE singleton = 1", [], |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        if id == selected || id == active_id {
            return Err("Switch to another profile before deleting this one.".to_string());
        }
        let changed = transaction.execute("DELETE FROM profiles WHERE id = ?1", [id])
            .map_err(|error| format!("Could not delete the profile: {error}"))?;
        if changed == 0 {
            return Err("The profile no longer exists.".to_string());
        }
        transaction.commit().map_err(|error| error.to_string())?;
        drop(conn);
        self.snapshot()
    }

    fn rename(&self, id: &str, name: &str) -> Result<Profiles, String> {
        let name = valid_name(name)?;
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let changed = conn.execute("UPDATE profiles SET name = ?1 WHERE id = ?2", params![name, id])
            .map_err(|error| format!("Could not rename the profile: {error}"))?;
        if changed == 0 {
            return Err("The profile no longer exists.".to_string());
        }
        drop(conn);
        self.snapshot()
    }

    fn check_target(&self, id: &str) -> Result<(), String> {
        if !valid_id(id) {
            return Err("The profile no longer exists.".to_string());
        }
        let active_id = self.active_id();
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM profiles WHERE id = ?1)", [id], |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        let (selected, generation): (String, i64) = conn.query_row(
            "SELECT active_id, generation FROM selection WHERE singleton = 1", [], |row| Ok((row.get(0)?, row.get(1)?)),
        ).map_err(|error| error.to_string())?;
        if selected != active_id || generation != self.generation.load(Ordering::Relaxed) {
            return Err("The selected profile has changed; restart Wave before switching.".to_string());
        }
        if !exists {
            return Err("The profile no longer exists.".to_string());
        }
        Ok(())
    }

    pub fn select(&self, id: &str) -> Result<bool, String> {
        let active_id = self.active_id();
        let mut conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let transaction = conn.transaction().map_err(|error| error.to_string())?;
        let exists: Option<String> = transaction.query_row(
            "SELECT id FROM profiles WHERE id = ?1", [id], |row| row.get(0),
        ).optional().map_err(|error| error.to_string())?;
        if exists.is_none() || !valid_id(id) {
            return Err("The profile no longer exists.".to_string());
        }
        let generation = self.generation.load(Ordering::Relaxed);
        let previous: bool = transaction.query_row(
            "SELECT restore_on_switch FROM selection WHERE singleton = 1 AND active_id = ?1 AND generation = ?2",
            params![active_id, generation], |row| row.get(0),
        ).optional().map_err(|error| error.to_string())?
            .ok_or_else(|| "The selected profile has changed; restart Wave before switching.".to_string())?;
        transaction.execute(
            "UPDATE selection SET active_id = ?1, restore_on_switch = 1, generation = generation + 1 WHERE singleton = 1 AND active_id = ?2 AND generation = ?3",
            params![id, active_id, generation],
        ).map_err(|error| error.to_string())?;
        transaction.commit().map_err(|error| format!("Could not select the profile: {error}"))?;
        Ok(previous)
    }

    fn rollback(&self, target: &str, previous: bool) -> Result<(), String> {
        let active_id = self.active_id();
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let generation = self.generation.load(Ordering::Relaxed);
        let changed = conn.execute(
            "UPDATE selection SET active_id = ?1, restore_on_switch = ?2, generation = generation + 1 WHERE singleton = 1 AND active_id = ?3 AND generation = ?4",
            params![active_id, previous, target, generation + 1],
        ).map_err(|error| format!("Could not restore the previous profile: {error}"))?;
        if changed == 0 {
            return Err("The selected profile changed while the switch was being cancelled.".to_string());
        }
        self.generation.store(generation + 2, Ordering::Relaxed);
        Ok(())
    }

    pub fn startup_restore(&self) -> bool {
        self.startup_restore.load(Ordering::Relaxed)
    }

    fn active_id(&self) -> String {
        self.active_id.lock().unwrap_or_else(|error| error.into_inner()).clone()
    }

    fn commit(&self, id: &str) {
        *self.active_id.lock().unwrap_or_else(|error| error.into_inner()) = id.to_string();
        self.generation.fetch_add(1, Ordering::Relaxed);
        self.startup_restore.store(true, Ordering::Relaxed);
    }

    fn acknowledge(&self) -> Result<(), String> {
        let active_id = self.active_id();
        let conn = self.conn.lock().unwrap_or_else(|error| error.into_inner());
        let changed = conn.execute(
            "UPDATE selection SET restore_on_switch = 0 WHERE singleton = 1 AND active_id = ?1 AND generation = ?2",
            params![active_id, self.generation.load(Ordering::Relaxed)],
        ).map_err(|error| format!("Could not acknowledge the profile switch: {error}"))?;
        if changed == 0 {
            return Err("The selected profile has changed.".to_string());
        }
        self.startup_restore.store(false, Ordering::Relaxed);
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    id == DEFAULT_ID || uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id)
}

fn valid_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control) {
        return Err("Enter a profile name of up to 100 characters.".to_string());
    }
    Ok(name)
}

pub fn scoped(base: PathBuf, id: &str) -> PathBuf {
    if id == DEFAULT_ID { base } else { base.join("profiles").join(id) }
}

fn registry_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    #[cfg(desktop)]
    if crate::dev_library::shared() {
        return crate::dev_library::installed_data_dir(app);
    }
    app.path().app_data_dir().map_err(|error| format!("Could not locate profile data: {error}"))
}

pub fn active_id<R: Runtime>(app: &AppHandle<R>) -> String {
    app.state::<Registry>().active_id()
}

pub fn data_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let base = app.path().app_data_dir().map_err(|error| error.to_string())?;
    Ok(scoped(base, &active_id(app)))
}

pub fn config_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let base = app.path().app_config_dir().map_err(|error| error.to_string())?;
    Ok(scoped(base, &active_id(app)))
}

pub fn cache_dir<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let base = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    Ok(scoped(base, &active_id(app)))
}

pub fn secure_key<R: Runtime>(app: &AppHandle<R>, key: &str) -> String {
    let id = active_id(app);
    if id == DEFAULT_ID { key.to_string() } else { format!("{key}-{id}") }
}

#[tauri::command]
pub fn get_profiles(registry: State<'_, Registry>) -> Result<Profiles, String> {
    registry.snapshot()
}

#[tauri::command]
pub fn create_profile(registry: State<'_, Registry>, name: String) -> Result<Profiles, String> {
    registry.create(&name)
}

#[tauri::command]
pub fn rename_profile(registry: State<'_, Registry>, profile_id: String, name: String) -> Result<Profiles, String> {
    registry.rename(&profile_id, &name)
}

#[tauri::command]
pub fn reorder_profiles(registry: State<'_, Registry>, profile_ids: Vec<String>) -> Result<Profiles, String> {
    registry.reorder(&profile_ids)
}

#[tauri::command]
pub fn set_profile_picture(registry: State<'_, Registry>, profile_id: String, picture: Option<String>) -> Result<Profiles, String> {
    registry.set_picture(&profile_id, picture)
}

#[tauri::command]
pub fn delete_profile(registry: State<'_, Registry>, profile_id: String) -> Result<Profiles, String> {
    registry.delete(&profile_id)
}

#[tauri::command]
pub async fn switch_profile(app: AppHandle, profile_id: String) -> Result<(), String> {
    let switch = Switch::start()?;
    tauri::async_runtime::spawn_blocking(move || switch_to(&app, &profile_id, switch))
        .await.map_err(|error| format!("PROFILE_SWITCH_RESTART_REQUIRED: The profile switch stopped unexpectedly: {error}"))?
}

struct PreparedProfile {
    store: crate::state::Store,
    analytics: crate::analytics::Analytics,
    catalog: crate::catalog::Catalog,
}

#[cfg(desktop)]
fn lock_profile_directory(data: &Path, id: &str) -> Result<fs::File, String> {
    let parent = data.parent().ok_or("Could not locate the profile directory.")?;
    fs::create_dir_all(parent).map_err(|error| format!("Could not prepare the profile: {error}"))?;
    let lock = fs::OpenOptions::new().read(true).write(true).create(true)
        .open(parent.join(format!(".{id}.lock")))
        .map_err(|error| format!("Could not prepare the profile: {error}"))?;
    lock.try_lock().map_err(|_| "This profile is being prepared by another Wave window. Try again shortly.".to_string())?;
    Ok(lock)
}

#[cfg(desktop)]
pub(crate) fn lock_profile_initialisation(app: &AppHandle, id: &str) -> Result<Option<fs::File>, String> {
    if id == DEFAULT_ID {
        return Ok(None);
    }
    let root = crate::library::root_for_profile(app, id)?;
    let data = root.parent().ok_or("Could not locate the profile directory.")?;
    lock_profile_directory(data, id).map(Some)
}

#[cfg(desktop)]
fn shared_profile_initialising(data: &Path, id: &str) -> Result<Option<PathBuf>, String> {
    let parent = data.parent().ok_or("Could not locate the profile directory.")?;
    let marker = parent.join(format!(".{id}.initialising"));
    if data.exists() {
        return Ok(marker.is_file().then_some(marker));
    }
    fs::create_dir_all(parent).map_err(|error| format!("Could not prepare the profile: {error}"))?;
    let claimed = match fs::OpenOptions::new().write(true).create_new(true).open(&marker) {
        Ok(_) => true,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => false,
        Err(error) => return Err(format!("Could not prepare the profile: {error}")),
    };
    match fs::create_dir(data) {
        Ok(()) => Ok(Some(marker)),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists && !claimed => Ok(Some(marker)),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(marker);
            Ok(None)
        }
        Err(error) => Err(format!("Could not prepare the profile: {error}")),
    }
}

fn prepare_profile(app: &AppHandle, id: &str) -> Result<PreparedProfile, String> {
    #[cfg(desktop)]
    let _profile_lock = lock_profile_initialisation(app, id)?;
    let root = crate::library::root_for_profile(app, id)?;
    let store = crate::state::Store::load_profile(app, id)?;
    #[cfg(desktop)]
    let shared = crate::dev_library::shared();
    #[cfg(not(desktop))]
    let shared = false;
    let data = if shared {
        root.parent().ok_or("Could not locate the profile directory.")?.to_path_buf()
    } else {
        scoped(app.path().app_data_dir().map_err(|error| error.to_string())?, id)
    };
    #[cfg(desktop)]
    let marker = if shared && id != DEFAULT_ID {
        shared_profile_initialising(&data, id)?
    } else {
        None
    };
    #[cfg(desktop)]
    let fresh_shared = marker.is_some();
    #[cfg(not(desktop))]
    let fresh_shared = false;

    if !shared || fresh_shared {
        for name in [crate::library::SONGS_DIR, crate::library::CONFIG_DIR] {
            fs::create_dir_all(root.join(name))
                .map_err(|error| format!("Could not prepare the profile library: {error}"))?;
        }
    }
    #[cfg(desktop)]
    let (catalog, analytics) = if shared && !fresh_shared {
        (
            crate::catalog::Catalog::open_shared(&root)
                .map_err(|error| format!("The target shared library cannot be opened: {error}"))?,
            crate::analytics::Analytics::open_shared(&data)
                .map_err(|error| format!("The target shared listening record cannot be opened: {error}"))?,
        )
    } else {
        (crate::catalog::Catalog::open(&root)?, crate::analytics::Analytics::open_dir(&data)?)
    };
    #[cfg(not(desktop))]
    let (catalog, analytics) =
        (crate::catalog::Catalog::open(&root)?, crate::analytics::Analytics::open_dir(&data)?);

    if !shared || fresh_shared {
        let config = scoped(app.path().app_config_dir().map_err(|error| error.to_string())?, id);
        fs::create_dir_all(&config).map_err(|error| format!("Could not prepare profile settings: {error}"))?;
        let state_path = config.join("state.json");
        crate::migrate::upgrade(&root, &catalog, Some(&state_path), |tracks, playlists| {
            crate::state::remap_ids_at(&store, &state_path, tracks, playlists)?;
            analytics.remap_track_ids(tracks)
        })?;
        crate::library::recover_metadata_edits(&root, &catalog);
        crate::library_update::initialise(&catalog)?;
    }
    #[cfg(desktop)]
    if let Some(marker) = marker {
        fs::remove_file(marker).map_err(|error| format!("Could not finish preparing the profile: {error}"))?;
    }
    app.asset_protocol_scope().allow_directory(&root, true)
        .map_err(|error| format!("Could not allow the profile library: {error}"))?;
    Ok(PreparedProfile { store, analytics, catalog })
}

#[tauri::command]
pub async fn finish_profile_switch(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut pending = PENDING_SWITCH.lock().unwrap_or_else(|error| error.into_inner());
        if pending.is_some() {
            #[cfg(target_os = "android")]
            app.state::<crate::media_session::Session>().resume_profile_switch()?;
            pending.take();
        }
        #[cfg(not(target_os = "android"))]
        let _ = app;
        Ok(())
    }).await.map_err(|error| format!("The profile transition stopped unexpectedly: {error}"))?
}

fn switch_to(app: &AppHandle, id: &str, switch: Switch) -> Result<(), String> {
    let registry = app.state::<Registry>();
    registry.check_target(id)?;
    if registry.active_id() == id {
        return Ok(());
    }
    let prepared = prepare_profile(app, id)?;

    #[cfg(target_os = "android")]
    let mobile = app.state::<crate::media_session::Session>();
    #[cfg(target_os = "android")]
    {
        let result = mobile.prepare_profile_switch(&registry.active_id())
            .and_then(|snapshot| checkpoint_android(app, &snapshot));
        if let Err(error) = result {
            return cancel_android_switch(&mobile, switch, error);
        }
    }
    #[cfg(target_os = "linux")]
    if let Some(player) = app.try_state::<crate::linux_playback::NativePlayback>() {
        player.checkpoint_for_profile_switch()?;
    }
    if let Err(error) = app.state::<crate::state::Store>().save(app) {
        #[cfg(target_os = "android")]
        return cancel_android_switch(&mobile, switch, error);
        #[cfg(not(target_os = "android"))]
        return Err(error);
    }
    let previous = match registry.select(id) {
        Ok(previous) => previous,
        Err(error) => {
            #[cfg(target_os = "android")]
            return cancel_android_switch(&mobile, switch, error);
            #[cfg(not(target_os = "android"))]
            return Err(error);
        }
    };

    #[cfg(target_os = "android")]
    {
        if let Err(error) = mobile.finish_profile_switch() {
            match registry.rollback(id, previous) {
                Ok(()) => return cancel_android_switch(&mobile, switch, error),
                Err(rollback) => {
                    std::mem::forget(switch);
                    return Err(format!("PROFILE_SWITCH_RESTART_REQUIRED: {error}. {rollback}"));
                }
            }
        }
    }
    #[cfg(not(target_os = "android"))]
    let _ = previous;
    #[cfg(target_os = "linux")]
    if let Some(player) = app.try_state::<crate::linux_playback::NativePlayback>() {
        player.reset_for_profile_switch();
    }

    let store = app.state::<crate::state::Store>();
    let before = store.snapshot().settings;
    let after = prepared.store.snapshot().settings;
    crate::tidal_auth::cancel_profile_sign_in();
    crate::spotify_web_auth::change_profile();
    if let Some(presence) = app.try_state::<crate::presence::Presence>() {
        presence.show(None);
    }
    registry.commit(id);
    store.replace(prepared.store);
    app.state::<crate::catalog::Catalog>().replace(prepared.catalog);
    app.state::<crate::analytics::Analytics>().replace(prepared.analytics);
    crate::source::watch_config(app);
    crate::state::apply_profile_settings(app, &store, &before, &after);
    #[cfg(desktop)]
    if let Some(presence) = app.try_state::<crate::presence::Presence>() {
        presence.refresh_discord();
    }
    if before.local_api_enabled {
        app.state::<crate::api::Api>().shutdown();
    }
    if after.local_api_enabled {
        if let Err(error) = app.state::<crate::api::Api>().set_enabled(app, true) {
            eprintln!("The local API could not start for the selected profile: {error}");
        }
    }
    *PENDING_SWITCH.lock().unwrap_or_else(|error| error.into_inner()) = Some(switch);
    Ok(())
}

#[cfg(target_os = "android")]
fn cancel_android_switch(mobile: &crate::media_session::Session, switch: Switch, error: String) -> Result<(), String> {
    if let Err(cancel) = mobile.cancel_profile_switch() {
        std::mem::forget(switch);
        return Err(format!("PROFILE_SWITCH_RESTART_REQUIRED: {error}. {cancel}"));
    }
    Err(error)
}

#[cfg(any(target_os = "android", test))]
fn android_playback(snapshot: &serde_json::Value) -> Result<Option<crate::state::Playback>, String> {
    if snapshot.get("live").and_then(|value| value.as_bool()) != Some(true) {
        return Ok(None);
    }
    let current = snapshot.get("currentId").and_then(|value| value.as_str())
        .ok_or_else(|| "Android playback returned an invalid current song.".to_string())?;
    let mut playback: crate::state::Playback = serde_json::from_value(
        snapshot.get("playback").cloned().ok_or_else(|| "Android playback returned no queue.".to_string())?,
    ).map_err(|error| format!("Android playback returned an invalid queue: {error}"))?;
    if playback.order.get(playback.cursor).map(String::as_str) != Some(current) {
        return Err("Android playback returned an inconsistent queue.".to_string());
    }
    playback.position_ms = snapshot.get("positionMs").and_then(|value| value.as_u64())
        .ok_or_else(|| "Android playback returned an invalid position.".to_string())?;
    Ok(Some(playback))
}

#[cfg(target_os = "android")]
fn checkpoint_android(app: &AppHandle, snapshot: &serde_json::Value) -> Result<(), String> {
    if let Some(playback) = android_playback(snapshot)? {
        app.state::<crate::state::Store>().update_saved(app, |state| {
            state.session.playback = playback;
        })?;
    }
    Ok(())
}

#[tauri::command]
pub fn acknowledge_profile_switch(registry: State<'_, Registry>) -> Result<(), String> {
    registry.acknowledge()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn switching_blocks_active_and_new_work() {
        let work = Work::try_start().unwrap();
        assert!(Switch::start().is_err());
        drop(work);
        let switch = Switch::start().unwrap();
        assert!(Work::try_start().is_err());
        assert!(Switch::start().is_err());
        drop(switch);
        assert!(Work::try_start().is_ok());

        let result = std::panic::catch_unwind(|| {
            let _switch = Switch::start().unwrap();
            panic!("Profile switch failed");
        });
        let fenced = Work::try_start().is_err();
        let mut state = WORK.lock().unwrap_or_else(|error| error.into_inner());
        state.switching = false;
        WORK_READY.notify_all();
        drop(state);
        assert!(result.is_err());
        assert!(fenced);
    }

    #[cfg(desktop)]
    #[test]
    fn shared_profile_initialisation_can_be_retried_without_claiming_existing_data() {
        let dir = tempfile::tempdir().unwrap();
        let id = crate::identity::new_id();
        let data = dir.path().join(&id);
        let lock = lock_profile_directory(&data, &id).unwrap();
        assert!(lock_profile_directory(&data, &id).is_err());
        let marker = shared_profile_initialising(&data, &id).unwrap().unwrap();
        assert!(data.is_dir());
        assert_eq!(shared_profile_initialising(&data, &id).unwrap(), Some(marker.clone()));
        fs::remove_file(marker).unwrap();
        fs::write(data.join("existing"), b"keep").unwrap();
        assert!(shared_profile_initialising(&data, &id).unwrap().is_none());
        assert_eq!(fs::read(data.join("existing")).unwrap(), b"keep");
        drop(lock);
        assert!(lock_profile_directory(&data, &id).is_ok());
    }

    #[test]
    fn registry_can_switch_back_and_forth_in_the_same_process() {
        let dir = tempfile::tempdir().unwrap();
        let registry = Registry::open(&dir.path().join(REGISTRY_FILE)).unwrap();
        let id = registry.create("Second").unwrap().profiles[1].id.clone();
        registry.select(&id).unwrap();
        registry.commit(&id);
        assert_eq!(registry.snapshot().unwrap().active_id, id);
        registry.acknowledge().unwrap();
        registry.select(DEFAULT_ID).unwrap();
        registry.commit(DEFAULT_ID);
        assert_eq!(registry.snapshot().unwrap().active_id, DEFAULT_ID);
        assert!(registry.snapshot().unwrap().restore_on_switch);
    }

    #[test]
    fn registry_pins_profiles_and_keeps_switch_marker_until_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REGISTRY_FILE);
        let first = Registry::open(&path).unwrap();
        let created = first.create("  Household  ").unwrap();
        assert_eq!(created.active_id, DEFAULT_ID);
        assert_eq!(created.profiles[1].name, "Household");
        let id = created.profiles[1].id.clone();
        assert!(valid_id(&id));
        first.select(&id).unwrap();
        assert_eq!(first.snapshot().unwrap().active_id, DEFAULT_ID);
        assert!(!first.snapshot().unwrap().restore_on_switch);
        assert!(first.acknowledge().is_err());
        let next = Registry::open(&path).unwrap();
        assert_eq!(next.snapshot().unwrap().active_id, id);
        assert!(next.snapshot().unwrap().restore_on_switch);
        assert!(Registry::open(&path).unwrap().snapshot().unwrap().restore_on_switch);
        next.acknowledge().unwrap();
        assert!(!Registry::open(&path).unwrap().snapshot().unwrap().restore_on_switch);
        assert!(next.select("../outside").is_err());
    }

    #[test]
    fn default_paths_are_unchanged_and_names_never_form_paths() {
        let base = PathBuf::from("data");
        let id = crate::identity::new_id();
        assert_eq!(scoped(base.clone(), DEFAULT_ID), base);
        assert_eq!(scoped(base.clone(), &id), base.join("profiles").join(id));
        assert!(valid_name(" ").is_err());
        assert!(valid_name("name\nother").is_err());
    }

    #[test]
    fn stale_registry_cannot_replace_or_acknowledge_a_new_selection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REGISTRY_FILE);
        let first = Registry::open(&path).unwrap();
        let id = first.create("Second").unwrap().profiles[1].id.clone();
        let stale = Registry::open(&path).unwrap();
        let previous = first.select(&id).unwrap();
        assert!(stale.select(DEFAULT_ID).is_err());
        assert!(stale.acknowledge().is_err());
        first.rollback(&id, previous).unwrap();
        assert!(first.check_target(&id).is_ok());
        let restored = Registry::open(&path).unwrap().snapshot().unwrap();
        assert_eq!(restored.active_id, DEFAULT_ID);
        assert!(!restored.restore_on_switch);
    }

    #[test]
    fn stale_process_cannot_acknowledge_after_returning_to_its_profile() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REGISTRY_FILE);
        let first = Registry::open(&path).unwrap();
        let id = first.create("Second").unwrap().profiles[1].id.clone();
        first.select(&id).unwrap();
        let second = Registry::open(&path).unwrap();
        second.select(DEFAULT_ID).unwrap();
        assert!(first.acknowledge().is_err());
        assert!(first.select(&id).is_err());
        assert!(Registry::open(&path).unwrap().snapshot().unwrap().restore_on_switch);
    }

    #[test]
    fn existing_registry_gains_a_selection_generation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REGISTRY_FILE);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL);
             CREATE TABLE selection (singleton INTEGER PRIMARY KEY, active_id TEXT NOT NULL, restore_on_switch INTEGER NOT NULL DEFAULT 0);
             INSERT INTO profiles VALUES ('default', 'Default');
             INSERT INTO selection VALUES (1, 'default', 1);",
        ).unwrap();
        drop(conn);
        let registry = Registry::open(&path).unwrap();
        assert!(registry.snapshot().unwrap().restore_on_switch);
        registry.acknowledge().unwrap();
    }

    #[test]
    fn profile_management_persists_and_protects_selected_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(REGISTRY_FILE);
        let registry = Registry::open(&path).unwrap();
        let id = registry.create("Second").unwrap().profiles[1].id.clone();
        registry.reorder(&[id.clone(), DEFAULT_ID.to_string()]).unwrap();
        assert!(registry.reorder(&[id.clone(), id.clone()]).is_err());
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(2, 2).write_to(&mut png, image::ImageFormat::Png).unwrap();
        let picture = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png.into_inner()));
        registry.set_picture(&id, Some(picture.clone())).unwrap();
        assert!(registry.set_picture(&id, Some("data:image/png;base64,YmFk".to_string())).is_err());
        let reopened = Registry::open(&path).unwrap().snapshot().unwrap();
        assert_eq!(reopened.profiles[0].id, id);
        assert_eq!(reopened.profiles[0].picture.as_deref(), Some(picture.as_str()));
        assert!(registry.delete(DEFAULT_ID).is_err());
        registry.select(&id).unwrap();
        assert!(registry.delete(&id).is_err());
        registry.rollback(&id, false).unwrap();
        assert_eq!(registry.delete(&id).unwrap().profiles.len(), 1);
    }

    #[test]
    fn android_checkpoint_keeps_the_frontend_fallback_and_validates_live_queue() {
        let fallback = serde_json::json!({ "live": false });
        assert!(android_playback(&fallback).unwrap().is_none());
        let mut live = serde_json::json!({
            "live": true,
            "currentId": "song",
            "positionMs": 1234,
            "playback": { "order": ["song"], "cursor": 0, "positionMs": 50 }
        });
        let playback = android_playback(&live).unwrap().unwrap();
        assert_eq!(playback.order, vec!["song"]);
        assert_eq!(playback.position_ms, 1234);
        live["currentId"] = "other".into();
        assert!(android_playback(&live).is_err());
    }
}
