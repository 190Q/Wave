//! A local HTTP API over the running app.
//!
//! When enabled, it is bound to 127.0.0.1 only and answers each request on a
//! thread of its own, so a command waiting on the window cannot hold up the
//! port. Everything Rust owns - the library, the playlists, the settings and
//! the listening record - is answered here directly. Playback and the live
//! player state live in the webview, so those are relayed over `api-command`
//! and answered once the window reports back; see `player.rs`.
//!
//! There is no token. The `Host` header is checked against the loopback names,
//! which is the one guard against a page reaching the port through DNS
//! rebinding, and no CORS headers are sent, so a browser cannot read a reply.

pub mod player;
pub mod routes;
mod server;
mod stream;

use std::io::Read;
use std::sync::Arc;
use std::thread;
use std::time::Instant;

use serde::Serialize;
use serde_json::{Map, Value, json};
use tauri::{AppHandle, Manager};
use tiny_http::{Header, Request, Response, ResponseBox, Server, StatusCode};

use crate::source::read_env;

pub use server::Api;
use server::RunningServer;

/// The version of the endpoint list, so a caller can tell whether it is talking
/// to an API whose list it knows.
pub const API_VERSION: u32 = 3;

/// Where the API is published unless the config says otherwise. Spotify's own
/// sign-in callback already owns 45678.
pub const DEFAULT_PORT: u16 = 45679;

/// Sent to the window when the API wants the player to do something.
pub const COMMAND_EVENT: &str = "api-command";

/// Sent to the window with a `ScanSummary` after an API scan or delete.
pub const LIBRARY_EVENT: &str = "library-changed";

pub const ANALYTICS_EVENT: &str = "analytics-changed";

const MAX_ANALYTICS_MERGE_BYTES: usize = 64 * 1024 * 1024;

type Reply = ResponseBox;

impl Api {
    pub fn set_enabled(&self, app: &AppHandle, enabled: bool) -> Result<(), String> {
        self.set_enabled_with(enabled, || start(app))
    }
}

fn start(app: &AppHandle) -> Result<RunningServer, String> {
    let env = read_env(app);
    let configured_port = port_of(env.api_port.as_deref());
    #[cfg(desktop)]
    let shared = crate::dev_library::shared();
    #[cfg(not(desktop))]
    let shared = false;
    let address = format!("127.0.0.1:{}", listen_port(configured_port, shared));
    let server = server::bind(&address).map_err(|error| {
        format!("The local API could not bind to {address}: {error}. Set WAVE_API_PORT in the config to use another port.")
    })?;
    let port = server.server_addr().to_ip()
        .ok_or_else(|| "The local API did not report its address.".to_string())?
        .port();
    if shared {
        eprintln!("wave: development local API listening on 127.0.0.1:{port}");
    }

    let started_at = Instant::now();
    let listening = server.clone();
    let handle = app.clone();
    let thread = thread::spawn(move || accept(listening, handle, port, started_at));

    Ok(RunningServer {
        server,
        thread,
    })
}

/// Takes one request at a time and answers each on a thread of its own.
fn accept(server: Arc<Server>, app: AppHandle, port: u16, started_at: Instant) {
    for mut request in server.incoming_requests() {
        let app = app.clone();
        thread::spawn(move || {
            let Ok(work) = crate::profiles::Work::try_start() else {
                let _ = request.respond(error_reply(503, "a profile switch is in progress"));
                return;
            };
            let reply = answer(&app, port, started_at, &mut request);
            drop(work);
            let _ = request.respond(reply);
        });
    }
}

