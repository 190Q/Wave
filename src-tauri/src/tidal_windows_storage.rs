use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::Path;

use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
};
use windows::core::PCWSTR;
use zeroize::Zeroize;

fn crypt(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: data
            .len()
            .try_into()
            .map_err(|_| "The Tidal session is too large.")?,
        pbData: data.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let result = if protect {
            CryptProtectData(
                &input,
                PCWSTR::null(),
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        result.map_err(|error| {
            if protect {
                format!("Windows could not protect the Tidal session (error {}).", error.code().0)
            } else {
                format!("Windows could not unlock the Tidal session (error {}). Start Tidal sign-in again.", error.code().0)
            }
        })?;
        let bytes = if output.cbData == 0 {
            Vec::new()
        } else {
            let buffer = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
            let bytes = buffer.to_vec();
            if !protect {
                buffer.zeroize();
            }
            bytes
        };
        if !output.pbData.is_null() {
            let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        }
        Ok(bytes)
    }
}

fn io_error(action: &str, error: std::io::Error) -> String {
    match error.raw_os_error() {
        Some(code) => {
            format!("Could not {action} the protected Tidal session (Windows error {code}).")
        }
        None => format!("Could not {action} the protected Tidal session."),
    }
}

fn remove(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(io_error("remove", error)),
    }
}

pub(crate) fn read(path: &Path) -> Result<Option<String>, String> {
    let data = match fs::read(path) {
        Ok(data) => data,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error("read", error)),
    };
    let data = crypt(&data, false)?;
    String::from_utf8(data)
        .map(Some)
        .map_err(|_| "The saved Tidal session is invalid. Sign in again.".to_string())
}

pub(crate) fn write(path: &Path, data: Option<&str>) -> Result<(), String> {
    let pending = path.with_extension("pending");
    let Some(data) = data else {
        remove(&pending)?;
        remove(path)?;
        return Ok(());
    };

    let encrypted = crypt(data.as_bytes(), true)?;
    let parent = path
        .parent()
        .ok_or("Could not locate the protected Tidal session.")?;
    fs::create_dir_all(parent).map_err(|error| io_error("save", error))?;
    remove(&pending)?;
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&pending)?;
        file.write_all(&encrypted)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&pending, path)
    })();
    if let Err(error) = result {
        let _ = remove(&pending);
        return Err(io_error("save", error));
    }
    if read(path)?.as_deref() != Some(data) {
        return Err("Could not verify the protected Tidal session.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protected_session_can_be_replaced_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.bin");
        let first = format!("synthetic-{}", "x".repeat(5000));
        let refreshed = format!("synthetic-{}", "y".repeat(4000));
        write(&path, Some(&first)).unwrap();
        assert!(
            !fs::read(&path)
                .unwrap()
                .windows(first.len())
                .any(|bytes| bytes == first.as_bytes())
        );
        assert_eq!(read(&path).unwrap().as_deref(), Some(first.as_str()));
        write(&path, Some(&refreshed)).unwrap();
        assert_eq!(read(&path).unwrap().as_deref(), Some(refreshed.as_str()));
        let mut damaged = fs::read(&path).unwrap();
        *damaged.last_mut().unwrap() ^= 1;
        let pending = path.with_extension("pending");
        fs::write(&pending, damaged).unwrap();
        assert!(read(&pending).is_err());
        write(&path, None).unwrap();
        assert!(read(&path).unwrap().is_none());
        assert!(!pending.exists());
    }
}
