use std::io::BufReader;
use std::path::Path;

use lofty::config::ParseOptions;
use lofty::file::AudioFile;
use lofty::id3::v2::Frame;
use rff_format::FormatRegistry;
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::catalog::Catalog;
use crate::library::{audio_file, library_root};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub(crate) start_ms: u64,
    title: Option<String>,
}

fn title(value: Option<&str>) -> Option<String> {
    value.map(str::trim).filter(|value| !value.is_empty()).map(str::to_string)
}

pub(crate) fn read_chapters(path: &Path) -> Result<Vec<Chapter>, String> {
    let file = crate::audio_io::open(path).map_err(|error| format!("Could not read the audiobook: {error}"))?;
    let extension = path.extension().and_then(|value| value.to_str()).unwrap_or("").to_lowercase();
    let mut chapters = if matches!(extension.as_str(), "m4a" | "m4b") {
        let mut formats = FormatRegistry::new();
        rff_format_mp4::register(&mut formats);
        match formats.open_demuxer_seekable("mp4", Box::new(file)) {
            Ok(mut demuxer) => {
                if demuxer.read_header().is_err() {
                    Vec::new()
                } else {
                    demuxer.chapters().iter().map(|chapter| Chapter {
                        start_ms: chapter.start_in(1000).max(0) as u64,
                        title: title(chapter.title()),
                    }).collect()
                }
            }
            Err(_) => Vec::new(),
        }
    } else if extension == "mp3" {
        match lofty::mpeg::MpegFile::read_from(&mut BufReader::new(file), ParseOptions::default()) {
            Ok(audio) => audio.id3v2().into_iter().flat_map(|tag| tag.iter()).filter_map(|frame| {
                if let Frame::Chapter(chapter) = frame {
                    Some(Chapter {
                        start_ms: u64::from(chapter.times.start),
                        title: title(chapter.title()),
                    })
                } else {
                    None
                }
            }).collect(),
            Err(_) => Vec::new(),
        }
    } else {
        Vec::new()
    };
    chapters.sort_by_key(|chapter| chapter.start_ms);
    chapters.dedup_by_key(|chapter| chapter.start_ms);
    Ok(chapters)
}

#[tauri::command(async)]
pub fn audiobook_chapters(
    app: AppHandle,
    catalog: State<'_, Catalog>,
    track_id: String,
) -> Result<Vec<Chapter>, String> {
    let root = library_root(&app)?;
    let row = catalog.track(&track_id)?
        .filter(|row| !row.missing)
        .ok_or_else(|| "That audiobook is no longer in the library.".to_string())?;
    let path = audio_file(&root, &row)?;
    read_chapters(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_mp4_and_mp3_chapters_from_files_and_registered_sources() {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures");
        let expected = vec![
            Chapter { start_ms: 0, title: Some("Opening".into()) },
            Chapter { start_ms: 1000, title: Some("Second chapter".into()) },
        ];
        for extension in ["m4b", "mp3"] {
            let source = fixtures.join(format!("audiobook-chapters.{extension}"));
            assert_eq!(read_chapters(&source).unwrap(), expected);
            let dir = tempfile::tempdir().unwrap();
            let registered = dir.path().join(format!("linked.{extension}"));
            let _registration = crate::audio_io::register(registered.clone(), move || std::fs::File::open(&source)).unwrap();
            assert_eq!(read_chapters(&registered).unwrap(), expected);
        }
    }

    #[test]
    fn old_settings_gain_chapter_defaults_and_new_settings_round_trip() {
        let settings: crate::state::Settings = serde_json::from_str("{}").unwrap();
        assert!(settings.audiobook_chapters);
        assert!(settings.audiobook_chapters_enabled);
        assert!(!settings.audiobook_chapter_progress);
        assert!(!settings.audiobook_show_shuffle_repeat);
        let updated: crate::state::Settings = serde_json::from_str(
            r#"{"audiobookChapters":false,"audiobookChaptersEnabled":false,"audiobookChapterProgress":true,"audiobookShowShuffleRepeat":true}"#
        ).unwrap();
        let saved = serde_json::to_value(updated).unwrap();
        assert_eq!(saved["audiobookChapters"], false);
        assert_eq!(saved["audiobookChaptersEnabled"], false);
        assert_eq!(saved["audiobookChapterProgress"], true);
        assert_eq!(saved["audiobookShowShuffleRepeat"], true);
    }
}
