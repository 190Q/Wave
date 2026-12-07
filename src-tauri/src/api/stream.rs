use std::io::ErrorKind;
use std::path::Path;

use tiny_http::ResponseBox;

use crate::audio_stream;
use crate::catalog::{Catalog, TrackRow};
use crate::library;

use super::Failure;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Media {
    Audio,
    Cover,
    Lyrics,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::sync::Arc;

    #[test]
    fn serves_catalogue_media_and_refuses_missing_or_outside_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let id = crate::identity::new_id();
        let song = library::track_dir(root, &id);
        std::fs::create_dir_all(&song).unwrap();
        std::fs::write(song.join("audio.mp3"), b"0123456789").unwrap();
        std::fs::write(song.join("cover.jpg"), b"cover").unwrap();
        std::fs::write(song.join("lyrics.lrc"), b"[00:01]words").unwrap();
        std::fs::write(root.join("private.lrc"), b"private").unwrap();
        let catalog = Catalog::open(root).unwrap();
        let mut row = TrackRow {
            id: id.clone(),
            rel_path: format!("songs/{id}/audio.mp3"),
            cover_path: Some(format!("songs/{id}/cover.jpg")),
            lyrics_path: Some(format!("songs/{id}/lyrics.lrc")),
            title: "Song".into(),
            ..TrackRow::default()
        };
        catalog.upsert_track(&row).unwrap();

        for (kind, range, status, content_type, expected) in [
            (Media::Audio, Some("bytes=2-5"), 206, "audio/mpeg", b"2345".as_slice()),
            (Media::Cover, None, 200, "image/jpeg", b"cover".as_slice()),
            (Media::Lyrics, None, 200, "text/plain; charset=utf-8", b"[00:01]words".as_slice()),
        ] {
            let response = track_media(&catalog, root, &id, kind, range, false).unwrap();
            assert_eq!(response.status_code().0, status);
            assert!(response.headers().iter().any(|h| h.field.equiv("Content-Type") && h.value.as_str() == content_type));
            assert!(!response.headers().iter().any(|h| h.field.equiv("Access-Control-Allow-Origin")));
            let mut body = Vec::new();
            response.into_reader().read_to_end(&mut body).unwrap();
            assert_eq!(body, expected);
        }

        let response = track_media(&catalog, root, &id, Media::Audio, Some("bytes=10-"), false).unwrap();
        assert_eq!(response.status_code().0, 416);
        assert!(!response.headers().iter().any(|h| h.field.equiv("Access-Control-Allow-Origin")));
        let response = track_media(&catalog, root, &id, Media::Audio, None, true).unwrap();
        assert_eq!(response.data_length(), Some(10));
        let mut body = Vec::new();
        response.into_reader().read_to_end(&mut body).unwrap();
        assert!(body.is_empty());
        assert_eq!(track_media(&catalog, root, "missing", Media::Audio, None, false).err().unwrap().status, 404);

        row.lyrics_path = Some("private.lrc".into());
        catalog.upsert_track(&row).unwrap();
        assert_eq!(track_media(&catalog, root, &id, Media::Lyrics, None, false).err().unwrap().status, 404);
        row.missing = true;
        catalog.upsert_track(&row).unwrap();
        assert_eq!(track_media(&catalog, root, &id, Media::Audio, None, false).err().unwrap().status, 404);
    }

    #[test]
    fn serves_linked_audio_without_copying_it() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let id = crate::identity::new_id();
        let song = library::track_dir(root, &id);
        std::fs::create_dir_all(&song).unwrap();
        let source = root.join("original.mp3");
        std::fs::write(&source, b"linked audio").unwrap();
        let link = library::AudioLink {
            source: source.to_string_lossy().into_owned(),
            name: "original.mp3".into(),
        };
        std::fs::write(song.join("audio.wave-link"), serde_json::to_vec(&link).unwrap()).unwrap();
        let catalog = Catalog::open(root).unwrap();
        catalog.upsert_track(&TrackRow {
            id: id.clone(),
            rel_path: format!("songs/{id}/audio.wave-link"),
            title: "Linked song".into(),
            ..TrackRow::default()
        }).unwrap();
        let response = track_media(&catalog, root, &id, Media::Audio, Some("bytes=7-"), false).unwrap();
        let mut body = Vec::new();
        response.into_reader().read_to_end(&mut body).unwrap();
        assert_eq!(body, b"audio");
    }

    #[test]
    fn http_clients_can_seek_and_read_media_headers() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let id = crate::identity::new_id();
        let song = library::track_dir(&root, &id);
        std::fs::create_dir_all(&song).unwrap();
        std::fs::write(song.join("audio.mp3"), b"0123456789").unwrap();
        let catalog = Arc::new(Catalog::open(&root).unwrap());
        catalog.upsert_track(&TrackRow {
            id: id.clone(),
            rel_path: format!("songs/{id}/audio.mp3"),
            title: "Song".into(),
            ..TrackRow::default()
        }).unwrap();
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let address = server.server_addr().to_ip().unwrap();
        let worker = std::thread::spawn(move || {
            for request in server.incoming_requests().take(3) {
                let route = super::super::route(request.method().as_str(), request.url());
                let response = match route {
                    Some(super::super::Route::TrackMedia(id, kind)) => track_media(
                        &catalog, &root, &id, kind,
                        super::super::header(&request, "Range"),
                        request.method() == &tiny_http::Method::Head,
                    ).unwrap_or_else(super::super::refused),
                    _ => super::super::error_reply(404, "not found"),
                };
                request.respond(response).unwrap();
            }
        });

        for (method, range, status, body) in [
            ("GET", "Range: bytes=2-5\r\n", "206", "2345"),
            ("HEAD", "", "200", ""),
            ("GET", "Range: bytes=10-\r\n", "416", ""),
        ] {
            let mut client = TcpStream::connect(address).unwrap();
            client.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
            write!(client, "{method} /api/tracks/{id}/audio HTTP/1.1\r\nHost: {address}\r\n{range}Connection: close\r\n\r\n").unwrap();
            let mut reply = String::new();
            client.read_to_string(&mut reply).unwrap();
            let (headers, received) = reply.split_once("\r\n\r\n").unwrap();
            assert!(headers.starts_with(&format!("HTTP/1.1 {status} ")), "{headers}");
            assert!(!headers.to_ascii_lowercase().contains("access-control-allow-origin"));
            assert_eq!(received, body);
            if status == "206" {
                assert!(headers.contains("Content-Range: bytes 2-5/10"));
            }
            if method == "HEAD" {
                assert!(headers.contains("Content-Length: 10"));
            }
        }
        worker.join().unwrap();
    }
}