/// Reads one request and answers it.
fn answer(app: &AppHandle, port: u16, started_at: Instant, request: &mut Request) -> Reply {
    if !loopback(request) {
        return error_reply(403, "the local API only answers to 127.0.0.1 and localhost");
    }

    let method = request.method().as_str().to_string();
    let url = request.url().to_string();
    let (path, query) = match url.split_once('?') {
        Some((path, query)) => (path, query),
        None => (url.as_str(), ""),
    };

    let Some(route) = route(&method, path) else {
        return error_reply(404, format!("there is no {method} {path} endpoint"));
    };

    if let Route::TrackMedia(id, kind) = &route {
        let root = match crate::library::library_root(app) {
            Ok(root) => root,
            Err(error) => return refused(Failure::failed(error)),
        };
        return match stream::track_media(
            &app.state::<crate::catalog::Catalog>(),
            &root,
            id,
            *kind,
            header(request, "Range"),
            method == "HEAD",
        ) {
            Ok(response) => response,
            Err(failure) => refused(failure),
        };
    }

    let merging = route == Route::AnalyticsMerge;
    if merging {
        if let Err(failure) =
            merge_request_allowed(header(request, "Origin"), header(request, "Content-Type"))
        {
            return refused(failure);
        }
    }
    let mut bytes = Vec::new();
    let read = if merging {
        request.as_reader().take((MAX_ANALYTICS_MERGE_BYTES + 1) as u64).read_to_end(&mut bytes)
    } else {
        request.as_reader().read_to_end(&mut bytes)
    };
    if let Err(error) = read {
        return error_reply(400, format!("the body could not be read: {error}"));
    }
    if merging && bytes.len() > MAX_ANALYTICS_MERGE_BYTES {
        return error_reply(413, "the analytics snapshot is larger than 64 MiB");
    }
    let raw = match String::from_utf8(bytes) {
        Ok(raw) => raw,
        Err(error) => return error_reply(400, format!("the body is not UTF-8: {error}")),
    };
    let body = match Body::parse(&raw) {
        Ok(body) => body,
        Err(failure) => return refused(failure),
    };

    let call = Call {
        app,
        port,
        started_at,
        query: Params::parse(query),
        body,
    };

    match routes::dispatch(&call, route) {
        Ok(value) => json_reply(200, &value),
        Err(failure) => refused(failure),
    }
}

/// One endpoint of the API, as `GET /api` lists it.
pub struct Endpoint {
    pub method: &'static str,
    pub path: &'static str,
    pub description: &'static str,
}

/// Every endpoint, in the order the index publishes them. The path parameters
/// are the ones a caller fills in, and nothing else is.
pub const ENDPOINTS: &[Endpoint] = &[
    Endpoint {
        method: "GET",
        path: "/api",
        description: "this list",
    },
    Endpoint {
        method: "GET",
        path: "/api/health",
        description: "the app, the API version, the port and how long the server has been up",
    },
    Endpoint {
        method: "GET",
        path: "/api/player",
        description: "what the window is playing",
    },
    Endpoint {
        method: "GET",
        path: "/api/player/queue",
        description: "the queue in play order, each entry resolved to a song",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/play",
        description: "resume, or play {trackId}, or the song a {query} finds",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/pause",
        description: "pause",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/toggle",
        description: "play or pause",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/next",
        description: "the next song",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/previous",
        description: "the song before",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/stop",
        description: "stop, and go back to the start",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/seek",
        description: "{positionMs}, {fraction} or {byMs}",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/volume",
        description: "{volume} from 0 to 100, or {by} a step",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/mute",
        description: "{muted}",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/shuffle",
        description: "{on}",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/repeat",
        description: "{mode}, off or all",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/queue",
        description: "{trackIds, sourceId?, sourceName?, startTrackId?} replaces the queue",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/queue/append",
        description: "{trackId} goes on the end",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/queue/next",
        description: "{trackId} plays after the current song",
    },
    Endpoint {
        method: "DELETE",
        path: "/api/player/queue/{trackId}",
        description: "takes a song out of the queue",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/collections/{id}/play",
        description: "plays a playlist, an album, an artist or Liked Songs",
    },
    Endpoint {
        method: "POST",
        path: "/api/player/collections/{id}/open",
        description: "loads a collection without starting it",
    },
    Endpoint {
        method: "GET",
        path: "/api/library",
        description: "where the library is, what it holds, and where its files are",
    },
    Endpoint {
        method: "GET",
        path: "/api/tracks",
        description: "?q=&limit=&offset=, with q matched the way wave search matches",
    },
    Endpoint {
        method: "GET",
        path: "/api/tracks/{id}",
        description: "one song",
    },
    Endpoint {
        method: "GET",
        path: "/api/tracks/{id}/audio",
        description: "the original audio, with byte-range seeking",
    },
    Endpoint {
        method: "HEAD",
        path: "/api/tracks/{id}/audio",
        description: "the original audio headers",
    },
    Endpoint {
        method: "GET",
        path: "/api/tracks/{id}/cover",
        description: "the song's cover, when available",
    },
    Endpoint {
        method: "HEAD",
        path: "/api/tracks/{id}/cover",
        description: "the song's cover headers",
    },
    Endpoint {
        method: "GET",
        path: "/api/tracks/{id}/lyrics",
        description: "the song's lyrics, when available",
    },
    Endpoint {
        method: "HEAD",
        path: "/api/tracks/{id}/lyrics",
        description: "the song's lyrics headers",
    },
    Endpoint {
        method: "POST",
        path: "/api/library/scan",
        description: "re-reads the library folder and answers with the summary",
    },
    Endpoint {
        method: "POST",
        path: "/api/likes",
        description: "{trackIds, liked} puts songs in Liked Songs or takes them out",
    },
    Endpoint {
        method: "DELETE",
        path: "/api/tracks",
        description: "{trackIds}, with their files",
    },
    Endpoint {
        method: "GET",
        path: "/api/logs/import",
        description: "?lines=200, the path and the tail of the download log",
    },
    Endpoint {
        method: "GET",
        path: "/api/playlists",
        description: "the playlists",
    },
    Endpoint {
        method: "GET",
        path: "/api/playlists/{id}",
        description: "one playlist and its songs in play order",
    },
    Endpoint {
        method: "POST",
        path: "/api/playlists",
        description: "{name} makes a playlist",
    },
    Endpoint {
        method: "PATCH",
        path: "/api/playlists/{id}",
        description: "{name} renames a playlist",
    },
    Endpoint {
        method: "DELETE",
        path: "/api/playlists/{id}",
        description: "deletes a playlist",
    },
    Endpoint {
        method: "POST",
        path: "/api/playlists/{id}/tracks",
        description: "{trackIds} are added",
    },
    Endpoint {
        method: "DELETE",
        path: "/api/playlists/{id}/tracks",
        description: "{trackIds} are removed",
    },
    Endpoint {
        method: "PUT",
        path: "/api/playlists/{id}/tracks",
        description: "{trackIds} sets the order",
    },
    Endpoint {
        method: "GET",
        path: "/api/settings",
        description: "the settings",
    },
    Endpoint {
        method: "PATCH",
        path: "/api/settings",
        description: "a partial settings object, merged onto the current one",
    },
    Endpoint {
        method: "GET",
        path: "/api/state",
        description: "the whole persisted state",
    },
    Endpoint {
        method: "GET",
        path: "/api/tools",
        description: "what wave tools --json reports",
    },
    Endpoint {
        method: "GET",
        path: "/api/analytics/stats",
        description: "what the listening record holds",
    },
    Endpoint {
        method: "GET",
        path: "/api/analytics/export",
        description: "a complete listening record snapshot",
    },
    Endpoint {
        method: "POST",
        path: "/api/analytics/merge",
        description: "merge a listening record snapshot without replacing local listens",
    },
    Endpoint {
        method: "GET",
        path: "/api/analytics/history",
        description: "?from=&to=&limit=&afterStartedAt=&afterListenId=",
    },
    Endpoint {
        method: "GET",
        path: "/api/analytics/top-songs",
        description: "?from=&to=&limit=",
    },
    Endpoint {
        method: "GET",
        path: "/api/analytics/swell",
        description: "?from=&to=&bucket=",
    },
    Endpoint {
        method: "GET",
        path: "/api/analytics/seeds",
        description: "?limit=",
    },
    Endpoint {
        method: "DELETE",
        path: "/api/analytics",
        description: "drops the whole listening record",
    },
];

