use base64::Engine;
#[cfg(desktop)]
use tauri::AppHandle;
#[cfg(desktop)]
use tauri_plugin_clipboard_manager::ClipboardExt;

const MAX_IMAGE_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn png_bytes(data: &str) -> Result<Vec<u8>, String> {
    let encoded = data.strip_prefix("data:image/png;base64,")
        .ok_or("The Wave Swell image is not a PNG.")?;
    if encoded.len() > MAX_IMAGE_BYTES.div_ceil(3) * 4 {
        return Err("The Wave Swell image is too large.".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(encoded)
        .map_err(|_| "Could not read the Wave Swell image.")?;
    if bytes.len() > MAX_IMAGE_BYTES || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("The Wave Swell image is not a valid PNG.".into());
    }
    Ok(bytes)
}

#[cfg(desktop)]
fn decode_png(bytes: &[u8]) -> Result<tauri::image::Image<'static>, String> {
    let mut reader = image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().map_err(|_| "Could not read the Wave Swell image.")?.into_rgba8();
    let (width, height) = image.dimensions();
    Ok(tauri::image::Image::new_owned(image.into_raw(), width, height))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn copy_swell_image(app: AppHandle, data: String) -> Result<(), String> {
    let work = crate::profiles::Work::try_start()?;
    tauri::async_runtime::spawn_blocking(move || {
        let _work = work;
        let image = decode_png(&png_bytes(&data)?)?;
        app.clipboard().write_image(&image).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_png_data_and_rejects_other_content() {
        let png = b"\x89PNG\r\n\x1a\nexample";
        let data = format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(png));
        assert_eq!(png_bytes(&data).unwrap(), png);
        assert!(png_bytes("data:image/png;base64,YmFk").is_err());
        assert!(png_bytes("data:image/jpeg;base64,YmFk").is_err());
    }

    #[cfg(desktop)]
    #[test]
    fn decodes_an_image_for_the_clipboard() {
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(2, 3).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        let image = decode_png(bytes.get_ref()).unwrap();
        assert_eq!((image.width(), image.height(), image.rgba().len()), (2, 3, 24));
        assert!(decode_png(b"not a png").is_err());
    }
}
