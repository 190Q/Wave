use std::fs;
use std::path::Path;

pub(super) fn acquire(base: &Path) -> Result<fs::File, String> {
    fs::create_dir_all(base).map_err(|error| format!("Could not prepare the plugin host: {error}"))?;
    let file = fs::OpenOptions::new().read(true).write(true).create(true)
        .open(base.join("plugin-host.lock"))
        .map_err(|error| format!("Could not open the plugin host lock: {error}"))?;
    file.try_lock().map_err(|_| "Plugins are in use by another Wave process. Close it and try again.".to_string())?;
    Ok(file)
}
