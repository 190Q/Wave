use std::path::Path;
#[cfg(not(target_os = "android"))]
use std::path::PathBuf;

use tauri::AppHandle;
#[cfg(target_os = "android")]
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum OpenOperation {
    OpenDirectory,
    OpenFile,
    RevealFile,
}

fn validate_path(path: &Path, operation: OpenOperation) -> Result<(), String> {
    let expected = match operation {
        OpenOperation::OpenDirectory => path.is_dir(),
        OpenOperation::OpenFile => path.is_file(),
        OpenOperation::RevealFile => {
            path.is_file() || (!path.exists() && path.parent().is_some_and(Path::is_dir))
        }
    };
    if !path.is_absolute() || !expected {
        let action = match operation {
            OpenOperation::OpenDirectory => "open folder",
            OpenOperation::OpenFile => "open file",
            OpenOperation::RevealFile => "show file in its folder",
        };
        return Err(format!(
            "Could not {action} {}: the path is unavailable or has the wrong type.",
            path.display()
        ));
    }
    Ok(())
}

pub(crate) fn open_path(
    app: &AppHandle,
    path: &Path,
    operation: OpenOperation,
) -> Result<(), String> {
    validate_path(path, operation)?;
    let path_text = path.to_string_lossy().into_owned();
    let result = match operation {
        OpenOperation::OpenDirectory | OpenOperation::OpenFile => {
            app.opener().open_path(path_text, None::<&str>)
        }
        OpenOperation::RevealFile if path.is_file() => app.opener().reveal_item_in_dir(path_text),
        OpenOperation::RevealFile => app.opener().open_path(
            path.parent().unwrap().to_string_lossy().into_owned(),
            None::<&str>,
        ),
    };
    result.map_err(|error| {
        let action = match operation {
            OpenOperation::OpenDirectory => "open",
            OpenOperation::OpenFile => "open",
            OpenOperation::RevealFile => "show",
        };
        format!("Could not {action} {}: {error}", path.display())
    })
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
pub fn open_app_path(app: AppHandle, path: String, reveal: bool) -> Result<(), String> {
    let operation = if reveal {
        OpenOperation::RevealFile
    } else {
        OpenOperation::OpenDirectory
    };
    open_path(&app, &PathBuf::from(path), operation)
}

#[cfg(target_os = "android")]
#[tauri::command(async)]
pub fn open_app_path(app: AppHandle, path: String, reveal: bool) -> Result<(), String> {
    app.state::<crate::media_session::Session>().open_path(&path, reveal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_actions_require_existing_paths_of_the_expected_type() {
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("track.flac");
        std::fs::write(&file, b"audio").unwrap();

        assert!(validate_path(root.path(), OpenOperation::OpenDirectory).is_ok());
        assert!(validate_path(&file, OpenOperation::OpenFile).is_ok());
        assert!(validate_path(&file, OpenOperation::RevealFile).is_ok());
        assert!(validate_path(&root.path().join("missing.log"), OpenOperation::RevealFile).is_ok());
        assert!(validate_path(&file, OpenOperation::OpenDirectory).is_err());
        assert!(validate_path(root.path(), OpenOperation::RevealFile).is_err());
        assert!(validate_path(Path::new("relative/file.flac"), OpenOperation::OpenFile).is_err());
    }
}
