use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::str::FromStr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, State};
use tauri_plugin_fs::{FilePath, FsExt, OpenOptions};

use crate::catalog::Catalog;
use crate::library;
use crate::state::Store;

/// How long between writes of the colour cache. Colours arrive as covers scroll
/// into view, so without this a browse through a large library rewrites
/// `state.json` once per newly seen song.
const COLOUR_WRITE_GAP: Duration = Duration::from_secs(2);

static LAST_COLOUR_WRITE: Mutex<Option<Instant>> = Mutex::new(None);
static COLOUR_LOCK: Mutex<()> = Mutex::new(());
static IMAGE_LOCK: Mutex<()> = Mutex::new(());
const MAX_COVER_BYTES: u64 = 32 * 1024 * 1024;
const MAX_DECODED_BYTES: u64 = 64 * 1024 * 1024;
const MAX_IMAGE_EDGE: u32 = 8192;

fn read_cover(path: &Path) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|e| format!("could not read {}: {e}", path.display()))?;
    if file.metadata().map(|metadata| metadata.len() > MAX_COVER_BYTES).unwrap_or(false) {
        return Err(format!("{} is larger than 32 MB", path.display()));
    }
    let mut bytes = Vec::new();
    file.take(MAX_COVER_BYTES + 1).read_to_end(&mut bytes)
        .map_err(|e| format!("could not read {}: {e}", path.display()))?;
    if bytes.len() as u64 > MAX_COVER_BYTES {
        return Err(format!("{} is larger than 32 MB", path.display()));
    }
    Ok(bytes)
}

pub(crate) fn decode_cover(bytes: &[u8]) -> image::ImageResult<image::DynamicImage> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_EDGE);
    limits.max_image_height = Some(MAX_IMAGE_EDGE);
    limits.max_alloc = Some(MAX_DECODED_BYTES);
    reader.limits(limits);
    reader.decode()
}

/// True when the colour cache is next in line to be written. Colours only ever
/// live in memory until then, and the autosave picks up whatever is left.
fn colour_write_due() -> bool {
    let mut last = LAST_COLOUR_WRITE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    match *last {
        Some(at) if now.duration_since(at) < COLOUR_WRITE_GAP => false,
        _ => {
            *last = Some(now);
            true
        }
    }
}

/// How far each channel is shifted to form a bucket key. 4 bits per channel
/// gives 4096 buckets, which is plenty at this resolution.
const BUCKET_SHIFT: u8 = 4;

/// Below this luma a bucket is treated as background black.
const LUMA_FLOOR: f32 = 24.0;
/// Above this luma a bucket is treated as background white.
const LUMA_CEILING: f32 = 232.0;

/// A bucket's running totals: pixel count, then the summed channels.
type Bucket = (u64, u64, u64, u64);

const ACCENT_CANDIDATES: usize = 12;
const ACCENT_MIN_BRIGHTNESS: f32 = 80.0;
pub fn dominant_colours(path: &Path) -> Result<Vec<String>, String> {
    let _guard = IMAGE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let bytes = read_cover(path)?;
    let image = decode_cover(&bytes).map_err(|e| format!("could not decode {}: {e}", path.display()))?;

    // 64x64 is small enough to be fast and large enough that a cover's accent
    // colours still survive the downscale.
    let small = image
        .resize_exact(64, 64, image::imageops::FilterType::Triangle)
        .to_rgb8();

    let mut vivid: HashMap<u16, Bucket> = HashMap::new();
    let mut everything: HashMap<u16, Bucket> = HashMap::new();

    for pixel in small.pixels() {
        let [r, g, b] = pixel.0;
        accumulate(&mut everything, bucket_key(r, g, b), r, g, b);

        let luma = 0.2126 * f32::from(r) + 0.7152 * f32::from(g) + 0.0722 * f32::from(b);
        if (LUMA_FLOOR..=LUMA_CEILING).contains(&luma) {
            accumulate(&mut vivid, bucket_key(r, g, b), r, g, b);
        }
    }

    // A genuinely monochrome cover can empty the vivid set; fall back to
    // everything rather than returning nothing.
    let pool = if vivid.is_empty() { &everything } else { &vivid };

    let mut ranked: Vec<Bucket> = pool.values().copied().collect();
    if ranked.is_empty() {
        return Err(format!("{} contained no pixels", path.display()));
    }

    ranked.sort_by(|a, b| score(*b).total_cmp(&score(*a)));
    ranked.truncate(ACCENT_CANDIDATES);

    Ok(ranked.iter().map(|bucket| average_hex(*bucket)).collect())
}

