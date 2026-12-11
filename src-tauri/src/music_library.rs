//! The phone's own music, permissions, and content URI metadata.
//!
//! All of that is behind Android's own APIs, so it lives in a Kotlin plugin
//! beside the app, at gen/android/app/src/main/java/com/wave/app/
//! MusicLibraryPlugin.kt. This module is the Rust half of it.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{Manager, Wry};
use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

/// Where the Kotlin plugin lives, and what it is called.
const PLUGIN_PACKAGE: &str = "com.wave.app";
const PLUGIN_CLASS: &str = "MusicLibraryPlugin";

/// The name the plugin is registered under.
const PLUGIN_NAME: &str = "wave-music-library";

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
static SESSION: OnceLock<String> = OnceLock::new();

#[derive(Debug)]
pub struct AudioPath {
    path: PathBuf,
    _registration: Option<crate::audio_io::Registration>,
    metadata: Option<fs::Metadata>,
}

impl From<PathBuf> for AudioPath {
    fn from(path: PathBuf) -> Self {
        Self { path, _registration: None, metadata: None }
    }
}

impl AudioPath {
    pub fn metadata(&self) -> std::io::Result<fs::Metadata> {
        match &self.metadata {
            Some(metadata) => Ok(metadata.clone()),
            None => crate::audio_io::metadata(&self.path),
        }
    }
}

impl Deref for AudioPath {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for AudioPath {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

pub fn open_content(root: &Path, uri: &str, name: &str) -> Result<AudioPath, String> {
    let extension = Path::new(name).extension().and_then(|value| value.to_str())
        .filter(|extension| crate::library::AUDIO_EXTENSIONS.iter().any(|known| extension.eq_ignore_ascii_case(known)))
        .ok_or_else(|| "the audio file has no supported extension".to_string())?;
    let dir = root.join(crate::library::CONFIG_DIR).join("content-links")
        .join(SESSION.get_or_init(crate::identity::new_id));
    fs::create_dir_all(&dir).map_err(|e| format!("could not prepare the audio: {e}"))?;
    let path = dir.join(format!("{}.{}", crate::identity::new_id(), extension));
    open_content_at(uri, &path)
}

pub fn open_content_at(uri: &str, path: &Path) -> Result<AudioPath, String> {
    let mut file = open_source(uri)?;
    let metadata = file.metadata().ok().filter(|metadata| metadata.is_file());
    if metadata.is_none() || file.seek(SeekFrom::Current(0)).is_err() {
        return Err("The selected provider does not offer seekable audio. Choose a local file instead.".to_string());
    }
    let uri = uri.to_string();
    let registration = crate::audio_io::register(path.to_path_buf(), move || {
        open_source(&uri).map_err(std::io::Error::other)
    }).map_err(|e| format!("could not prepare the original audio: {e}"))?;
    Ok(AudioPath { path: path.to_path_buf(), _registration: Some(registration), metadata })
}

fn open_source(uri: &str) -> Result<File, String> {
    let app = APP.get().ok_or_else(|| "the phone's music library is not loaded".to_string())?;
    let mut options = OpenOptions::new();
    options.read(true);
    let source = FilePath::from_str(uri).map_err(|e| format!("invalid audio URI: {e}"))?;
    app.fs().open(source, options)
        .map_err(|e| format!("could not open the original audio: {e}"))
}

pub fn replace_content(
    uri: &str,
    original: &Path,
    stamp: crate::identity::Stamp,
    hash: &str,
    edited: &Path,
    backup: &Path,
) -> Result<(), String> {
    let app = APP.get().ok_or_else(|| "the phone's music library is not loaded".to_string())?;
    let writable = app.state::<MusicLibrary>().writable_uri(uri)?;
    if crate::identity::stamp_of(original)? != stamp || crate::identity::content_hash(original)? != hash {
        return Err("The song changed while permission was being requested. Try again.".to_string());
    }
    let source = FilePath::from_str(&writable).map_err(|e| format!("invalid audio URI: {e}"))?;
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    let mut file = app.fs().open(source, options)
        .map_err(|e| format!("Could not open the original audio for editing: {e}"))?;
    replace_open_file(&mut file, hash, edited, backup)
}

fn replace_open_file(file: &mut File, hash: &str, edited: &Path, backup: &Path) -> Result<(), String> {
    if hash_file(file)? != hash {
        return Err("The selected audio no longer matches the original song.".to_string());
    }
    let expected = crate::identity::content_hash(edited)?;
    let size = file.metadata().map_err(|e| format!("Could not inspect the original audio: {e}"))?.len();
    file.set_len(size).map_err(|e| format!("This provider cannot resize the original audio: {e}"))?;
    file.sync_all().map_err(|e| format!("This provider cannot sync the original audio: {e}"))?;
    let result = write_file(file, edited).and_then(|()| {
        if hash_file(file)? != expected {
            return Err("The provider did not save the complete edited audio.".to_string());
        }
        Ok(())
    });
    if let Err(error) = result {
        let restored = write_file(file, backup).and_then(|()| {
            if hash_file(file)? == hash { Ok(()) } else { Err("The backup could not be verified.".to_string()) }
        });
        return match restored {
            Ok(()) => Err(format!("Could not save the edited audio: {error}. The original was restored.")),
            Err(restore_error) => Err(format!(
                "Could not save or restore the original audio: {error}; {restore_error}. A backup is at {}.",
                backup.display()
            )),
        };
    }
    Ok(())
}

fn hash_file(file: &mut File) -> Result<String, String> {
    file.seek(SeekFrom::Start(0)).map_err(|e| format!("Could not seek the original audio: {e}"))?;
    let mut hasher = crate::identity::Hasher::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|e| format!("Could not read the original audio: {e}"))?;
        if count == 0 {
            return Ok(hasher.finish());
        }
        hasher.update(&buffer[..count]);
    }
}