/// Where a request is going, with whatever the path carried.
#[derive(Debug, PartialEq, Eq)]
pub enum Route {
    Index,
    Health,
    Player,
    PlayerQueue,
    PlayerPlay,
    PlayerPause,
    PlayerToggle,
    PlayerNext,
    PlayerPrevious,
    PlayerStop,
    PlayerSeek,
    PlayerVolume,
    PlayerMute,
    PlayerShuffle,
    PlayerRepeat,
    PlayerQueueReplace,
    PlayerQueueAppend,
    PlayerQueueNext,
    PlayerQueueRemove(String),
    PlayerCollectionPlay(String),
    PlayerCollectionOpen(String),
    Library,
    Tracks,
    Track(String),
    TrackMedia(String, stream::Media),
    LibraryScan,
    Likes,
    TracksDelete,
    ImportLog,
    Playlists,
    Playlist(String),
    PlaylistCreate,
    PlaylistRename(String),
    PlaylistDelete(String),
    PlaylistTracksAdd(String),
    PlaylistTracksRemove(String),
    PlaylistTracksOrder(String),
    Settings,
    SettingsPatch,
    State,
    Tools,
    AnalyticsStats,
    AnalyticsExport,
    AnalyticsMerge,
    AnalyticsHistory,
    AnalyticsTopSongs,
    AnalyticsSwell,
    AnalyticsSeeds,
    AnalyticsClear,
}