fn usable_accent(candidates: &[String]) -> Option<String> {
    let first = candidates.first()?;

    if let Some(found) = candidates.iter().find(|hex| brightness(hex) >= ACCENT_MIN_BRIGHTNESS) {
        return Some(found.clone());
    }

    let mut lifted = first.clone();
    for _ in 0..8 {
        lifted = lighten(&lifted, 0.12);
        if brightness(&lifted) >= ACCENT_MIN_BRIGHTNESS {
            break;
        }
    }
    Some(lifted)
}

/// Perceived brightness, 0 to 255.
fn brightness(hex: &str) -> f32 {
    let (r, g, b) = parse_hex(hex);
    0.2126 * f32::from(r) + 0.7152 * f32::from(g) + 0.0722 * f32::from(b)
}

fn parse_hex(hex: &str) -> (u8, u8, u8) {
    let digits = hex.trim_start_matches('#');
    let channel = |start: usize| u8::from_str_radix(digits.get(start..start + 2).unwrap_or("00"), 16).unwrap_or(0);
    (channel(0), channel(2), channel(4))
}

fn to_hex(r: u8, g: u8, b: u8) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

/// Blends toward white by `amount`, 0 to 1.
fn lighten(hex: &str, amount: f32) -> String {
    let (r, g, b) = parse_hex(hex);
    let blend = |channel: u8| {
        (f32::from(channel) + (255.0 - f32::from(channel)) * amount)
            .round()
            .clamp(0.0, 255.0) as u8
    };
    to_hex(blend(r), blend(g), blend(b))
}

fn bucket_key(r: u8, g: u8, b: u8) -> u16 {
    (u16::from(r >> BUCKET_SHIFT) << 8)
        | (u16::from(g >> BUCKET_SHIFT) << 4)
        | u16::from(b >> BUCKET_SHIFT)
}

fn accumulate(pool: &mut HashMap<u16, Bucket>, key: u16, r: u8, g: u8, b: u8) {
    let entry = pool.entry(key).or_insert((0, 0, 0, 0));
    entry.0 += 1;
    entry.1 += u64::from(r);
    entry.2 += u64::from(g);
    entry.3 += u64::from(b);
}

/// Frequency weighted by saturation, so a large dull region loses to a
/// smaller vivid one.
fn score(bucket: Bucket) -> f32 {
    let (count, r, g, b) = bucket;
    if count == 0 {
        return 0.0;
    }
    let count = count as f32;
    let (r, g, b) = (r as f32 / count, g as f32 / count, b as f32 / count);
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let saturation = if max <= 0.0 { 0.0 } else { (max - min) / max };
    count * (0.5 + saturation)
}

fn average_hex(bucket: Bucket) -> String {
    let (count, r, g, b) = bucket;
    let count = count.max(1) as f64;
    let channel = |sum: u64| (sum as f64 / count).round().clamp(0.0, 255.0) as u8;
    format!("#{:02x}{:02x}{:02x}", channel(r), channel(g), channel(b))
}

#[tauri::command(async)]
pub fn artwork_colour(
    app: AppHandle,
    store: State<'_, Store>,
    catalog: State<'_, Catalog>,
    track_id: String,
    path: String,
) -> Result<String, String> {
    let _work = crate::profiles::Work::try_start()?;
    let _guard = COLOUR_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = library::library_root(&app)?;
    let current = catalog.track(&track_id)?
        .filter(|row| !row.missing)
        .and_then(|row| library::to_track(&row, &root).artwork_path);
    if current.as_deref() != Some(&path) {
        return Err("The song's cover has changed.".to_string());
    }

    if let Some(cached) = store.snapshot().artwork_colours.get(&track_id) {
        if brightness(cached) >= ACCENT_MIN_BRIGHTNESS {
            return Ok(cached.clone());
        }
    }

    let candidates = dominant_colours(Path::new(&path))?;
    let colour = usable_accent(&candidates).ok_or_else(|| format!("{path} had no usable colour"))?;

    store.edit(|state| {
        state.artwork_colours.insert(track_id, colour.clone());
    });
    // The colour is in memory either way. The file is only written every so
    // often, and failing to cache is not a reason to withhold it.
    if colour_write_due() {
        let _ = store.save(&app);
    }
    Ok(colour)
}

