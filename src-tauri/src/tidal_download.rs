use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use rff_core::{CodecId, Error as FormatError};
use rff_format::FormatRegistry;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::download::{self, Downloaded, Job};
use crate::source::TrackMeta;
use crate::state::Store;
use crate::tidal_auth::{self, Session};

const API: &str = "https://api.tidal.com/v1";
const MAX_AUDIO_BYTES: u64 = 4 * 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Quality {
    Low96,
    Low320,
    High,
    Max,
}

impl Quality {
    fn from_setting(value: &str) -> Self {
        match value {
            "low96" => Self::Low96,
            "low320" => Self::Low320,
            "high" => Self::High,
            _ => Self::Max,
        }
    }

    fn requests(self) -> &'static [&'static str] {
        match self {
            Self::Low96 => &["LOW"],
            Self::Low320 => &["HIGH", "LOW"],
            Self::High => &["LOSSLESS", "HIGH", "LOW"],
            Self::Max => &["HI_RES_LOSSLESS", "LOSSLESS", "HIGH", "LOW"],
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AudioCodec {
    Flac,
    Aac,
}

struct AudioFragments {
    parts: Vec<playdash::Fragment>,
    codec: AudioCodec,
    fragmented: bool,
}

fn quality_rank(value: &str) -> Option<u8> {
    match value {
        "LOW" => Some(0),
        "HIGH" => Some(1),
        "LOSSLESS" => Some(2),
        "HI_RES_LOSSLESS" | "HIRES_LOSSLESS" => Some(3),
        _ => None,
    }
}

fn matches_codec(value: &str, codec: AudioCodec) -> bool {
    let value = value.trim().to_ascii_lowercase();
    match codec {
        AudioCodec::Flac => value == "flac",
        AudioCodec::Aac => value == "aac" || value.starts_with("mp4a.40."),
    }
}

pub(crate) fn get(session: &Session, path: &str, params: &[(&str, &str)]) -> Result<Value, String> {
    let response = crate::tidal::client()?.get(format!("{API}{path}"))
        .bearer_auth(&session.access_token)
        .query(&[("countryCode", session.country.as_str())])
        .query(params)
        .timeout(Duration::from_secs(30))
        .send().map_err(|_| "Could not reach Tidal.".to_string())?;
    if !response.status().is_success() {
        return Err(format!("Tidal could not provide the requested information (HTTP {}).", response.status().as_u16()));
    }
    response.json().map_err(|_| "Tidal returned an unreadable response.".to_string())
}

fn track_id(meta: &TrackMeta) -> Result<String, String> {
    meta.tidal_id().as_deref().and_then(|id| id.parse::<u64>().ok())
        .filter(|id| *id > 0).map(|id| id.to_string())
        .ok_or_else(|| "The Tidal track ID is invalid.".to_string())
}

fn fragments(value: &Value, requested: &str) -> Result<AudioFragments, String> {
    let quality = value["audioQuality"].as_str().unwrap_or_default();
    let rank = quality_rank(quality).ok_or("Tidal returned an unsupported audio quality.")?;
    if rank > quality_rank(requested).ok_or("The requested Tidal audio quality is invalid.")? {
        return Err("Tidal returned audio above the selected quality limit.".to_string());
    }
    let codec = if rank >= 2 { AudioCodec::Flac } else { AudioCodec::Aac };
    if value["assetPresentation"].as_str().is_some_and(|value| value != "FULL") {
        return Err("Tidal provided a preview rather than the full track.".to_string());
    }
    let encoded = value["manifest"].as_str().ok_or("Tidal returned no audio manifest.")?;
    let decoded = STANDARD.decode(encoded).map_err(|_| "Tidal returned an invalid audio manifest.")?;
    let kind = value["manifestMimeType"].as_str().unwrap_or_default().split(';').next().unwrap_or_default();
    if kind.eq_ignore_ascii_case("application/vnd.tidal.bts") {
        let manifest: tidalrs::BtsManifest = serde_json::from_slice(&decoded)
            .map_err(|_| "Tidal returned an invalid audio manifest.")?;
        if !manifest.encryption_type.eq_ignore_ascii_case("NONE") {
            return Err("Encrypted Tidal audio is not supported.".to_string());
        }
        if !matches_codec(&manifest.codecs, codec) {
            return Err("Tidal returned an unsupported audio codec.".to_string());
        }
        let url = manifest.urls.into_iter().next().ok_or("Tidal returned no audio URL.")?;
        return Ok(AudioFragments { parts: vec![playdash::Fragment::new(url)], codec, fragmented: false });
    }
    if !kind.eq_ignore_ascii_case("application/dash+xml") {
        return Err("Tidal returned an unsupported audio manifest.".to_string());
    }
    let xml = String::from_utf8(decoded).map_err(|_| "Tidal returned an invalid audio manifest.")?;
    let lower = xml.to_lowercase();
    if lower.contains("contentprotection") {
        return Err("Encrypted Tidal audio is not supported.".to_string());
    }
    if lower.contains("segmentbase") {
        return Err("This Tidal audio manifest uses an unsupported segment index.".to_string());
    }
    let manifest = playdash::DashManifest::new(xml)
        .map_err(|_| "Tidal returned an unsupported audio manifest.")?;
    let representation = manifest.representations()
        .filter(|representation| representation.codecs.is_some_and(|codecs|
            codecs.split(',').any(|name| matches_codec(name, codec))))
        .max_by_key(|representation| representation.bandwidth.unwrap_or(0))
        .ok_or("Tidal did not provide a compatible audio representation.")?;
    if manifest.protection_scheme(representation.id)
        .map_err(|_| "Could not inspect the Tidal audio manifest.")?.is_some() {
        return Err("Encrypted Tidal audio is not supported.".to_string());
    }
    let fragments = manifest.fragments(representation.id)
        .map_err(|_| "Tidal returned an unsupported audio manifest.")?;
    if fragments.len() < 2 || fragments.len() > 100_000 {
        return Err("Tidal returned an incomplete audio manifest.".to_string());
    }
    Ok(AudioFragments { parts: fragments, codec, fragmented: true })
}

fn fetch_fragments(parts: &[playdash::Fragment], output: &Path) -> Result<(), String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    let client = CLIENT.get_or_init(|| crate::source::client_builder().https_only(true)
        .build().map_err(|_| "Could not prepare the Tidal audio connection.".to_string()))
        .as_ref().map_err(Clone::clone)?;
    let mut file = File::create(output).map_err(|_| "Could not prepare the audio download.")?;
    let mut total = 0u64;
    for part in parts {
        let url = reqwest::Url::parse(&part.url).map_err(|_| "Tidal returned an invalid audio URL.")?;
        if url.scheme() != "https" || url.host_str().is_none() {
            return Err("Tidal returned an insecure audio URL.".to_string());
        }
        let mut request = client.get(url).timeout(Duration::from_secs(120));
        if let Some(range) = &part.range {
            request = request.header(reqwest::header::RANGE, format!("bytes={}-{}", range.start(), range.end()));
        }
        let mut response = request.send().map_err(|_| "Could not download Tidal audio.")?;
        if !response.status().is_success() || response.url().scheme() != "https"
            || (part.range.is_some() && response.status() != reqwest::StatusCode::PARTIAL_CONTENT) {
            return Err("Tidal could not provide the complete audio.".to_string());
        }
        if let Some(range) = &part.range {
            let valid = response.headers().get(reqwest::header::CONTENT_RANGE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("bytes "))
                .and_then(|value| value.split_once('/'))
                .is_some_and(|(actual, total)| {
                    actual == format!("{}-{}", range.start(), range.end())
                        && (total == "*" || total.parse::<u64>().is_ok_and(|total| total > *range.end()))
                });
            if !valid {
                return Err("Tidal returned an incorrect audio range.".to_string());
            }
        }
        let content_length = response.content_length();
        let remaining = MAX_AUDIO_BYTES.saturating_sub(total);
        let copied = std::io::copy(&mut response.by_ref().take(remaining.saturating_add(1)), &mut file)
            .map_err(|_| "Could not save the Tidal audio.")?;
        if copied == 0 || copied > remaining || part.known_size().is_some_and(|size| size != copied)
            || content_length.is_some_and(|size| size != copied)
        {
            return Err("The Tidal audio was incomplete or too large.".to_string());
        }
        total += copied;
    }
    file.flush().map_err(|_| "Could not save the Tidal audio.".to_string())
}

fn remux(input: &Path, output: &Path, codec: AudioCodec) -> Result<(), String> {
    let mut formats = FormatRegistry::new();
    rff_format_mp4::register(&mut formats);
    rff_format_flac::register(&mut formats);
    let mut demuxer = formats.open_demuxer_seekable("mp4", Box::new(
        File::open(input).map_err(|_| "Could not read the downloaded audio.")?))
        .map_err(|_| "The Tidal audio container is not supported.")?;
    let wanted = match codec { AudioCodec::Flac => CodecId::Flac, AudioCodec::Aac => CodecId::Aac };
    let stream = demuxer.read_header().map_err(|_| "Could not read the Tidal audio container.")?
        .into_iter().find(|stream| stream.codec_id == wanted)
        .ok_or("The Tidal audio has an unexpected codec.")?;
    let index = stream.index;
    let file = File::create(output).map_err(|_| "Could not prepare the audio file.")?;
    let mut muxer = match codec {
        AudioCodec::Flac => formats.open_muxer("flac", Box::new(file)),
        AudioCodec::Aac => formats.open_muxer_seekable("mp4", Box::new(file)),
    }.map_err(|_| "Could not prepare the audio file.")?;
    muxer.write_header(&[stream]).map_err(|_| "Could not remux the Tidal audio.")?;
    loop {
        match demuxer.read_packet() {
            Ok(packet) if packet.stream_index == index =>
                muxer.write_packet(&packet).map_err(|_| "Could not remux the Tidal audio.")?,
            Ok(_) => {}
            Err(FormatError::Eof) => break,
            Err(_) => return Err("The Tidal audio container is incomplete.".to_string()),
        }
    }
    muxer.write_trailer().map_err(|_| "Could not finish the Tidal audio.".to_string())
}

fn decoded_samples(path: &Path, codec: AudioCodec) -> Result<u64, String> {
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_AAC, CODEC_TYPE_FLAC};
    use symphonia::core::errors::Error;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let file = File::open(path).map_err(|_| "Could not read the Tidal audio.")?;
    let stream = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    let (extension, expected) = match codec {
        AudioCodec::Flac => ("flac", CODEC_TYPE_FLAC),
        AudioCodec::Aac => ("m4a", CODEC_TYPE_AAC),
    };
    hint.with_extension(extension);
    let mut format = symphonia::default::get_probe()
        .format(&hint, stream, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|_| "The Tidal audio is not valid.")?.format;
    let track = format.tracks().iter().find(|track| track.codec_params.codec == expected)
        .ok_or("The Tidal audio has an unexpected codec.")?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|_| "Could not decode the Tidal audio.")?;
    let mut samples = 0u64;
    loop {
        let packet = match format.next_packet() {
            Ok(packet) => packet,
            Err(Error::IoError(error)) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(_) => return Err("The Tidal audio is incomplete or damaged.".to_string()),
        };
        if packet.track_id() == track_id {
            let decoded = decoder.decode(&packet)
                .map_err(|_| "The Tidal audio is incomplete or damaged.")?;
            samples = samples.checked_add(decoded.frames() as u64)
                .ok_or("The Tidal audio is too long.")?;
        }
    }
    if samples == 0 || samples >= (1u64 << 36) {
        return Err("The Tidal audio has no valid duration.".to_string());
    }
    Ok(samples)
}