/// Works out where a request is going, or nothing when there is no such
/// endpoint.
///
/// The path is matched segment by segment, so the endpoints that carry a path
/// parameter are told apart from the fixed ones beside them, and a query string
/// is not part of the path.
pub fn route(method: &str, path: &str) -> Option<Route> {
    let path = path.split('?').next().unwrap_or(path);
    let segments: Vec<String> = path
        .trim_end_matches('/')
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(|segment| decode(segment, false))
        .collect();

    // Everything is under /api, which is also what keeps the port from
    // answering for anything else it might be asked.
    if segments.first().map(String::as_str) != Some("api") {
        return None;
    }
    let rest: Vec<&str> = segments[1..].iter().map(String::as_str).collect();

    Some(match (method, rest.as_slice()) {
        ("GET", []) => Route::Index,
        ("GET", ["health"]) => Route::Health,

        ("GET", ["player"]) => Route::Player,
        ("GET", ["player", "queue"]) => Route::PlayerQueue,
        ("POST", ["player", "play"]) => Route::PlayerPlay,
        ("POST", ["player", "pause"]) => Route::PlayerPause,
        ("POST", ["player", "toggle"]) => Route::PlayerToggle,
        ("POST", ["player", "next"]) => Route::PlayerNext,
        ("POST", ["player", "previous"]) => Route::PlayerPrevious,
        ("POST", ["player", "stop"]) => Route::PlayerStop,
        ("POST", ["player", "seek"]) => Route::PlayerSeek,
        ("POST", ["player", "volume"]) => Route::PlayerVolume,
        ("POST", ["player", "mute"]) => Route::PlayerMute,
        ("POST", ["player", "shuffle"]) => Route::PlayerShuffle,
        ("POST", ["player", "repeat"]) => Route::PlayerRepeat,
        ("POST", ["player", "queue"]) => Route::PlayerQueueReplace,
        ("POST", ["player", "queue", "append"]) => Route::PlayerQueueAppend,
        ("POST", ["player", "queue", "next"]) => Route::PlayerQueueNext,
        ("DELETE", ["player", "queue", track]) => Route::PlayerQueueRemove(track.to_string()),
        ("POST", ["player", "collections", id, "play"]) => {
            Route::PlayerCollectionPlay(id.to_string())
        }
        ("POST", ["player", "collections", id, "open"]) => {
            Route::PlayerCollectionOpen(id.to_string())
        }

        ("GET", ["library"]) => Route::Library,
        ("GET", ["tracks"]) => Route::Tracks,
        ("GET", ["tracks", id]) => Route::Track(id.to_string()),
        ("GET" | "HEAD", ["tracks", id, "audio"]) => Route::TrackMedia(id.to_string(), stream::Media::Audio),
        ("GET" | "HEAD", ["tracks", id, "cover"]) => Route::TrackMedia(id.to_string(), stream::Media::Cover),
        ("GET" | "HEAD", ["tracks", id, "lyrics"]) => Route::TrackMedia(id.to_string(), stream::Media::Lyrics),
        ("POST", ["library", "scan"]) => Route::LibraryScan,
        ("POST", ["likes"]) => Route::Likes,
        ("DELETE", ["tracks"]) => Route::TracksDelete,
        ("GET", ["logs", "import"]) => Route::ImportLog,

        ("GET", ["playlists"]) => Route::Playlists,
        ("GET", ["playlists", id]) => Route::Playlist(id.to_string()),
        ("POST", ["playlists"]) => Route::PlaylistCreate,
        ("PATCH", ["playlists", id]) => Route::PlaylistRename(id.to_string()),
        ("DELETE", ["playlists", id]) => Route::PlaylistDelete(id.to_string()),
        ("POST", ["playlists", id, "tracks"]) => Route::PlaylistTracksAdd(id.to_string()),
        ("DELETE", ["playlists", id, "tracks"]) => Route::PlaylistTracksRemove(id.to_string()),
        ("PUT", ["playlists", id, "tracks"]) => Route::PlaylistTracksOrder(id.to_string()),

        ("GET", ["settings"]) => Route::Settings,
        ("PATCH", ["settings"]) => Route::SettingsPatch,
        ("GET", ["state"]) => Route::State,

        ("GET", ["tools"]) => Route::Tools,
        ("GET", ["analytics", "stats"]) => Route::AnalyticsStats,
        ("GET", ["analytics", "export"]) => Route::AnalyticsExport,
        ("POST", ["analytics", "merge"]) => Route::AnalyticsMerge,
        ("GET", ["analytics", "history"]) => Route::AnalyticsHistory,
        ("GET", ["analytics", "top-songs"]) => Route::AnalyticsTopSongs,
        ("GET", ["analytics", "swell"]) => Route::AnalyticsSwell,
        ("GET", ["analytics", "seeds"]) => Route::AnalyticsSeeds,
        ("DELETE", ["analytics"]) => Route::AnalyticsClear,

        _ => return None,
    })
}