#[tauri::command(async)]
pub fn replace_cover(
    app: AppHandle,
    catalog: State<'_, Catalog>,
    store: State<'_, Store>,
    track_id: String,
    path: String,
) -> Result<library::Track, String> {
    let _work = crate::profiles::Work::start();
    let picked = FilePath::from_str(&path).map_err(|e| format!("Invalid image path: {e}"))?;
    let mut options = OpenOptions::new();
    options.read(true);
    let source = app.fs().open(picked, options)
        .map_err(|e| format!("Could not read the selected image: {e}"))?;
    let mut bytes = Vec::new();
    source.take(MAX_COVER_BYTES + 1).read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read the selected image: {e}"))?;
    if bytes.len() as u64 > MAX_COVER_BYTES {
        return Err("The selected image is larger than 32 MB.".to_string());
    }

    let _guard = COLOUR_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = library::library_root(&app)?;
    let track = library::replace_cover(&root, &catalog, &track_id, &bytes)?;
    if store.update_saved(&app, |state| {
        state.artwork_colours.remove(&track_id);
    }).is_err() {
        // The cover already changed, so its cached colour cannot stay in memory.
        store.edit(|state| { state.artwork_colours.remove(&track_id); });
    }
    Ok(track)
}

const ARTWORK_MAX_EDGE: u32 = 640;

#[tauri::command(async)]
pub fn artwork_bytes(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    let _work = crate::profiles::Work::try_start()?;
    let _guard = IMAGE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let bytes = read_cover(Path::new(&path))?;
    let thumbnail = cached_thumbnail(&app, &path, &bytes)
        .ok_or_else(|| format!("could not decode {path}"))?;
    Ok(tauri::ipc::Response::new(thumbnail))
}

fn cached_thumbnail(app: &AppHandle, path: &str, bytes: &[u8]) -> Option<Vec<u8>> {
    let target = crate::profiles::cache_dir(app).ok().map(|dir| {
        dir.join("thumbs").join(format!("{}-{}.jpg", cache_key(path), bytes.len()))
    });
    if let Some(cached) = target.as_ref().and_then(|target| read_cover(target).ok()) {
        return Some(cached);
    }

    let encoded = thumbnail(bytes)?;
    if let Some(target) = target {
        if target.parent().is_some_and(|dir| fs::create_dir_all(dir).is_ok()) {
            let _ = fs::write(target, &encoded);
        }
    }
    Some(encoded)
}

const COVER_CELL: u32 = 256;

#[tauri::command(async)]
pub fn cover_bytes(app: AppHandle, paths: Vec<String>) -> Result<tauri::ipc::Response, String> {
    let _work = crate::profiles::Work::try_start()?;
    if paths.is_empty() {
        return Err("no artwork to compose".to_string());
    }

    let cache = crate::profiles::cache_dir(&app).ok().map(|dir| dir.join("covers"));
    let target = cache
        .as_ref()
        .map(|dir| dir.join(format!("{}.jpg", cache_key(&cover_signature(&paths)))));

    if let Some(target) = &target {
        if let Ok(cached) = read_cover(target) {
            return Ok(tauri::ipc::Response::new(cached));
        }
    }

    let composed = compose_cover(cache.as_deref(), &paths).ok_or_else(|| "could not compose a cover".to_string())?;

    if let (Some(dir), Some(target)) = (&cache, &target) {
        let _ = fs::create_dir_all(dir);
        let _ = fs::write(target, &composed);
    }

    Ok(tauri::ipc::Response::new(composed))
}

fn cover_signature(paths: &[String]) -> String {
    format!("unique-v2|{}", paths.join("|"))
}

fn file_key(path: &str) -> String {
    let size = fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    format!("{}-{size}", cache_key(path))
}