fn validate_flac(path: &Path, quality: Quality) -> Result<(), String> {
    let samples = decoded_samples(path, AudioCodec::Flac)?;
    let mut file = OpenOptions::new().read(true).write(true).open(path)
        .map_err(|_| "Could not finish the FLAC audio.")?;
    let mut header = [0u8; 26];
    file.read_exact(&mut header).map_err(|_| "The Tidal FLAC audio is incomplete.")?;
    if &header[..4] != b"fLaC" || header[4] & 0x7f != 0 || header[5..8] != [0, 0, 34] {
        return Err("The Tidal FLAC audio has invalid stream information.".to_string());
    }
    let mut packed = u64::from_be_bytes(header[18..26].try_into().unwrap());
    let sample_rate = packed >> 44;
    let bit_depth = ((packed >> 36) & 31) + 1;
    if (quality == Quality::High && (sample_rate > 44_100 || bit_depth > 16))
        || (quality == Quality::Max && (sample_rate > 192_000 || bit_depth > 24))
    {
        return Err("The Tidal audio exceeds the selected quality limit.".to_string());
    }
    let declared = packed & ((1u64 << 36) - 1);
    if declared != 0 && declared != samples {
        return Err("The Tidal FLAC audio is incomplete or damaged.".to_string());
    }
    if declared == 0 {
        packed |= samples;
        file.seek(SeekFrom::Start(18)).and_then(|_| file.write_all(&packed.to_be_bytes()))
            .map_err(|_| "Could not finish the FLAC audio.")?;
    }
    Ok(())
}