/// Percent-decodes one part of a URL. A `+` is a space in a query string and a
/// plus sign in a path, which is what a browser reads them as.
fn decode(text: &str, form: bool) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();

    while let Some((&byte, tail)) = rest.split_first() {
        rest = tail;
        match byte {
            b'%' if rest.len() >= 2 => match std::str::from_utf8(&rest[..2])
                .ok()
                .and_then(|hex| u8::from_str_radix(hex, 16).ok())
            {
                Some(value) => {
                    bytes.push(value);
                    rest = &rest[2..];
                }
                None => bytes.push(byte),
            },
            b'+' if form => bytes.push(b' '),
            _ => bytes.push(byte),
        }
    }

    String::from_utf8_lossy(&bytes).into_owned()
}

/// The `?a=b&c=d` part of a URL, read once when the request arrives.
#[derive(Debug, Default)]
pub struct Params(Vec<(String, String)>);

impl Params {
    pub fn parse(query: &str) -> Self {
        let mut pairs = Vec::new();

        for pair in query.trim_start_matches('?').split('&') {
            if pair.is_empty() {
                continue;
            }
            let (name, value) = match pair.split_once('=') {
                Some((name, value)) => (name, value),
                None => (pair, ""),
            };
            pairs.push((decode(name, true), decode(value, true)));
        }

        Self(pairs)
    }

    /// A value, or nothing when the query did not name it. A name given twice
    /// is the last one, which is what a form does.
    pub fn get(&self, name: &str) -> Option<&str> {
        self.0
            .iter()
            .rev()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }

    /// A number the query asked for, refused rather than guessed at.
    pub fn number(&self, name: &str) -> Result<Option<f64>, Failure> {
        let Some(value) = self.get(name) else {
            return Ok(None);
        };
        value
            .trim()
            .parse::<f64>()
            .map(Some)
            .map_err(|_| Failure::bad(format!("{name} wants a number, not {value}")))
    }

    /// A whole number the query asked for, such as a limit or an offset.
    pub fn count(&self, name: &str) -> Result<Option<usize>, Failure> {
        let Some(value) = self.get(name) else {
            return Ok(None);
        };
        value
            .trim()
            .parse::<usize>()
            .map(Some)
            .map_err(|_| Failure::bad(format!("{name} wants a whole number, not {value}")))
    }
}

/// A request body, parsed once when the request arrives.
#[derive(Debug, Default)]
pub struct Body(Option<Value>);

impl Body {
    /// Reads a body. An empty body is nothing at all, which is what a command
    /// with no fields relies on; a body that is not JSON is refused here rather
    /// than by every handler that reads a field.
    pub fn parse(raw: &str) -> Result<Self, Failure> {
        let raw = raw.trim();
        if raw.is_empty() {
            return Ok(Self(None));
        }

        serde_json::from_str(raw)
            .map(|value| Self(Some(value)))
            .map_err(|error| Failure::bad(format!("the body is not JSON: {error}")))
    }

    pub fn json<T: serde::de::DeserializeOwned>(&self) -> Result<T, Failure> {
        let value = self.0.as_ref().ok_or_else(|| Failure::bad("a JSON body is needed"))?;
        T::deserialize(value)
            .map_err(|error| Failure::bad(format!("the JSON body is invalid: {error}")))
    }

    /// A field, or nothing when the request did not carry it.
    fn field(&self, name: &str) -> Result<Option<&Value>, Failure> {
        match &self.0 {
            None => Ok(None),
            Some(Value::Object(fields)) => Ok(fields.get(name)),
            Some(_) => Err(Failure::bad("the body has to be a JSON object")),
        }
    }

    /// The body as an object to merge onto something, empty when the request
    /// carried no body at all. Only a body of another shape is refused.
    pub fn patch(&self) -> Result<Map<String, Value>, Failure> {
        match &self.0 {
            None => Ok(Map::new()),
            Some(Value::Object(fields)) => Ok(fields.clone()),
            Some(_) => Err(Failure::bad("the body has to be a JSON object")),
        }
    }

    pub fn string(&self, name: &str) -> Result<Option<String>, Failure> {
        match self.field(name)? {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            Some(_) => Err(Failure::bad(format!("{name} has to be a string"))),
        }
    }

    /// A string that has to be there.
    pub fn required(&self, name: &str) -> Result<String, Failure> {
        self.string(name)?
            .ok_or_else(|| Failure::bad(format!("{name} is needed")))
    }

