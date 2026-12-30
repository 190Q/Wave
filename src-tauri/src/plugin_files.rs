use tauri::AppHandle;

const TEXT_LIMIT: usize = 1024 * 1024;

fn text_size(bytes: &[u8]) -> Result<(), String> {
    if bytes.len() > TEXT_LIMIT {
        return Err("The text file exceeds the 1 MiB limit.".into());
    }
    Ok(())
}

fn decode_text(bytes: Vec<u8>) -> Result<String, String> {
    text_size(&bytes)?;
    String::from_utf8(bytes).map_err(|_| "The file is not valid UTF-8 text.".into())
}

#[tauri::command(async)]
pub(crate) fn plugin_read_text(app: AppHandle, path: String) -> Result<String, String> {
    decode_text(crate::transfer::read_bytes_up_to(&app, &path, TEXT_LIMIT as u64)?)
}

#[tauri::command(async)]
pub(crate) fn plugin_write_text(app: AppHandle, path: String, text: String) -> Result<(), String> {
    text_size(text.as_bytes())?;
    crate::transfer::write_bytes(&app, &path, text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_bounded_by_utf8_bytes() {
        let exact = "é".repeat(TEXT_LIMIT / 2);
        assert_eq!(decode_text(exact.as_bytes().to_vec()).unwrap(), exact);
        assert!(text_size(format!("{exact}a").as_bytes()).is_err());
        assert!(decode_text(vec![b'a'; TEXT_LIMIT + 1]).is_err());
    }

    #[test]
    fn invalid_utf8_is_rejected() {
        assert!(decode_text(vec![0xff]).is_err());
        assert_eq!(decode_text(b"hello".to_vec()).unwrap(), "hello");
    }
}