fn square_thumb(cache: Option<&Path>, path: &str) -> Option<Vec<u8>> {
    let target = cache.map(|dir| dir.join(format!("{}-sq.jpg", file_key(path))));

    if let Some(target) = &target {
        if let Ok(cached) = read_cover(target) {
            return Some(cached);
        }
    }

    let _guard = IMAGE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let bytes = read_cover(Path::new(path)).ok()?;
    let image = decode_cover(&bytes).ok()?;
    let filled = image.resize_to_fill(COVER_CELL, COVER_CELL, image::imageops::FilterType::Triangle);

    let mut out = Vec::new();
    filled
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Jpeg)
        .ok()?;

    if let Some(target) = &target {
        let _ = fs::create_dir_all(target.parent()?);
        let _ = fs::write(target, &out);
    }

    Some(out)
}

type CoverFingerprint = (image::RgbImage, image_hasher::ImageHash);

fn similar_cover(left: &CoverFingerprint, right: &CoverFingerprint) -> bool {
    let difference: u64 = left.0.as_raw().iter().zip(right.0.as_raw())
        .map(|(a, b)| u64::from(a.abs_diff(*b)))
        .sum();
    let channels = left.0.as_raw().len() as u64;
    if difference <= channels * 6 {
        return true;
    }
    if difference > channels * 24 || left.1.dist(&right.1) > 6 {
        return false;
    }
    let mut colour = [0_i64; 3];
    for (a, b) in left.0.pixels().zip(right.0.pixels()) {
        for (index, total) in colour.iter_mut().enumerate() {
            *total += i64::from(a[index]) - i64::from(b[index]);
        }
    }
    colour.iter().all(|channel| channel.unsigned_abs() <= (channels / 3) * 16)
}

fn compose_cover(cache: Option<&Path>, paths: &[String]) -> Option<Vec<u8>> {
    let mut cells = Vec::new();
    let mut fingerprints: Vec<CoverFingerprint> = Vec::new();
    let hasher = image_hasher::HasherConfig::new().to_hasher();
    let mut seen = std::collections::HashSet::new();
    for path in paths {
        if !seen.insert(path) {
            continue;
        }
        let Some(cell) = square_thumb(cache, path)
            .and_then(|bytes| image::load_from_memory(&bytes).ok())
            .map(|image| image.to_rgb8())
        else {
            continue;
        };
        let small = image::imageops::resize(&cell, 32, 32, image::imageops::FilterType::Triangle);
        let hash = hasher.hash_image(&small);
        let fingerprint = (small, hash);
        if fingerprints.iter().any(|other| similar_cover(&fingerprint, other)) {
            continue;
        }
        cells.push(cell);
        fingerprints.push(fingerprint);
        if cells.len() == 4 {
            break;
        }
    }

    if cells.is_empty() {
        return None;
    }

    let half = COVER_CELL;
    let full = half * 2;
    let (size, positions) = match cells.len() {
        1 => (half, vec![(0, 0, half, half)]),
        2 => (full, vec![(0, 0, half, full), (half, 0, half, full)]),
        3 => (full, vec![(0, 0, half, half), (half, 0, half, half), (0, half, full, half)]),
        _ => (full, vec![(0, 0, half, half), (half, 0, half, half),
                         (0, half, half, half), (half, half, half, half)]),
    };
    let mut canvas = image::RgbImage::new(size, size);

    for (cell, (x, y, width, height)) in cells.into_iter().zip(positions) {
        let filled = image::DynamicImage::ImageRgb8(cell)
            .resize_to_fill(width, height, image::imageops::FilterType::Triangle)
            .to_rgb8();
        image::imageops::replace(&mut canvas, &filled, i64::from(x), i64::from(y));
    }

    let mut out = Vec::new();
    image::DynamicImage::ImageRgb8(canvas)
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Jpeg)
        .ok()?;
    Some(out)
}