    /// A list of song ids. A single id is not a list, so it is refused rather
    /// than guessed at; an empty list is a list, and means what it says.
    pub fn required_strings(&self, name: &str) -> Result<Vec<String>, Failure> {
        match self.field(name)? {
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| match item {
                    Value::String(text) => Ok(text.clone()),
                    _ => Err(Failure::bad(format!("{name} has to be a list of song ids"))),
                })
                .collect(),
            Some(_) | None => Err(Failure::bad(format!("{name} has to be a list of song ids"))),
        }
    }

    pub fn number(&self, name: &str) -> Result<Option<f64>, Failure> {
        match self.field(name)? {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Number(number)) => Ok(number.as_f64()),
            Some(_) => Err(Failure::bad(format!("{name} has to be a number"))),
        }
    }

    pub fn flag(&self, name: &str) -> Result<Option<bool>, Failure> {
        match self.field(name)? {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Bool(flag)) => Ok(Some(*flag)),
            Some(_) => Err(Failure::bad(format!("{name} has to be true or false"))),
        }
    }

    /// A switch that has to be there.
    pub fn required_flag(&self, name: &str) -> Result<bool, Failure> {
        self.flag(name)?
            .ok_or_else(|| Failure::bad(format!("{name} is needed")))
    }
}

/// One request, with what the server knows about itself, so a handler is handed
/// one thing rather than five.
pub struct Call<'a> {
    pub app: &'a AppHandle,
    pub port: u16,
    pub started_at: Instant,
    pub query: Params,
    pub body: Body,
}

/// What a handler answers with: a value to serialise, or why it could not.
pub type Outcome = Result<Value, Failure>;

/// Why a request could not be answered. The status is what the caller sees and
/// the message is the `error` in the reply.
#[derive(Debug)]
pub struct Failure {
    pub status: u16,
    pub message: String,
}

impl Failure {
    pub fn bad(message: impl Into<String>) -> Self {
        Self::new(400, message)
    }

    pub fn missing(message: impl Into<String>) -> Self {
        Self::new(404, message)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(409, message)
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(500, message)
    }

    /// The window did not answer in time, so the command was not applied.
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(503, message)
    }

    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

/// Anything the library, the catalog, the store or the listening record reports
/// is a failure of the request as a whole rather than of what it carried.
impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::failed(message)
    }
}

impl From<serde_json::Error> for Failure {
    fn from(error: serde_json::Error) -> Self {
        Self::failed(format!("the reply could not be written: {error}"))
    }
}

/// A reply that carries JSON.
fn json_reply(status: u16, body: &impl Serialize) -> Reply {
    let text = serde_json::to_string(body)
        .unwrap_or_else(|_| "{\"error\":\"the reply could not be written\"}".to_string());
    reply(status, "application/json", text)
}

/// A failure as the API says it: `{"error": "..."}` and a status.
fn error_reply(status: u16, message: impl Into<String>) -> Reply {
    json_reply(status, &json!({ "error": message.into() }))
}

fn refused(failure: Failure) -> Reply {
    error_reply(failure.status, failure.message)
}

/// No CORS headers are added, here or anywhere else, so a browser cannot read a
/// reply even if it managed to ask for one.
fn reply(status: u16, content_type: &str, text: String) -> Reply {
    let content_type =
        Header::from_bytes("Content-Type", content_type).expect("a fixed header is always valid");

    Response::from_string(text)
        .with_status_code(StatusCode(status))
        .with_header(content_type)
        .boxed()
}

/// True when the request named a loopback host.
///
/// This is the one guard against a page reaching the port: a browser sends the
/// name it was given, so a name that resolves here is still turned away, which
/// is exactly what DNS rebinding needs to have happened.
fn loopback(request: &Request) -> bool {
    header(request, "Host").is_some_and(loopback_host)
}

/// True when a `Host` value names the loopback interface. The port, when there
/// is one, is not part of the name.
fn loopback_host(host: &str) -> bool {
    let host = host.trim().to_ascii_lowercase();
    let name = host.rsplit_once(':').map(|(name, _)| name).unwrap_or(&host);
    name == "127.0.0.1" || name == "localhost"
}

/// One request header, matched without regard to case.
fn header<'r>(request: &'r Request, name: &'static str) -> Option<&'r str> {
    request
        .headers()
        .iter()
        .find(|header| header.field.equiv(name))
        .map(|header| header.value.as_str())
}