pub(crate) fn fetch(app: &AppHandle, job: &Job<'_>) -> Result<Downloaded, String> {
    let session = tidal_auth::session(app)?;
    let id = track_id(job.meta)?;
    let quality = Quality::from_setting(&app.state::<Store>().snapshot().settings.tidal_quality);
    let mut result = None;
    for requested in quality.requests() {
        let info = get(&session, &format!("/tracks/{id}/playbackinfopostpaywall"), &[
            ("audioquality", requested), ("playbackmode", "STREAM"), ("assetpresentation", "FULL"),
        ]);
        match info.and_then(|info| fragments(&info, requested)) {
            Ok(parts) => { result = Some(Ok(parts)); break; }
            Err(error) => result = Some(Err(error)),
        }
    }
    let audio = result.ok_or("Tidal provided no audio.")??;
    fs::create_dir_all(&job.dir).map_err(|_| "Could not prepare the download folder.")?;
    let encoded = job.dir.join("tidal-audio.part");
    let target = job.dir.join(match audio.codec { AudioCodec::Flac => "audio.flac", AudioCodec::Aac => "audio.m4a" });
    let result = (|| {
        fetch_fragments(&audio.parts, &encoded)?;
        let mut signature = [0u8; 4];
        File::open(&encoded).and_then(|mut file| file.read_exact(&mut signature))
            .map_err(|_| "The Tidal audio was incomplete.")?;
        if (audio.codec == AudioCodec::Flac && &signature == b"fLaC")
            || (audio.codec == AudioCodec::Aac && !audio.fragmented)
        {
            fs::rename(&encoded, &target).map_err(|_| "Could not prepare the audio file.")?;
        } else {
            remux(&encoded, &target, audio.codec)?;
        }
        match audio.codec {
            AudioCodec::Flac => validate_flac(&target, quality)?,
            AudioCodec::Aac => { decoded_samples(&target, AudioCodec::Aac)?; }
        }
        download::landed(&target, job.meta)?;
        let cover = job.cover.as_deref().and_then(|path| fs::read(path).ok())
            .or_else(|| download::fetch_cover(job.meta.cover_url.as_deref()));
        download::tag(&target, job.meta, cover)?;
        Ok(Downloaded { path: target.clone(), youtube_id: None, tidal_id: Some(id), source: "tidal" })
    })();
    let _ = fs::remove_file(&encoded);
    if result.is_err() {
        let _ = fs::remove_file(&target);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use lofty::prelude::{Accessor, AudioFile, TaggedFileExt};
    use serde_json::json;

    #[test]
    fn requires_an_exact_tidal_track_id() {
        let mut meta = TrackMeta::default();
        assert!(track_id(&meta).is_err());
        meta.tidal_id = Some("123".into());
        assert_eq!(track_id(&meta).unwrap(), "123");
        meta.tidal_id = Some("invalid".into());
        assert!(track_id(&meta).is_err());
    }

    #[test]
    fn requests_never_exceed_the_selected_quality() {
        assert_eq!(Quality::from_setting("low96").requests(), &["LOW"]);
        assert_eq!(Quality::from_setting("low320").requests(), &["HIGH", "LOW"]);
        assert_eq!(Quality::from_setting("high").requests(), &["LOSSLESS", "HIGH", "LOW"]);
        assert_eq!(Quality::from_setting("max").requests(), &["HI_RES_LOSSLESS", "LOSSLESS", "HIGH", "LOW"]);
        assert_eq!(Quality::from_setting("").requests(), Quality::Max.requests());
    }

    #[test]
    fn manifests_enforce_quality_codec_and_encryption() {
        let bts = |quality: &str, codec: &str, encryption: &str| json!({
            "audioQuality": quality, "assetPresentation": "FULL",
            "manifestMimeType": "application/vnd.tidal.bts",
            "manifest": STANDARD.encode(json!({
                "mimeType": "audio/flac", "codecs": codec, "encryptionType": encryption,
                "urls": ["https://cdn.example/audio"]
            }).to_string())
        });
        assert_eq!(fragments(&bts("LOSSLESS", "flac", "NONE"), "LOSSLESS").unwrap().parts.len(), 1);
        assert_eq!(fragments(&bts("HIGH", "mp4a.40.2", "NONE"), "HIGH").unwrap().codec, AudioCodec::Aac);
        assert!(fragments(&bts("HIGH", "mp4a.40.2", "NONE"), "LOW").is_err());
        assert!(fragments(&bts("HIGH", "flac", "NONE"), "HIGH").is_err());
        assert!(fragments(&bts("LOSSLESS", "aac", "NONE"), "LOSSLESS").is_err());
        assert!(fragments(&bts("LOSSLESS", "flac", "AES"), "LOSSLESS").is_err());

        let xml = r#"<MPD><Period><AdaptationSet mimeType="audio/mp4">
            <Representation id="FLAC" codecs="flac" bandwidth="1000">
            <SegmentTemplate initialization="https://cdn.example/init.mp4"
                media="https://cdn.example/$Number$.m4s" timescale="1000">
                <SegmentTimeline><S d="2000" r="1"/></SegmentTimeline>
            </SegmentTemplate></Representation></AdaptationSet></Period></MPD>"#;
        let dash = |xml: &str| json!({
            "audioQuality": "HI_RES_LOSSLESS", "manifestMimeType": "application/dash+xml",
            "manifest": STANDARD.encode(xml)
        });
        assert_eq!(fragments(&dash(xml), "HI_RES_LOSSLESS").unwrap().parts.len(), 3);
        let aac = json!({
            "audioQuality": "HIGH", "manifestMimeType": "application/dash+xml",
            "manifest": STANDARD.encode(xml.replace("codecs=\"flac\"", "codecs=\"mp4a.40.2\""))
        });
        assert_eq!(fragments(&aac, "HIGH").unwrap().codec, AudioCodec::Aac);
        assert!(fragments(&dash(xml), "LOSSLESS").is_err());
        assert!(fragments(&dash(&xml.replace("<Representation", "<ContentProtection/><Representation")), "HI_RES_LOSSLESS").is_err());
        assert!(fragments(&dash(&xml.replace("<Representation", "<SegmentBase/><Representation")), "HI_RES_LOSSLESS").is_err());
    }

    #[test]
    fn remuxed_flac_has_valid_duration_and_tags() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("synthetic.mp4");
        let output = dir.path().join("audio.flac");
        fs::write(&input, include_bytes!("../../tests/fixtures/tidal-synthetic.mp4")).unwrap();
        remux(&input, &output, AudioCodec::Flac).unwrap();
        validate_flac(&output, Quality::Max).unwrap();
        let meta = TrackMeta {
            title: "Song".into(), artists: vec!["Artist".into()],
            duration_ms: Some(3_000), ..TrackMeta::default()
        };
        download::landed(&output, &meta).unwrap();
        download::tag(&output, &meta, None).unwrap();
        let file = lofty::read_from_path(&output).unwrap();
        assert_eq!(file.properties().duration().as_millis(), 3_000);
        assert_eq!(file.primary_tag().unwrap().title().as_deref(), Some("Song"));
    }

    #[test]
    fn remuxed_aac_has_valid_duration_and_tags() {
        let dir = tempfile::tempdir().unwrap();
        let input = dir.path().join("synthetic.mp4");
        let output = dir.path().join("audio.m4a");
        fs::write(&input, include_bytes!("../../tests/fixtures/tidal-synthetic-aac.mp4")).unwrap();
        remux(&input, &output, AudioCodec::Aac).unwrap();
        assert!(decoded_samples(&output, AudioCodec::Aac).unwrap() > 0);
        let meta = TrackMeta {
            title: "Song".into(), artists: vec!["Artist".into()],
            duration_ms: Some(3_000), ..TrackMeta::default()
        };
        download::landed(&output, &meta).unwrap();
        download::tag(&output, &meta, None).unwrap();
        let file = lofty::read_from_path(&output).unwrap();
        assert!(file.properties().duration().as_millis().abs_diff(3_000) < 100);
        assert_eq!(file.primary_tag().unwrap().title().as_deref(), Some("Song"));
    }
}