/// FNV-1a over the lowercased path, matching how tracks are identified.
fn cache_key(path: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in path.to_lowercase().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn thumbnail(bytes: &[u8]) -> Option<Vec<u8>> {
    let image = decode_cover(bytes).ok()?;
    let scaled = if image.width().max(image.height()) > ARTWORK_MAX_EDGE {
        image.resize(
            ARTWORK_MAX_EDGE,
            ARTWORK_MAX_EDGE,
            image::imageops::FilterType::Triangle,
        )
    } else {
        image
    };

    let mut out = Vec::new();
    scaled
        .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Jpeg)
        .ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small source image on disk, so the tests exercise real decoding.
    fn test_image(dir: &Path, name: &str, colour: [u8; 3]) -> String {
        let path = dir.join(name);
        let mut image = image::RgbImage::new(96, 96);
        for pixel in image.pixels_mut() {
            *pixel = image::Rgb(colour);
        }
        image.save(&path).expect("could not write a test image");
        path.to_string_lossy().into_owned()
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wave-artwork-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn skips_accents_that_are_too_dark() {
        let candidates = vec!["#0a0a0a".to_string(), "#121212".to_string(), "#d94f3d".to_string()];
        assert_eq!(usable_accent(&candidates).as_deref(), Some("#d94f3d"));
    }

    #[test]
    fn keeps_the_most_prominent_usable_accent() {
        let candidates = vec!["#d94f3d".to_string(), "#3ba55d".to_string()];
        assert_eq!(usable_accent(&candidates).as_deref(), Some("#d94f3d"));
    }

    #[test]
    fn lifts_an_accent_when_every_candidate_is_dark() {
        let candidates = vec!["#080808".to_string(), "#101010".to_string()];
        let chosen = usable_accent(&candidates).expect("a colour is always returned");
        assert!(brightness(&chosen) >= ACCENT_MIN_BRIGHTNESS);
    }

    #[test]
    fn encodes_a_thumbnail() {
        let dir = scratch("thumb");
        let path = test_image(&dir, "a.png", [200, 30, 30]);
        let bytes = fs::read(&path).unwrap();

        let encoded = thumbnail(&bytes);
        assert!(encoded.is_some(), "jpeg encoding is unavailable");
        assert!(image::load_from_memory(&encoded.unwrap()).is_ok());
    }

    #[test]
    fn rejects_oversized_images_for_all_artwork_paths() {
        let dir = scratch("oversized");
        let path = dir.join("wide.png");
        image::RgbImage::new(MAX_IMAGE_EDGE + 1, 1).save(&path).unwrap();
        let bytes = fs::read(&path).unwrap();

        assert!(decode_cover(&bytes).is_err());
        assert!(thumbnail(&bytes).is_none());
        assert!(dominant_colours(&path).is_err());
        assert!(square_thumb(None, path.to_str().unwrap()).is_none());

        let large = dir.join("large.bin");
        fs::File::create(&large).unwrap().set_len(MAX_COVER_BYTES + 1).unwrap();
        assert!(read_cover(&large).is_err());
    }

    #[test]
    fn square_thumb_writes_to_the_cache() {
        let dir = scratch("square");
        let path = test_image(&dir, "b.png", [30, 200, 90]);

        let first = square_thumb(Some(&dir), &path);
        assert!(first.is_some(), "square thumb encoding failed");

        let written = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with("-sq.jpg"))
            .count();
        assert_eq!(written, 1, "square thumb was not cached to disk");

        // Second call must come from the cache, not a re-encode.
        assert_eq!(square_thumb(Some(&dir), &path), first);
    }

    #[test]
    fn composes_a_two_by_two_cover() {
        let dir = scratch("cover");
        let paths: Vec<String> = (0..4)
            .map(|index| test_image(&dir, &format!("c{index}.png"), [40 * index as u8, 90, 200]))
            .collect();

        let composed = compose_cover(Some(&dir), &paths);
        assert!(composed.is_some(), "cover composition failed");

        let decoded = image::load_from_memory(&composed.unwrap()).unwrap();
        assert_eq!(decoded.width(), COVER_CELL * 2);
        assert_eq!(decoded.height(), COVER_CELL * 2);
    }

    #[test]
    fn skips_duplicate_and_missing_covers_before_selecting_later_images() {
        let dir = scratch("unique-covers");
        let red = test_image(&dir, "red.png", [220, 20, 20]);
        let duplicate = test_image(&dir, "red-copy.jpg", [220, 20, 20]);
        let green = test_image(&dir, "green.png", [20, 220, 20]);
        let blue = test_image(&dir, "blue.png", [20, 20, 220]);
        let yellow = test_image(&dir, "yellow.png", [220, 220, 20]);
        let paths = vec![
            red.clone(), duplicate.clone(), red, duplicate, dir.join("missing.png").to_string_lossy().into_owned(),
            green, blue, yellow,
        ];
        let image = image::load_from_memory(&compose_cover(Some(&dir), &paths).unwrap()).unwrap().to_rgb8();
        let expected = [
            (128, 128, [220_u8, 20, 20]),
            (384, 128, [20, 220, 20]),
            (128, 384, [20, 20, 220]),
            (384, 384, [220, 220, 20]),
        ];
        for (x, y, colour) in expected {
            assert!(image.get_pixel(x, y).0.iter().zip(colour).all(|(actual, expected)| actual.abs_diff(expected) < 10));
        }
        assert_ne!(cover_signature(&paths[..4]), cover_signature(&paths));
    }

    #[test]
    fn fills_three_cover_layout_without_repeating_an_image() {
        let dir = scratch("three-covers");
        let paths = vec![
            test_image(&dir, "red.png", [220, 20, 20]),
            test_image(&dir, "green.png", [20, 220, 20]),
            test_image(&dir, "blue.png", [20, 20, 220]),
        ];
        let image = image::load_from_memory(&compose_cover(None, &paths).unwrap()).unwrap().to_rgb8();
        for (x, y, colour) in [
            (128, 128, [220_u8, 20, 20]),
            (384, 128, [20, 220, 20]),
            (128, 384, [20, 20, 220]),
            (384, 384, [20, 20, 220]),
        ] {
            assert!(image.get_pixel(x, y).0.iter().zip(colour).all(|(actual, expected)| actual.abs_diff(expected) < 10));
        }
    }

    #[test]
    fn recognises_resized_and_reencoded_artwork() {
        let dir = scratch("similar-covers");
        let mut original = image::RgbImage::new(96, 96);
        for (x, y, pixel) in original.enumerate_pixels_mut() {
            *pixel = image::Rgb([(x * 2) as u8, (y * 2) as u8, ((x + y) % 192) as u8]);
        }
        let first = dir.join("original.png");
        let second = dir.join("larger.jpg");
        original.save(&first).unwrap();
        image::imageops::resize(&original, 192, 192, image::imageops::FilterType::Triangle).save(&second).unwrap();
        let paths = vec![first.to_string_lossy().into_owned(), second.to_string_lossy().into_owned()];
        let image = image::load_from_memory(&compose_cover(None, &paths).unwrap()).unwrap();
        assert_eq!((image.width(), image.height()), (COVER_CELL, COVER_CELL));
    }

    #[test]
    fn recognises_shifted_cover_editions_without_merging_different_artwork() {
        let hasher = image_hasher::HasherConfig::new().to_hasher();
        let fingerprint = |image: &image::RgbImage| {
            let small = image::imageops::resize(image, 32, 32, image::imageops::FilterType::Triangle);
            let hash = hasher.hash_image(&small);
            (small, hash)
        };
        let original = image::RgbImage::from_fn(96, 96, |x, y| {
            let block = if (15..45).contains(&x) && (20..60).contains(&y) { 80 } else { 0 };
            image::Rgb([(x + block) as u8, (y + block) as u8, ((x + y) / 2 + block) as u8])
        });
        let edition = image::RgbImage::from_fn(96, 96, |x, y| {
            let source = original.get_pixel((x + 1).min(95), (y + 1).min(95));
            image::Rgb(source.0.map(|channel| channel.saturating_add(10)))
        });
        let different = image::imageops::flip_horizontal(&original);
        assert!(similar_cover(&fingerprint(&original), &fingerprint(&edition)));
        assert!(!similar_cover(&fingerprint(&original), &fingerprint(&different)));

        let dir = scratch("shifted-covers");
        let first = dir.join("original.png");
        let second = dir.join("edition.png");
        original.save(&first).unwrap();
        edition.save(&second).unwrap();
        let paths = vec![first.to_string_lossy().into_owned(), second.to_string_lossy().into_owned()];
        let composed = image::load_from_memory(&compose_cover(None, &paths).unwrap()).unwrap();
        assert_eq!((composed.width(), composed.height()), (COVER_CELL, COVER_CELL));

        let dark = image::RgbImage::from_pixel(96, 96, image::Rgb([20, 90, 200]));
        let lighter = image::RgbImage::from_pixel(96, 96, image::Rgb([60, 90, 200]));
        assert!(!similar_cover(&fingerprint(&dark), &fingerprint(&lighter)));
    }
}