fn merge_request_allowed(origin: Option<&str>, content_type: Option<&str>) -> Result<(), Failure> {
    if origin.is_some() {
        return Err(Failure::new(403, "cross-origin analytics merges are not allowed"));
    }
    if !content_type
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(Failure::bad("analytics merge needs Content-Type: application/json"));
    }
    Ok(())
}

/// The port to publish on, from `WAVE_API_PORT`. Anything that is not a port
/// number, and `0` with it, leaves the default in place.
fn port_of(value: Option<&str>) -> u16 {
    value
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port != 0)
        .unwrap_or(DEFAULT_PORT)
}

fn listen_port(configured: u16, shared: bool) -> u16 {
    if shared { 0 } else { configured }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_port_is_read_out_of_the_config() {
        assert_eq!(port_of(None), DEFAULT_PORT);
        assert_eq!(port_of(Some("45680")), 45680);
        assert_eq!(port_of(Some(" 45680 ")), 45680);
        assert_eq!(port_of(Some("")), DEFAULT_PORT);
        assert_eq!(port_of(Some("http")), DEFAULT_PORT);
        assert_eq!(port_of(Some("0")), DEFAULT_PORT);
        assert_eq!(port_of(Some("70000")), DEFAULT_PORT);
    }

    #[test]
    fn shared_development_uses_an_available_port() {
        assert_eq!(listen_port(45679, false), 45679);
        assert_eq!(listen_port(45679, true), 0);
        let server = server::bind(&format!("127.0.0.1:{}", listen_port(45679, true))).unwrap();
        assert_ne!(server.server_addr().to_ip().unwrap().port(), 0);
    }

    #[test]
    fn the_paths_with_a_parameter_are_told_apart_from_the_fixed_ones() {
        assert_eq!(route("GET", "/api/tracks"), Some(Route::Tracks));
        assert_eq!(
            route("GET", "/api/tracks/abc"),
            Some(Route::Track("abc".to_string()))
        );
        for (path, kind) in [
            ("audio", stream::Media::Audio),
            ("cover", stream::Media::Cover),
            ("lyrics", stream::Media::Lyrics),
        ] {
            for method in ["GET", "HEAD"] {
                assert_eq!(
                    route(method, &format!("/api/tracks/abc/{path}")),
                    Some(Route::TrackMedia("abc".to_string(), kind))
                );
            }
            assert_eq!(route("POST", &format!("/api/tracks/abc/{path}")), None);
        }
        assert_eq!(route("DELETE", "/api/tracks"), Some(Route::TracksDelete));
        assert_eq!(
            route("GET", "/api/playlists/abc"),
            Some(Route::Playlist("abc".to_string()))
        );
        assert_eq!(
            route("PATCH", "/api/playlists/abc"),
            Some(Route::PlaylistRename("abc".to_string()))
        );
        assert_eq!(
            route("DELETE", "/api/playlists/abc"),
            Some(Route::PlaylistDelete("abc".to_string()))
        );
        assert_eq!(
            route("DELETE", "/api/playlists/abc/tracks"),
            Some(Route::PlaylistTracksRemove("abc".to_string()))
        );
        assert_eq!(
            route("PUT", "/api/playlists/abc/tracks"),
            Some(Route::PlaylistTracksOrder("abc".to_string()))
        );

        assert_eq!(
            route("POST", "/api/player/queue/next"),
            Some(Route::PlayerQueueNext)
        );
        assert_eq!(
            route("DELETE", "/api/player/queue/xyz"),
            Some(Route::PlayerQueueRemove("xyz".to_string()))
        );
        assert_eq!(
            route(
                "POST",
                "/api/player/collections/artist%3Athe%20beatles/play"
            ),
            Some(Route::PlayerCollectionPlay(
                "artist:the beatles".to_string()
            ))
        );

        // A query string is not part of the path, and a trailing slash is not
        // part of it either.
        assert_eq!(
            route("GET", "/api/tracks?q=duality&limit=5"),
            Some(Route::Tracks)
        );
        assert_eq!(route("GET", "/api/playlists/"), Some(Route::Playlists));

        // A method an endpoint does not take is not that endpoint, and a path
        // that is not there is nothing at all.
        assert_eq!(route("POST", "/api/tracks"), None);
        assert_eq!(route("GET", "/api/tracks/abc/extra"), None);
        assert_eq!(route("GET", "/api/nothing"), None);
        assert_eq!(route("GET", "/elsewhere"), None);
        assert_eq!(route("GET", "/"), None);
    }

    #[test]
    fn every_endpoint_in_the_index_routes() {
        for endpoint in ENDPOINTS {
            let path = endpoint
                .path
                .replace("{id}", "a-song")
                .replace("{trackId}", "a-song");

            assert!(
                route(endpoint.method, &path).is_some(),
                "{} {} has no route",
                endpoint.method,
                endpoint.path
            );
        }
    }

    #[test]
    fn the_index_lists_every_endpoint_once() {
        for (index, endpoint) in ENDPOINTS.iter().enumerate() {
            for other in &ENDPOINTS[index + 1..] {
                assert!(
                    endpoint.method != other.method || endpoint.path != other.path,
                    "{} {} is listed twice",
                    endpoint.method,
                    endpoint.path
                );
            }
        }
    }

    #[test]
    fn a_query_string_is_read_into_pairs() {
        let params = Params::parse("?q=hey%20jude&limit=5&flag&bucket=month&bucket=year");
        assert_eq!(params.get("q"), Some("hey jude"));
        assert_eq!(params.count("limit").unwrap(), Some(5));
        assert_eq!(params.number("limit").unwrap(), Some(5.0));
        assert_eq!(params.get("flag"), Some(""));
        assert_eq!(params.get("nothing"), None);
        // A name given twice is the last one, which is what a form does.
        assert_eq!(params.get("bucket"), Some("year"));

        // A `+` is a space in a query and a plus sign in a path.
        assert_eq!(Params::parse("q=hey+jude").get("q"), Some("hey jude"));
        assert_eq!(decode("a+b", false), "a+b");
        assert_eq!(
            decode("artist%3Athe%20beatles", false),
            "artist:the beatles"
        );
        assert_eq!(decode("caf%C3%A9", false), "café");

        // A number that is not one is refused rather than read as nothing.
        assert_eq!(
            Params::parse("limit=lots")
                .count("limit")
                .unwrap_err()
                .status,
            400
        );
        assert_eq!(
            Params::parse("from=soon")
                .number("from")
                .unwrap_err()
                .status,
            400
        );
    }

    #[test]
    fn a_body_is_read_as_json_or_refused() {
        let body = Body::parse(r#"{ "trackIds": ["a", "b"], "liked": true, "volume": 70 }"#)
            .expect("valid JSON");
        assert_eq!(body.required_strings("trackIds").unwrap(), vec!["a", "b"]);
        assert!(body.required_flag("liked").unwrap());
        assert_eq!(body.number("volume").unwrap(), Some(70.0));
        assert_eq!(body.string("volume").unwrap_err().status, 400);
        assert_eq!(body.required("name").unwrap_err().status, 400);
        assert_eq!(body.required_flag("shuffle").unwrap_err().status, 400);

        // An empty body is nothing at all, which is what a command with no
        // fields needs.
        let empty = Body::parse("   ").unwrap();
        assert_eq!(empty.number("volume").unwrap(), None);
        assert!(empty.patch().unwrap().is_empty());

        // A body that is not JSON, and one of the wrong shape, are refused
        // where they arrive rather than by a handler.
        let error = Body::parse("{ not json").unwrap_err();
        assert_eq!(error.status, 400);
        assert!(error.message.contains("not JSON"), "{}", error.message);

        let wrong = Body::parse("[1, 2]").unwrap();
        assert_eq!(wrong.number("volume").unwrap_err().status, 400);
        assert_eq!(wrong.patch().unwrap_err().status, 400);
    }

    #[test]
    fn analytics_merge_rejects_browser_origins_and_non_json_requests() {
        assert!(merge_request_allowed(None, Some("application/json; charset=utf-8")).is_ok());
        assert_eq!(
            merge_request_allowed(Some("https://example.com"), Some("application/json"))
                .unwrap_err().status,
            403
        );
        assert_eq!(merge_request_allowed(None, Some("text/plain")).unwrap_err().status, 400);
        assert_eq!(merge_request_allowed(None, None).unwrap_err().status, 400);
        assert_eq!(route("POST", "/api/analytics/merge"), Some(Route::AnalyticsMerge));
    }

    #[test]
    fn only_the_loopback_names_are_answered() {
        for host in [
            "127.0.0.1",
            "127.0.0.1:45679",
            "localhost",
            "localhost:45679",
            "LOCALHOST:45679",
        ] {
            assert!(loopback_host(host), "{host} was refused");
        }

        // The name is what a rebinding page controls, so anything else goes.
        for host in [
            "",
            "evil.com",
            "evil.com:45679",
            "127.0.0.1.evil.com",
            "localhost.evil.com",
            "127.0.0.2",
            "192.168.1.5:45679",
            "[::1]:45679",
        ] {
            assert!(!loopback_host(host), "{host} was answered");
        }
    }
}
