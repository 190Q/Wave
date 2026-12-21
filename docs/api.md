# The local API

Wave can serve a small HTTP API on the loopback interface, so a script, a test harness or a companion tool can drive the copy that is already open. The API is off by default on every platform. Enable **Local API** under **Settings > Developer** to start it; turn it off to stop it. The default address is `127.0.0.1:45679` because Spotify's OAuth callback already owns 45678.

The server binds the loopback address only, and there is no token: it checks the `Host` header against `127.0.0.1` and `localhost`, so a page that resolves a name to 127.0.0.1 (DNS rebinding) cannot reach it, and it sends no CORS headers, so a browser cannot read a reply. It is an API for programs on the same machine, unless access is explicitly forwarded over a secure connection.

On Android, other apps on the device can access the API while Wave's app process is running. Android may suspend or stop that process in the background, and playback commands require the WebView to respond. The API is not accessible from another device unless a connection is explicitly forwarded, for example with `adb forward`.

Everything Rust owns is answered in Rust. Playback is the exception, because the player lives in the window: a playback command is relayed to the window and the reply is what the window reports back. See [Playback commands and the window](#playback-commands-and-the-window).

## Changing the port

The port override lives in the config `.env`, the same file the Spotify credentials and the tool overrides use. Wave writes a commented template there on first run. On desktop, the import dialog's **Spotify** section has an **Open the config folder** button. The file is:

- Windows: `%APPDATA%\com.wave.app\library\config\.env`
- Linux: `~/.local/share/com.wave.app/library/config/.env`
- Android: the `library/config/.env` file in Wave's private app data.

Android's private app data is not normally accessible through a file manager. Debug builds can access it using `adb shell run-as com.wave.app.dev`; release builds require additional device access to change the file. The debug and release apps use the same default port, so only one can listen on it at a time.

A script does not have to hard-code that path. `GET /api/library` returns it as `config`, and so does `GET /api/tools`.

```dotenv
# Moves the API to another port.
WAVE_API_PORT=45700
```

The port is read whenever the API starts. If it is already taken when enabling the API, Wave reports the error and leaves the setting off. If it is taken on launch, Wave reports the error on stderr and keeps the saved preference, but the server cannot run until the port is available. Change `WAVE_API_PORT` and toggle the setting off and on to retry. The old `WAVE_API` config switch is ignored; the saved setting controls whether the server runs.

## Replies and errors

Replies are JSON with `Content-Type: application/json`, except for the track audio, cover and lyrics endpoints, which return the original files. A reply that worked is `200`, or `206` for a partial file response.

A JSON reply that did not work is a single `error` field holding a sentence. A `416` media response instead has an empty body and a `Content-Range` header.

```json
{ "error": "nothing in the library answers to duality" }
```

The codes:

- `400` the request could not be read: a body that is not JSON, a field of the wrong type, or a value out of range.
- `403` the request is not allowed, for example a cross-origin analytics merge.
- `404` there is nothing at that id or path.
- `409` the request cannot be done in the state the app is in, such as a playlist name that is already taken.
- `413` an analytics merge body exceeds 64 MiB.
- `416` a requested byte range cannot be satisfied.
- `500` something failed while doing the work.
- `503` a playback command the window did not acknowledge in time, or an analytics synchronisation request that cannot safely use the listening database. See below.

## Playback commands and the window

Every `POST` and `DELETE` under `/api/player` is applied by the window, not by the server. Rust sends the command over and waits up to 500 ms for the window to report it as applied. The reply is then the player state as it stands after the command, the same object `GET /api/player` returns, so `POST /api/player/play` answers with what is playing rather than "accepted". A window that does not answer within that time is a `503`, and the error says the command was not applied, so a script fails fast instead of waiting forever and never has to guess whether the command landed.

A command that needs the library, such as `{trackId}` on `POST /api/player/play`, is resolved in Rust before it is sent, so a song that is not there is a `404` and never reaches the window.

## Meta

### GET /api

The endpoint index: every path the API serves, each with its method and a description. This is the list the rest of this document walks through.

```sh
curl -s http://127.0.0.1:45679/api
```

```json
[
  { "method": "GET", "path": "/api/health", "description": "What this is, and how long it has been up" },
  { "method": "GET", "path": "/api/player", "description": "What the player is showing and doing" }
]
```

### GET /api/health

What this is, which version of Wave is answering, the API version, the port it is on, and how long the server has been up.

```sh
curl -s http://127.0.0.1:45679/api/health
```

```json
{ "name": "Wave", "version": "0.1.4", "api": 3, "port": 45679, "uptimeMs": 184223 }
```

## Player

Every `POST` and `DELETE` here is applied by the window and answers with the fresh player state; [Playback commands and the window](#playback-commands-and-the-window) says what happens when the window does not answer.

### GET /api/player

What the player is showing and doing, as the window last reported it.

`ready` is `false` until the window has reported at all, which is the case for a moment after launch; nothing else in the object means much until it is `true`. `track` is the current song, in the song shape the Library section gives, or `null` when nothing is loaded. `queue` is the play order as track ids. `repeat` is `off` or `all`. `volume` is `0` to `100`.

```sh
curl -s http://127.0.0.1:45679/api/player
```

```json
{
  "ready": true,
  "track": {
    "id": "6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12",
    "title": "Duality",
    "artist": "Slipknot",
    "album": "Vol. 3: (The Subliminal Verses)",
    "durationMs": 214000
  },
  "sourceId": "liked",
  "sourceName": "Liked Songs",
  "queue": ["6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12", "9c1d5b70-4e18-4a2f-8d63-1b7c9e0f4a58"],
  "positionMs": 41250,
  "durationMs": 214000,
  "playing": true,
  "shuffle": false,
  "repeat": "off",
  "volume": 70,
  "muted": false
}
```

### GET /api/player/queue

The queue in play order, each entry resolved to a song, with the current one marked. An array, in the order the songs play. Answered from the last report Rust holds, so it does not wait on the window.

```sh
curl -s http://127.0.0.1:45679/api/player/queue
```

```json
[
  { "id": "6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12", "current": true, "track": { "id": "6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12", "title": "Duality", "artist": "Slipknot" } },
  { "id": "9c1d5b70-4e18-4a2f-8d63-1b7c9e0f4a58", "current": false, "track": { "id": "9c1d5b70-4e18-4a2f-8d63-1b7c9e0f4a58", "title": "Eyeless", "artist": "Slipknot" } }
]
```

`track` is `null` for an id the library no longer holds, so the queue can be read back even when a song has gone.

### POST /api/player/play

Three ways to start something, and the body says which:

- `{}`, or no body at all: resume the queue where it left off.
- `{ "trackId": "..." }`: play that song in its own context, which is what clicking it in the window does.
- `{ "query": "..." }`: play the song a search finds. The search is the one the whole app agrees on, the same matching `wave search` uses: a track id is itself, and anything else is matched on title, artist and album together, folded so case, accents and stray spacing do not matter. A query that finds nothing is a `404`. A query that finds several plays the first of them, which is the one the search ranks first, so a search for an artist plays a song by that artist rather than refusing.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/play \
  -H "Content-Type: application/json" \
  -d '{"query":"duality"}'
```

Returns the fresh player state.

### POST /api/player/pause

Pauses. Takes no body. Returns the fresh player state.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/pause
```

### POST /api/player/toggle

Pauses if it is playing and plays if it is not. Takes no body. Returns the fresh player state.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/toggle
```

### POST /api/player/next

The next song in the queue. Takes no body. Returns the fresh player state.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/next
```

### POST /api/player/previous

The previous song in the queue. Takes no body. Returns the fresh player state.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/previous
```

### POST /api/player/stop

Stops: the song stays loaded and the position goes back to the start. Takes no body. Returns the fresh player state.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/stop
```

### POST /api/player/seek

Moves the position. Send exactly one of:

- `{ "positionMs": 60000 }` an absolute position in milliseconds.
- `{ "fraction": 0.5 }` a fraction of the song, `0` to `1`.
- `{ "byMs": -10000 }` a step from where it is now, positive or negative.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/seek \
  -H "Content-Type: application/json" \
  -d '{"fraction":0.5}'
```

Returns the fresh player state.

### POST /api/player/volume

Sets the volume. Send exactly one of:

- `{ "volume": 40 }` an absolute level, `0` to `100`.
- `{ "by": -5 }` a step from the level it is at now.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/volume \
  -H "Content-Type: application/json" \
  -d '{"volume":40}'
```

Returns the fresh player state. The level is saved in settings as well, so it is where the user left it next time.

### POST /api/player/mute

Mutes or unmutes, from `{ "muted": true }`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/mute \
  -H "Content-Type: application/json" \
  -d '{"muted":true}'
```

Returns the fresh player state.

### POST /api/player/shuffle

Turns shuffle on or off, from `{ "on": true }`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/shuffle \
  -H "Content-Type: application/json" \
  -d '{"on":true}'
```

Returns the fresh player state.

### POST /api/player/repeat

Sets repeat from `{ "mode": "all" }`. The mode is `off` or `all`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/repeat \
  -H "Content-Type: application/json" \
  -d '{"mode":"all"}'
```

Returns the fresh player state.

### POST /api/player/queue

Replaces the queue from `{ "trackIds": [...], "sourceId": "...", "sourceName": "...", "startTrackId": "..." }`.

`trackIds` is the queue in the order it should play. `sourceId` and `sourceName` name the collection it came from, which is what the window shows as the current source; a queue built by hand can leave both out. `startTrackId` says which song to start on, and defaults to the first.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/queue \
  -H "Content-Type: application/json" \
  -d '{"trackIds":["6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12","9c1d5b70-4e18-4a2f-8d63-1b7c9e0f4a58"],"sourceId":"liked","sourceName":"Liked Songs"}'
```

Returns the fresh player state.

### POST /api/player/queue/append

Puts one song on the end of the queue, from `{ "trackId": "..." }`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/queue/append \
  -H "Content-Type: application/json" \
  -d '{"trackId":"6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"}'
```

Returns the fresh player state.

### POST /api/player/queue/next

Puts one song straight after the current one, from `{ "trackId": "..." }`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/queue/next \
  -H "Content-Type: application/json" \
  -d '{"trackId":"6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"}'
```

Returns the fresh player state.

### DELETE /api/player/queue/{trackId}

Takes one song out of the queue. `{trackId}` is the song's id.

```sh
curl -s -X DELETE http://127.0.0.1:45679/api/player/queue/6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12
```

Returns the fresh player state.

### POST /api/player/collections/{id}/play

Plays a collection: a playlist, an album, an artist, the whole library or Liked Songs. Takes no body.

`{id}` is the collection id the window uses:

- `all` the whole library
- `liked` Liked Songs
- a playlist id
- `album:<name>`, `artist:<name>` or `genre:<name>`, with the name in lower case
- `album:`, `artist:` or `genre:` for songs missing the corresponding tag

A name with a space or a colon in it is percent-encoded in the URL.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/collections/liked/play
curl -s -X POST "http://127.0.0.1:45679/api/player/collections/album:vol.%203%3A%20(the%20subliminal%20verses)/play"
```

Returns the fresh player state. An id the window does not know is a `404`.

### POST /api/player/collections/{id}/open

Loads a collection without starting it: the queue is replaced and the player holds it, paused at the first song. Takes no body, and takes the same ids as `/play`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/player/collections/liked/open
```

Returns the fresh player state.

## Library

Songs use the same metadata as `wave list --json`, with three additional relative URLs for audio, cover and lyrics. Every field is always there; the ones the tags do not carry are `null`.

```json
{
  "id": "6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12",
  "path": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\library\\songs\\6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12\\audio.mp3",
  "relativePath": "songs/6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12/audio.mp3",
  "audioExtension": "mp3",
  "title": "Duality",
  "artist": "Slipknot",
  "album": "Vol. 3: (The Subliminal Verses)",
  "albumArtist": "Slipknot",
  "trackNo": 1,
  "discNo": 1,
  "year": 2004,
  "genre": "Metal",
  "durationMs": 214000,
  "sourceDurationMs": 214000,
  "audioCuts": [],
  "audioCutError": null,
  "codec": "MP3",
  "bitrate": 320,
  "sampleRate": 44100,
  "artworkPath": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\library\\songs\\6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12\\cover.jpg",
  "lyricsPath": null,
  "audioUrl": "/api/tracks/6f0a3c1e%2D2b9d%2D4f7a%2D9c31%2D8d5e0a4b7c12/audio",
  "coverUrl": "/api/tracks/6f0a3c1e%2D2b9d%2D4f7a%2D9c31%2D8d5e0a4b7c12/cover",
  "lyricsUrl": null,
  "hasEmbeddedArt": true,
  "lufs": -8.4,
  "peak": 0.98,
  "addedAt": 1761900000000,
  "youtubeId": null
}
```

`audioExtension` is the audio file's lowercase extension, or `null` when unavailable. For linked files, it comes from the original filename rather than the library's link file. `lufs` and `peak` are the loudness measurement, and are `null` until the song has been measured.

The media URLs are available from API version 3. Resolve them against the API's base address. `coverUrl` and `lyricsUrl` are `null` when the catalogue has no corresponding file. The `path`, `relativePath`, `artworkPath` and `lyricsPath` fields describe the host's filesystem and are not usable on another device. The same metadata and URLs appear in track listings, player and queue reports, and playlist entries.

### GET /api/library

Where the library is and what it holds: the library root, how many songs it has, how many of them are missing, the size of the catalog in bytes, and the paths of the state file, the config and the import log.

```sh
curl -s http://127.0.0.1:45679/api/library
```

```json
{
  "root": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\library",
  "songs": 412,
  "missing": 2,
  "databaseBytes": 1823456,
  "state": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\state.json",
  "config": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\library\\config\\.env",
  "log": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\logs\\import.log"
}
```

### GET /api/tracks

The library in title order, as the count and the songs themselves.

- `q` a search. It is matched exactly as `wave search` matches it, so a track id is itself and anything else is matched on title, artist and album together, folded so case, accents and stray spacing do not matter.
- `limit` the most songs to return.
- `offset` how many songs to skip first, for paging.

All three are optional. Without `limit`, every match is returned. `total` is how many the query matched, before `limit` and `offset` are applied, so it is what a script pages against.

```sh
curl -s "http://127.0.0.1:45679/api/tracks?q=slipknot&limit=10"
```

```json
{
  "total": 2,
  "tracks": [
    { "id": "6f0a3c1e-...", "title": "Duality", "artist": "Slipknot", "durationMs": 214000 },
    { "id": "9c1d5b70-...", "title": "Eyeless", "artist": "Slipknot", "durationMs": 196000 }
  ]
}
```

### GET /api/tracks/{id}

One song, in the shape above. There is no such song is a `404`.

```sh
curl -s http://127.0.0.1:45679/api/tracks/6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12
```

### GET or HEAD /api/tracks/{id}/audio

Streams the song's original audio without loading the whole file into memory. Linked files and supported Android content-provider files are read from their original locations. The response carries the audio content type, `Content-Length`, `Accept-Ranges: bytes`, and `Cache-Control: no-store`. A single `Range` header supports bounded, open-ended and suffix ranges; a valid range returns `206` and `Content-Range`, and an invalid or unsatisfiable range returns `416` with `Content-Range: bytes */size`. `HEAD` returns the same headers without the body. Missing songs or files return `404`.

This is the original audio: non-destructive Wave cuts are not rendered into the stream. Track metadata includes `audioCuts`, `audioCutError`, `durationMs` and `sourceDurationMs` so a compatible client can apply the cuts itself. If `audioCutError` is not `null`, the cut information is unavailable.

```sh
curl -H "Range: bytes=0-1023" http://127.0.0.1:45679/api/tracks/6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12/audio
```

### GET or HEAD /api/tracks/{id}/cover

Returns the song's stored cover with its image content type, including artwork extracted from audio tags during import. Returns `404` when the song or its cover is unavailable.

### GET or HEAD /api/tracks/{id}/lyrics

Returns the song's stored LRC lyrics as UTF-8 text. Timings are preserved as stored; they may correspond to Wave's edited playback rather than the original audio. Returns `404` when the song or its lyrics are unavailable.

### Listening from another device

The API does not open a network listener, and Wave does not yet browse remote libraries in its own interface. A remote playback client can use the API through an authenticated SSH tunnel. Start Wave and enable the local API on the device holding the music, ensure that device runs an SSH server, and connect from the listening device:

```sh
ssh -N -L 127.0.0.1:45680:127.0.0.1:45679 user@music-host
```

Keep the tunnel open. The listening device uses port 45680, leaving its own default Wave API port free. Change the last port in the tunnel command if the music host uses a different API port. On the listening device, query `http://127.0.0.1:45680/api/tracks`, then use a track's `audioUrl` with an HTTP-capable player, for example:

```sh
ffplay http://127.0.0.1:45680/api/tracks/6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12/audio
```

Read `coverUrl` and `lyricsUrl` in the same way. The forwarded port is the complete unauthenticated local API, including deletion and settings endpoints: bind it to loopback, protect the listening device, and grant SSH access only to trusted users. Do not forward it to an untrusted network. For a shared service, use an independently secured HTTPS gateway that authenticates clients and exposes only the required read-only track and media routes; it must forward a loopback `Host` header to Wave.

### POST /api/library/scan

Re-reads the library folder and brings the catalog in line with what is on disk. Takes no body. Returns the summary the window's own scan returns: the songs it found, the root it read, how many files it left alone because they are not music, and anything that went wrong.

The window is told as well, so it applies the result exactly as if it had scanned itself.

```sh
curl -s -X POST http://127.0.0.1:45679/api/library/scan
```

```json
{
  "tracks": [ { "id": "6f0a3c1e-...", "title": "Duality" } ],
  "root": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\library",
  "skipped": 3,
  "errors": []
}
```

### POST /api/likes

Puts songs into Liked Songs or takes them out again, from `{ "trackIds": [...], "liked": true }`. `liked` is `true` to like them and `false` to unlike them.

```sh
curl -s -X POST http://127.0.0.1:45679/api/likes \
  -H "Content-Type: application/json" \
  -d '{"trackIds":["6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"],"liked":true}'
```

Returns the whole persisted state, with the likes as they now are. The window follows the change from the same state.

### DELETE /api/tracks

Deletes songs and their files, from `{ "trackIds": [...] }`. Their entries in playlists and their likes go with them.

```sh
curl -s -X DELETE http://127.0.0.1:45679/api/tracks \
  -H "Content-Type: application/json" \
  -d '{"trackIds":["6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"]}'
```

Returns the whole persisted state. If none of the ids are in the library it is a `404` and nothing is deleted.

### GET /api/logs/import

The path of the download log and the tail of it, so a download that went wrong can be read back. The file holds the last import only.

- `lines` how many of the last lines to return, `200` by default.

```sh
curl -s "http://127.0.0.1:45679/api/logs/import?lines=50"
```

```json
{
  "path": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\logs\\import.log",
  "tail": ["Wave download log", "Started 2026-11-12 20:14:02", "Source: spotify"]
}
```

`tail` is the last `lines` lines, oldest first. A log that is not there yet is an empty array, not an error.

## Playlists

A playlist is returned as:

```json
{
  "id": "3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31",
  "name": "Hindsight",
  "trackIds": ["6f0a3c1e-..."],
  "createdAt": 1762800000000,
  "kind": "custom",
  "entries": ["6f0a3c1e-...", "b41c8e20-..."],
  "pending": []
}
```

`kind` is `custom` for one built by hand and `generated` for one Wave filled. `entries` is the playlist in play order and includes songs that are not downloaded yet; `trackIds` is the ones the library actually holds. `pending` carries the metadata of the entries the library does not hold yet, so they can still be named.

### GET /api/playlists

Every playlist.

```sh
curl -s http://127.0.0.1:45679/api/playlists
```

```json
[
  { "id": "3a7e1c94-...", "name": "Hindsight", "trackIds": ["6f0a3c1e-..."], "createdAt": 1762800000000, "kind": "custom", "entries": ["6f0a3c1e-..."], "pending": [] }
]
```

### GET /api/playlists/{id}

One playlist and its songs in play order, with the entries the library is still waiting on marked. `playlist` is the playlist as the Playlists section above gives it; `entries` is the play order, each entry resolved to its song. There is no such playlist is a `404`.

```sh
curl -s http://127.0.0.1:45679/api/playlists/3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31
```

```json
{
  "playlist": {
    "id": "3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31",
    "name": "Hindsight",
    "kind": "generated",
    "createdAt": 1762800000000,
    "trackIds": ["6f0a3c1e-..."],
    "entries": ["6f0a3c1e-...", "b41c8e20-..."],
    "pending": [ { "id": "b41c8e20-...", "title": "Hindsight", "artists": ["Built to Spill"] } ]
  },
  "entries": [
    { "id": "6f0a3c1e-...", "pending": false, "track": { "id": "6f0a3c1e-...", "title": "Duality", "artist": "Slipknot" } },
    { "id": "b41c8e20-...", "pending": true, "track": null }
  ]
}
```

`pending` is `true` for an entry the playlist is still waiting to download, and `track` is `null` for one, so a waiting entry can still be listed and named from the `pending` metadata on the playlist itself.

### POST /api/playlists

Creates an empty playlist from `{ "name": "..." }`. A name that is already taken is a `409`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/playlists \
  -H "Content-Type: application/json" \
  -d '{"name":"Hindsight"}'
```

Returns the whole persisted state, which is where the new playlist appears.

### PATCH /api/playlists/{id}

Renames a playlist from `{ "name": "..." }`. A name that is already taken is a `409`; there is no such playlist is a `404`.

```sh
curl -s -X PATCH http://127.0.0.1:45679/api/playlists/3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31 \
  -H "Content-Type: application/json" \
  -d '{"name":"Hindsight 2"}'
```

Returns the whole persisted state.

### DELETE /api/playlists/{id}

Deletes a playlist. The songs stay in the library.

```sh
curl -s -X DELETE http://127.0.0.1:45679/api/playlists/3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31
```

Returns the whole persisted state.

### POST /api/playlists/{id}/tracks

Adds songs to a playlist, from `{ "trackIds": [...] }`.

```sh
curl -s -X POST http://127.0.0.1:45679/api/playlists/3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31/tracks \
  -H "Content-Type: application/json" \
  -d '{"trackIds":["6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"]}'
```

Returns the whole persisted state.

### DELETE /api/playlists/{id}/tracks

Takes songs out of a playlist, from `{ "trackIds": [...] }`. The songs stay in the library.

```sh
curl -s -X DELETE http://127.0.0.1:45679/api/playlists/3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31/tracks \
  -H "Content-Type: application/json" \
  -d '{"trackIds":["6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"]}'
```

Returns the whole persisted state.

### PUT /api/playlists/{id}/tracks

Sets the order of a playlist, from `{ "trackIds": [...] }`. The list is the whole playlist in the order wanted, not a move: send every id the playlist should hold, in the sequence it should hold them.

```sh
curl -s -X PUT http://127.0.0.1:45679/api/playlists/3a7e1c94-5b02-4d18-8f6a-2c9b7e0d4f31/tracks \
  -H "Content-Type: application/json" \
  -d '{"trackIds":["9c1d5b70-4e18-4a2f-8d63-1b7c9e0f4a58","6f0a3c1e-2b9d-4f7a-9c31-8d5e0a4b7c12"]}'
```

Returns the whole persisted state.

## Settings and state

### GET /api/settings

The settings, as they are saved.

```sh
curl -s http://127.0.0.1:45679/api/settings
```

```json
{
  "theme": "adaptive",
  "volume": 70,
  "normalizeVolume": true,
  "recentColours": [],
  "resumeOnLaunch": true,
  "resumeCollections": true,
  "reduceMotion": "system",
  "rememberWindow": true,
  "showTitlebar": null,
  "alwaysOnTop": false,
  "miniPlayer": false,
  "miniCorner": 4,
  "searchAlgorithm": "substring",
  "shortcutSlots": [],
  "analyticsEnabled": true,
  "systemMediaControls": true,
  "discordPresence": false,
  "localApiEnabled": true,
  "autoUpdate": true
}
```

`resumeCollections` remembers each collection's queue and position independently of `resumeOnLaunch`. `reduceMotion` is `system`, `on` or `off`. `showTitlebar` is `true` or `false` to override visibility, or `null` to follow the device default. Android always hides the title bar. `searchAlgorithm` names one of the matching algorithms the window offers. `miniCorner` is `1` to `4`. `shortcutSlots` is the nine `Ctrl+Shift+1..9` action slots, empty strings where a slot is unset.

`discordPresence` is available on desktop only and is not present in Android settings.
`localApiEnabled` controls the server; setting it to `false` stops the API after the request is processed.

### PATCH /api/settings

A partial settings object, merged onto the current one, so only the keys that should change need sending. The merge is shallow: a key that is sent replaces what was there, and a key that is not sent is left alone.

```sh
curl -s -X PATCH http://127.0.0.1:45679/api/settings \
  -H "Content-Type: application/json" \
  -d '{"volume":40,"analyticsEnabled":true}'
```

Returns the whole persisted state, with the merged settings in it. The window follows the change from the same state, and `volume` is applied to the player as well, so the level it is playing at follows.

### GET /api/state

The whole persisted state: settings, playlists, likes, artwork colours, the last session, the window's geometry and its saved slots, the last few imports, the Spotify answer and the newer release last found.

```sh
curl -s http://127.0.0.1:45679/api/state
```

```json
{
  "settings": { "theme": "adaptive", "volume": 70 },
  "playlists": [ { "id": "3a7e1c94-...", "name": "Hindsight" } ],
  "likes": ["6f0a3c1e-..."],
  "artworkColours": { "6f0a3c1e-...": "#8e6fd0" },
  "session": {
    "playback": { "sourceId": "liked", "sourceName": "Liked Songs", "sourceOrder": [], "order": [], "cursor": 0, "positionMs": 0, "shuffle": false, "repeat": "off", "muted": false },
    "collectionPlayback": {},
    "recents": [],
    "filter": "all",
    "sort": "name",
    "queueOpen": false
  },
  "window": { "width": 900, "height": 655, "x": 120, "y": 80, "monitor": "\\\\.\\DISPLAY1", "maximized": false },
  "windowSlots": [],
  "recentImports": [],
  "spotify": null,
  "update": null
}
```

## Tools and the listening record

### GET /api/tools

The download tools and the config, the same report `wave tools --json` prints: whether yt-dlp, ffmpeg and Deno were found and where each came from, whether the Spotify credentials are set, the path of the config, and what is missing if anything is.

```sh
curl -s http://127.0.0.1:45679/api/tools
```

```json
{
  "ytDlp": true,
  "ytDlpSource": "yt-dlp (bundled with Wave)",
  "ffmpeg": true,
  "deno": true,
  "denoSource": "bundled with Wave",
  "spotify": true,
  "config": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\library\\config\\.env",
  "problem": null
}
```

### GET /api/analytics/stats

What the listening record holds: where the database is and how big it is, and how many plays, songs, sittings and events it has, with the total time listened and the first and last play.

```sh
curl -s http://127.0.0.1:45679/api/analytics/stats
```

```json
{
  "path": "C:\\Users\\you\\AppData\\Roaming\\com.wave.app\\analytics.db",
  "sizeBytes": 442368,
  "plays": 1820,
  "tracks": 412,
  "sessions": 96,
  "events": 214,
  "msListened": 214800000,
  "firstPlayAt": 1759000000000,
  "lastPlayAt": 1762900000000
}
```

`firstPlayAt` and `lastPlayAt` are Unix times in milliseconds, and are `null` while the record is empty.

### GET /api/analytics/export

A complete, consistent snapshot of the listening record in the same versioned JSON format used by Wave's listening-history export. This endpoint, `/merge` and `/history` are available from local API version 2. It includes track snapshots, sessions, plays and events. This can be large: it is returned as one response, not as pages. If the listening database could not be opened and Wave is using temporary in-memory history, the endpoint returns `503` instead of a snapshot.

```sh
curl -s http://127.0.0.1:45679/api/analytics/export
```

```json
{
  "format": "wave-analytics",
  "version": 1,
  "tracks": [
    { "id": "song-1", "title": "Duality", "artist": "Slipknot", "album": "Vol. 3", "album_artist": "Slipknot", "genre": "Metal", "year": 2004, "duration_ms": 214000, "media_type": "music", "codec": "MP3", "first_seen_at": 1761900000000, "last_seen_at": 1761900000000 }
  ],
  "sessions": [
    { "id": 7, "started_at": 1761900000000, "ended_at": 1761900214000, "plays": 1, "ms_played": 214000 }
  ],
  "plays": [
    { "listen_id": "listen-1", "track_id": "song-1", "started_at": 1761900000000, "ended_at": 1761900214000, "ms_played": 214000, "duration_ms": 214000, "completed": true, "reason": "ended", "source_id": "all", "source_name": "All songs", "source_kind": "all", "shuffle": false, "repeat": "off", "session_id": 7 }
  ],
  "events": [
    { "id": 5, "at": 1761900000000, "kind": "like", "track_id": "song-1", "playlist_id": null, "value": null }
  ]
}
```

Timestamps and durations are milliseconds. `track_id` refers to `tracks[].id`, and `session_id` refers to `sessions[].id`; either track metadata or a session can be missing. Events may refer to a track or playlist. Fields in this export use `snake_case`, matching the existing backup format, rather than the `camelCase` used by most other endpoints.

The snapshot includes track metadata for the library, even for tracks that have not been played, as well as listening sources and events. Review what will be shared before sending it anywhere.

### POST /api/analytics/merge

Add a complete version-1 snapshot, in exactly the format returned by `/api/analytics/export`, to this device's listening record. Existing local listens are not deleted. This is different from importing a listening-history file in Wave, which replaces the record.

```sh
curl -s -X POST http://127.0.0.1:45679/api/analytics/merge \
  -H "Content-Type: application/json" \
  --data-binary @snapshot.json
```

```json
{ "addedTracks": 12, "insertedPlays": 30, "updatedPlays": 1, "ignoredEvents": 4 }
```

The body must be UTF-8 JSON with `Content-Type: application/json`, must not exceed 64 MiB, and must not have an `Origin` header. Browser-origin requests are refused; use a local program instead. The request is atomic: an invalid snapshot or failed write leaves the listening record unchanged. A `400` means the format, JSON or record is invalid, `403` means an Origin was supplied, `409` means an existing listen ID has a different start time, `413` means the body is too large, and `503` means Wave is using temporary in-memory history instead of its database.

Listens retain their `listen_id`, so retrying the same snapshot does not duplicate them. A later checkpoint can increase the duration and finish an open listen; a stale open checkpoint will not reopen a finished listen. A matching ID with a different `started_at` is rejected; IDs with the same start time are treated as the same listen. Newly captured listens use UUIDs where supported, but older exports keep their original IDs.

Track IDs are matched to the receiving library using Wave's existing metadata matching, without guessing if a match is ambiguous. Otherwise the incoming track ID and metadata are retained. If a song is added to the library later, merging its snapshot again can attach its existing listens to that song. Existing track snapshots are not overwritten. Session IDs are local to each snapshot, so Wave creates or reuses local sessions based on matching listens; grouping is best-effort rather than a globally stable identity.

Events are **not** merged because their numeric IDs are local to each database; `ignoredEvents` reports how many were skipped. Likes, playlist edits and other event-derived signals therefore do not synchronise. Merging is additive: deletions and cleared history do not propagate, and another device's old snapshot can bring cleared listens back. To clear shared history, stop synchronisation and clear the retained snapshots and listening records on every participating device before restarting it.

### GET /api/analytics/history

Individual listens with their saved track metadata, in ascending `started_at` and `listen_id` order. This is useful for browsing or querying a time window without downloading the entire record.

- `from` and `to` are optional integer Unix milliseconds. `from` is inclusive and `to` is exclusive; omitted bounds cover the whole record.
- `limit` is between 1 and 500, and defaults to 100.
- `afterStartedAt` and `afterListenId` are optional, but must be supplied together. Copy them from the previous page's `nextCursor` and keep the same time bounds. URL-encode the listen ID.

```sh
curl -s "http://127.0.0.1:45679/api/analytics/history?from=1761900000000&limit=1"
```

```json
{
  "items": [
    {
      "play": { "listen_id": "listen-1", "track_id": "song-1", "started_at": 1761900000000, "ended_at": 1761900214000, "ms_played": 214000, "duration_ms": 214000, "completed": true, "reason": "ended", "source_id": "all", "source_name": "All songs", "source_kind": "all", "shuffle": false, "repeat": "off", "session_id": 7 },
      "track": { "id": "song-1", "title": "Duality", "artist": "Slipknot", "album": "Vol. 3", "album_artist": "Slipknot", "genre": "Metal", "year": 2004, "duration_ms": 214000, "media_type": "music", "codec": "MP3", "first_seen_at": 1761900000000, "last_seen_at": 1761900000000 }
    }
  ],
  "nextCursor": { "startedAt": 1761900000000, "listenId": "listen-1" }
}
```

For this example, the next page is:

```sh
curl -s "http://127.0.0.1:45679/api/analytics/history?from=1761900000000&limit=1&afterStartedAt=1761900000000&afterListenId=listen-1"
```

`nextCursor` is `null` when there are no more results. `track` is `null` if no snapshot was saved for the listen. The `play` and `track` fields use the same `snake_case` format as the export. An unfinished listen has `reason: "open"` and can later be updated under the same `listen_id`.

Pages are separate reads, not one frozen snapshot. The cursor only orders by when a listen started: it is not a change feed and cannot detect updated, deleted, imported or backdated listens. Use the full export to reconcile a private server's copy.

### Building shared analytics on a private server

Wave does not run a shared server or synchronise automatically. With Wave running and **Local API** enabled, a local program can upload this device's export to an independently hosted server, download the other devices' exports, and merge each one back into Wave. Run it on every participating device; repeat it periodically to exchange new listens. On Android, Wave or the local program may be suspended in the background.

The following example uses a server contract that the server owner must implement:

- `PUT {base}/devices/{deviceId}` authenticates the caller, validates the complete Wave snapshot, and atomically replaces that device's previous snapshot.
- `GET {base}/snapshots` authenticates the caller and returns `{"snapshots": [{"deviceId": "...", "snapshot": {...}}]}` for the devices authorised to share with that caller. Each `snapshot` is a complete, unmodified Wave export, including its own sessions and plays. An empty collection is `{"snapshots": []}`.
- Each device has a distinct UUID and credential; the server verifies that the credential may write that device and read only the intended sharing group. Use HTTPS, protect the stored snapshots, and do not replace a snapshot when a request fails or is incomplete.

Set `WAVE_SHARED_URL` to the HTTPS base URL, `WAVE_DEVICE_ID` to a unique UUID for this installation, and `WAVE_SHARED_TOKEN` to its server-issued credential. Change the local address if `WAVE_API_PORT` was changed. This one-shot client uses only Python's standard library:

```python
import json
import os
import uuid
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

base = os.environ["WAVE_SHARED_URL"].rstrip("/")
parts = urlsplit(base)
if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
    raise ValueError("WAVE_SHARED_URL must be an HTTPS base URL without credentials or a query")
device = str(uuid.UUID(os.environ["WAVE_DEVICE_ID"]))
token = os.environ["WAVE_SHARED_TOKEN"]
local = "http://127.0.0.1:45679/api/analytics"

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

opener = build_opener(NoRedirect())
local_opener = build_opener(ProxyHandler({}), NoRedirect())
with local_opener.open(local + "/export", timeout=30) as response:
    snapshot = response.read()

upload = Request(
    f"{base}/devices/{device}",
    data=snapshot,
    method="PUT",
    headers={"Content-Type": "application/json", "Authorization": "Bearer " + token},
)
with opener.open(upload, timeout=30):
    pass

download = Request(base + "/snapshots", headers={"Authorization": "Bearer " + token})
with opener.open(download, timeout=30) as response:
    snapshots = json.load(response)["snapshots"]
if not isinstance(snapshots, list):
    raise ValueError("Invalid snapshots response")
for entry in snapshots:
    if not isinstance(entry, dict) or not isinstance(entry.get("deviceId"), str) or not isinstance(entry.get("snapshot"), dict):
        raise ValueError("Invalid device snapshot")

for entry in snapshots:
    if entry["deviceId"] == device:
        continue
    body = json.dumps(entry["snapshot"], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    merge = Request(local + "/merge", data=body, method="POST", headers={"Content-Type": "application/json"})
    with local_opener.open(merge, timeout=30) as response:
        print(entry["deviceId"], json.load(response))
```

Failed HTTP requests or invalid responses stop the client instead of applying an empty snapshot. A failure after one successful merge does not roll back the other merges; retrying is safe. A device that uploads before another device has uploaded will receive its changes on a later run. Each snapshot sent to `/merge` must be at most 64 MiB.

For a server-side dashboard, deduplicate plays by `listen_id` across the authorised group: an export may already contain listens merged from other devices. Never generate replacement listen IDs. A later copy of a listen can contain a newer checkpoint, so preserve completed and longer listens rather than counting every copy. Reject the same ID with a different start time. Session and event IDs are local, not global; do not concatenate snapshots while retaining their numeric IDs. Track IDs can differ between installations, so match track metadata rather than assuming IDs match. A play is a stream when completed or heard for at least 30,000 milliseconds, matching Wave Swell.

Wave only exports records already written to its database; the active listen and recent changes may not have been flushed yet. If analytics is disabled, no new listening history is captured, although an explicit merge is still possible.

The local API has no authentication and also permits playback, settings changes and deletions. Do not expose or forward the full API to an untrusted network. A local collector making authenticated HTTPS requests to the private server avoids exposing it; the server owner is responsible for access control, consent, retention and deletion of shared data.

### GET /api/analytics/top-songs

The songs listened to most in a window, each with its stream count and how much of it was heard.

- `from` and `to` Unix times in milliseconds. `from` is included and `to` is not. Left out, the whole record is read.
- `limit` how many songs to return, `100` by default.

A play counts as a stream when the song was played to the end, or when at least 30 seconds of it were heard.

```sh
curl -s "http://127.0.0.1:45679/api/analytics/top-songs?from=1761900000000&to=1762900000000&limit=10"
```

```json
[
  { "trackId": "6f0a3c1e-...", "title": "Duality", "artist": "Slipknot", "album": "Vol. 3: (The Subliminal Verses)", "plays": 42, "ms": 8988000 }
]
```

### GET /api/analytics/swell

Everything the Wave Swell pane shows for one window: the minutes listened and the time listened, split by music, audiobooks and podcasts; the stream and listen counts; the unique songs and artists; the first and last play; and the top songs, artists, genres and albums. It also returns listening time and top-artist streams bucket by bucket.

- `from` and `to` Unix times in milliseconds. `from` is included and `to` is not. Left out, the whole record is read.
- `bucket` the size of the artist movement buckets: `day`, `month` or `year`. `month` is the default.
- `timeBucket` the size of the listening-time buckets. It accepts the same values and defaults to `bucket`.
- For example, `bucket=month&timeBucket=year` keeps artist movement monthly while grouping listening time yearly.

```sh
curl -s "http://127.0.0.1:45679/api/analytics/swell?from=1761900000000&to=1762900000000&bucket=day"
```

```json
{
  "from": 1761900000000,
  "to": 1762900000000,
  "minutesListened": 3580.0,
  "msListened": 214800000,
  "plays": 1820,
  "listens": 2104,
  "uniqueTracks": 288,
  "uniqueArtists": 61,
  "firstPlayAt": 1761904212000,
  "lastPlayAt": 1762898711000,
  "byMediaType": [ { "mediaType": "music", "plays": 1801, "ms": 212300000 } ],
  "topSongs": [ { "trackId": "6f0a3c1e-...", "title": "Duality", "artist": "Slipknot", "album": "Vol. 3: (The Subliminal Verses)", "plays": 42, "ms": 8988000 } ],
  "topArtists": [ { "artist": "Slipknot", "plays": 118, "ms": 25208000 } ],
  "listeningTime": [ { "key": "2026-11-12", "ms": 1800000 } ],
  "artistSprint": [ { "artist": "Slipknot", "points": [ { "key": "2026-11-12", "count": 9 } ] } ],
  "topGenres": [ { "genre": "Metal", "plays": 402, "ms": 86028000 } ],
  "genresExplored": 14,
  "topAlbums": [ { "album": "Vol. 3: (The Subliminal Verses)", "albumArtist": "Slipknot", "plays": 42, "ms": 8988000 } ]
}
```

A bucket key is `2026-11-12` for a day, `2026-11` for a month and `2026` for a year.

### GET /api/analytics/seeds

The raw material a recommender would work from: the artists, genres and songs ranked by a recency-weighted score, the pairs of songs heard in the same sitting, the likes, the songs abandoned early, and the recent ones.

- `limit` how many entries each ranking keeps, `50` by default.

```sh
curl -s "http://127.0.0.1:45679/api/analytics/seeds?limit=20"
```

```json
{
  "artists": [ { "name": "Slipknot", "plays": 118, "ms": 25208000, "score": 14.2 } ],
  "genres": [ { "name": "Metal", "plays": 402, "ms": 86028000, "score": 41.7 } ],
  "tracks": [ { "trackId": "6f0a3c1e-...", "title": "Duality", "artist": "Slipknot", "plays": 42, "ms": 8988000, "score": 6.1 } ],
  "coPlayed": [ { "a": "6f0a3c1e-...", "b": "9c1d5b70-...", "count": 7 } ],
  "liked": ["6f0a3c1e-..."],
  "skipped": ["9c1d5b70-..."],
  "recent": ["6f0a3c1e-..."]
}
```

### DELETE /api/analytics

Clears the listening record: every play, sitting, snapshot and event goes, leaving the file and its schema in place. There is no undo. Takes no body.

```sh
curl -s -X DELETE http://127.0.0.1:45679/api/analytics
```

Returns `null`.

## Two notes about the examples

The ids and the paths in the examples are placeholders. Real ids come from `GET /api/tracks` and `GET /api/playlists`; a path is whatever the machine it is running on reports.

The examples use `curl`, which is the command on Linux. On Windows PowerShell `curl` is an alias for `Invoke-WebRequest`, which takes different options; type `curl.exe` instead. The examples work as written with that one change.