fn write_file(file: &mut File, source: &Path) -> Result<(), String> {
    let mut input = File::open(source).map_err(|e| format!("Could not read the prepared audio: {e}"))?;
    file.seek(SeekFrom::Start(0)).map_err(|e| format!("Could not seek the original audio: {e}"))?;
    let bytes = std::io::copy(&mut input, &mut *file)
        .map_err(|e| format!("Could not write the original audio: {e}"))?;
    file.set_len(bytes).map_err(|e| format!("Could not finish the original audio: {e}"))?;
    file.sync_all().map_err(|e| format!("Could not sync the original audio: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_replacement_verifies_access_and_writes_complete_audio() {
        let dir = tempfile::tempdir().unwrap();
        let original = dir.path().join("original.wav");
        let backup = dir.path().join("backup.wav");
        let edited = dir.path().join("edited.wav");
        fs::write(&original, b"original audio").unwrap();
        fs::copy(&original, &backup).unwrap();
        fs::write(&edited, b"edited").unwrap();
        let hash = crate::identity::content_hash(&original).unwrap();

        let mut readonly = File::open(&original).unwrap();
        assert!(replace_open_file(&mut readonly, &hash, &edited, &backup).is_err());
        assert_eq!(fs::read(&original).unwrap(), b"original audio");
        let mut writable = fs::OpenOptions::new().read(true).write(true).open(&original).unwrap();
        assert!(replace_open_file(&mut writable, "different", &edited, &backup).is_err());
        assert_eq!(fs::read(&original).unwrap(), b"original audio");
        replace_open_file(&mut writable, &hash, &edited, &backup).unwrap();
        assert_eq!(fs::read(&original).unwrap(), b"edited");
        assert_eq!(fs::read(&backup).unwrap(), b"original audio");
    }
}

#[derive(Debug, Deserialize)]
struct Granted {
    granted: bool,
}

#[derive(Debug, Deserialize)]
struct MusicFiles {
    files: Vec<MusicFile>,
}

#[derive(Debug, Deserialize)]
struct PickedFiles {
    files: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct MusicFile {
    pub uri: String,
    pub name: String,
    pub mime: Option<String>,
}

/// The names of the picked files, in the order they were asked about.
#[derive(Debug, Deserialize)]
struct Names {
    names: Vec<String>,
}

/// What `names` is called with.
#[derive(Serialize)]
struct Uris<'a> {
    uris: &'a [String],
}

#[derive(Debug, Deserialize)]
struct Folder {
    uri: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FolderFiles {
    files: Vec<FolderFile>,
}

#[derive(Debug, Deserialize)]
pub struct FolderFile {
    pub uri: String,
    pub parent: String,
    pub name: String,
}

#[derive(Serialize)]
struct UriArg<'a> {
    uri: &'a str,
}

/// The Rust half of the Kotlin plugin.
#[derive(Clone)]
pub struct MusicLibrary(PluginHandle<Wry>);

impl MusicLibrary {
    fn writable_uri(&self, uri: &str) -> Result<String, String> {
        self.0
            .run_mobile_plugin::<Folder>("writableUri", UriArg { uri })
            .map_err(|error| format!("Could not get permission to edit the original audio: {error}"))?
            .uri
            .ok_or_else(|| "The original audio was not selected.".to_string())
    }

    /// Asks for the permission to read the phone's audio, and says whether it
    /// was granted. Android 13 and later ask for audio on its own; older
    /// versions ask for the whole of shared storage.
    pub fn request_audio_permission(&self) -> Result<bool, String> {
        self.0
            .run_mobile_plugin::<Granted>("requestAudioPermission", ())
            .map(|answer| answer.granted)
            .map_err(|error| format!("the audio permission could not be asked for: {error}"))
    }

    pub fn music_files(&self) -> Result<Vec<MusicFile>, String> {
        self.0
            .run_mobile_plugin::<MusicFiles>("musicFiles", ())
            .map(|found| found.files)
            .map_err(|error| format!("the phone's music index could not be read: {error}"))
    }

    /// What the system calls each picked file, so the library can name the
    /// songs after them and keep their extension.
    pub fn names(&self, uris: &[String]) -> Result<Vec<String>, String> {
        self.0
            .run_mobile_plugin::<Names>("names", Uris { uris })
            .map(|found| found.names)
            .map_err(|error| format!("the picked files could not be read: {error}"))
    }

    pub fn pick_files(&self) -> Result<Vec<String>, String> {
        self.0
            .run_mobile_plugin::<PickedFiles>("pickFiles", ())
            .map(|answer| answer.files)
            .map_err(|error| format!("the file picker could not be opened: {error}"))
    }

    pub fn pick_editor_audio(&self) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin::<PickedFiles>("pickEditorAudio", ())
            .map(|answer| answer.files.into_iter().next())
            .map_err(|error| format!("the file picker could not be opened: {error}"))
    }

    pub fn pick_folder(&self) -> Result<Option<String>, String> {
        self.0
            .run_mobile_plugin::<Folder>("pickFolder", ())
            .map(|answer| answer.uri)
            .map_err(|error| format!("the folder picker could not be opened: {error}"))
    }

    pub fn folder_files(&self, uri: &str) -> Result<Vec<FolderFile>, String> {
        self.0
            .run_mobile_plugin::<FolderFiles>("folderFiles", UriArg { uri })
            .map(|answer| answer.files)
            .map_err(|error| format!("the selected folder could not be read: {error}"))
    }
}

#[tauri::command(async)]
pub fn pick_phone_audio_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    app.state::<MusicLibrary>().pick_files()
}

#[tauri::command(async)]
pub fn pick_phone_editor_audio(app: tauri::AppHandle) -> Result<Option<String>, String> {
    app.state::<MusicLibrary>().pick_editor_audio()
}

/// Registers the Kotlin plugin and keeps the handle the app reaches it through.
pub fn init() -> TauriPlugin<Wry> {
    Builder::new(PLUGIN_NAME)
        .setup(|app, api| {
            let handle = api.register_android_plugin(PLUGIN_PACKAGE, PLUGIN_CLASS)?;
            let _ = APP.set(app.clone());
            app.manage(MusicLibrary(handle));
            Ok(())
        })
        .build()
}