pub(super) fn track_media(
    catalog: &Catalog,
    root: &Path,
    id: &str,
    media: Media,
    range: Option<&str>,
    head: bool,
) -> Result<ResponseBox, Failure> {
    let row = catalog.track(id)?
        .filter(|row| !row.missing)
        .ok_or_else(|| Failure::missing("the song is not available"))?;

    if media != Media::Audio {
        let path = sidecar(root, &row, media)
            .ok_or_else(|| Failure::missing("the requested media is not available"))?;
        return audio_stream::api_file_response(&path, range, head).map_err(audio_error);
    }

    if library::is_audio_link(Path::new(&row.rel_path)) {
        let audio = library::audio_file(root, &row)
            .map_err(|_| Failure::missing("the song is not available"))?;
        return audio_stream::api_file_response(&audio, range, head).map_err(audio_error);
    }

    let songs = root.join(library::SONGS_DIR).canonicalize()
        .map_err(|_| Failure::missing("the song is not available"))?;
    let audio = audio_stream::resolve_audio(root, &songs, &row.rel_path)
        .filter(|path| path.is_file() && library::has_extension(path, library::AUDIO_EXTENSIONS))
        .ok_or_else(|| Failure::missing("the song is not available"))?;
    audio_stream::api_file_response(&audio, range, head).map_err(audio_error)
}

fn sidecar(root: &Path, row: &TrackRow, media: Media) -> Option<std::path::PathBuf> {
    let songs = root.join(library::SONGS_DIR).canonicalize().ok()?;
    let dir = library::track_dir(root, &row.id).canonicalize().ok()?;
    if dir.parent() != Some(songs.as_path()) {
        return None;
    }
    let recorded = match media {
        Media::Cover => row.cover_path.as_deref(),
        Media::Lyrics => row.lyrics_path.as_deref(),
        Media::Audio => return None,
    };
    let path = recorded.map(|path| root.join(path))
        .or_else(|| match media {
            Media::Cover => library::cover_in(&dir),
            Media::Lyrics => library::lyrics_in(&dir),
            Media::Audio => None,
        })?
        .canonicalize().ok()?;
    let valid = match media {
        Media::Cover => library::is_cover_file(&path),
        Media::Lyrics => library::has_extension(&path, library::LYRICS_EXTENSIONS),
        Media::Audio => false,
    };
    (path.parent() == Some(dir.as_path()) && path.is_file() && valid).then_some(path)
}

fn audio_error(error: std::io::Error) -> Failure {
    if error.kind() == ErrorKind::NotFound {
        Failure::missing("the song is not available")
    } else {
        Failure::failed("the song could not be streamed")
    }
}
