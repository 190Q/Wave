# Wave

Wave is a local-first music and audiobook player for Windows, Linux and
Android. Import your audio, organise your music into playlists, listen to
audiobooks with chapters and bookmarks, and keep separate libraries with
profiles.

[Download Wave](https://github.com/190Q/Wave/releases/latest) ·
[Getting started](#getting-started) ·
[Plugins](#plugins) ·
[User guides](docs/guides.md) ·
[Development](#development)

## Features

- **Local library:** Import music and audiobooks from files or folders and
  listen offline.
- **Library profiles:** Switch between named libraries with separate music,
  audiobooks, playlists, likes, bookmarks, settings, listening history and
  playback positions.
- **Audiobooks:** Browse recognised audiobooks in their own collections,
  resume each book and navigate embedded chapters. Configure identification
  by file extension, genre or length.
- **Audiobook playback:** Save named bookmarks, seek in 10-second steps and
  optionally rewind when pausing.
- **Music library and playlists:** Search your music, browse by artist,
  album and genre, create and reorder playlists, and save likes.
- **Shuffle modes:** Choose from several modes, including true random,
  spreading songs by the same artist apart, or shuffling albums while keeping
  their tracks in order.
- **Generated playlists:** Make a mix based on an artist, a genre or your
  listening history, using Deezer's catalogue. Taste-based mixes need enough
  listening history; new suggestions can be checked against YouTube before
  they are added, and matched videos are saved for later downloads.
- **Playlist and collection sharing:** Share a song list as text or an
  importable Wave playlist on Android and desktop. Wave playlists include song
  details, available lyrics and audio edited in Wave.
- **Playback:** Use the queue, shuffle and repeat, and resume where you left
  off. Use system media controls and media keys, including notification and
  lock-screen controls on Android.
- **Android widgets:** Add a circular, wide or compact artwork-backed player
  to your home screen to see the current song and control playback.
- **Lyrics and artwork:** View synced lyrics and look up missing lyrics, cover
  art and genres. Edit song details and replace covers when needed.
- **Audio and lyrics editor:** Edit lyrics and their timing, cut audio, or
  import replacements. Cuts preserve the original; replacements keep a backup
  in the library.
- **Sound:** Adjust the equaliser, save or import AutoEq and Equalizer APO
  profiles, and automatically apply presets for an artist, album, playlist
  or genre. Volume normalisation makes tracks more consistent.
- **Link imports:** Download YouTube videos, playlists and mixes directly,
  import Spotify links using matching YouTube audio, or import Tidal links
  using Tidal subscriber audio. Desktop also supports Deezer links. Spotify
  and Tidal account imports can include private playlists.
- **Wave Swell:** See listening time and top songs, artists, albums and genres.
  Listening time can be broken down by media type. History is stored locally
  and can be disabled or cleared.
- **Appearance:** Choose an accent colour or follow the current artwork,
  choose an interface font, adjust motion effects and use the desktop mini player.
- **Plugins:** Add features with plugins, manage their settings and updates,
  or import a `.waveplugin` package.

Wave imports MP3, FLAC, M4A, M4B, AAC, OGG, Opus, WAV, AIFF and WMA files.
Playback support depends on the codecs available on your device.

## Install

Download the latest release from the [releases page](https://github.com/190Q/Wave/releases/latest):

- **Windows 10/11:** Download and run the `-setup.exe` installer. An MSI is
  also available.
- **Linux:** Choose a `.deb`, `.rpm` or `.AppImage` for x86_64 or aarch64.
  RPM packages require RPM 4.14 or newer with zstd support.
- **Android:** Download and install `Wave_x.y.z_arm64.apk` on an arm64 device.

macOS is not supported. Normal desktop builds include yt-dlp, FFmpeg and Deno
for YouTube downloads. The smaller `-slim` builds omit them; install the tools
separately and make them available on `PATH` if you need YouTube downloads.

Alternatively, use the desktop installer scripts:

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/190Q/Wave/main/install.ps1 | iex
```

**Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/190Q/Wave/main/install.sh | sh
```

### Linux phones

The releases page also offers an aarch64 phone Flatpak and an aarch64 musl
tarball for Alpine and postmarketOS. See the [Linux phone guide](docs/linux-phones.md)
for installation, updates and dependencies.

The Flatpak can run host commands to update itself, which effectively removes
the Flatpak sandbox's security boundary.

## Getting started

1. Open Wave and select **Import**.
2. Choose **Import files** or **Import folder** and select your music and
   audiobooks. On Android, you can also choose **Scan my phone's music**.
3. Open **Library**. Browse **All songs**, an artist, album or genre for
   music, or open an identified audiobook to browse its chapters. Select a
   song, then select it again to play it. Use the heart to add it to
   **Liked Songs**.
4. Choose **New playlist** for your music, or select **Play** on an audiobook
   to start or resume it. Open **Profiles** to set up a separate library.

Wave links local imports to the original audio without copying it. Keep the
original files in place and accessible, or the audio will become unavailable.
Artwork and lyrics are stored in Wave's library; duplicate audio is skipped.
Tag edits and some explicit lookups can change linked originals. On Android,
grant write access when prompted; some document providers are read-only. Wave
keeps a backup of Android linked audio before changing its tags. Find these
under **Wave audio backups** in the Android file picker. Downloaded songs are
stored in the library. Open it from **Settings → Library**.

To hide automatically grouped artist, album and genre collections, switch off
**Automatic collections** in **Settings → Library**. Playlists stay visible.

Local playback works offline. Link imports, missing metadata lookups, generated
playlists and update checks need a connection.

### Audiobooks

Wave identifies M4B files as audiobooks by default. Each recognised file has
its own collection in **Library**, separate from **All songs**, unless
audiobook collections are switched off. Select **Play** on the book to start
or resume it, or choose an embedded chapter to play from there. Wave reads
embedded chapters from M4B, M4A and MP3 files when available; M4A and MP3
files must first match your audiobook identification settings.

While listening, select the bookmark button to save a named position. Find and
manage saved positions under **Settings → Audiobooks → Audiobook bookmarks**.
By default, the player offers 10-second seek controls instead of shuffle and
repeat for audiobooks.

Open **Settings → Audiobooks** to adjust identification rules for other file
extensions, audiobook genre tags or minimum length. The match mode determines
whether all, any or exactly one of the enabled rules must match. You can also
configure chapter browsing, media-button seeking, percentage progress,
optional pause rewind and whether audiobooks bypass the equaliser or volume
normalisation. **Settings → Library** lets you include recognised audiobooks
in automatic artist, album and genre collections.

### Library profiles

Open **Profiles** to create, rename or switch between named libraries. Each
profile has its own music, audiobooks, playlists, likes, bookmarks, settings
and listening history. Wave also remembers the queue, current audio and
position for each profile. Playback is paused when you switch. Profiles are
local to the device and can have their own pictures.

Your existing library becomes the default profile. New profiles start empty;
import music and audiobooks into each one separately. Local imports remain
linked to their original files.

### Plugins

Open **Settings → Plugins** to browse available plugins or import a
`.waveplugin` file:

1. Select an available plugin, or choose **Import plugin** and select a file.
2. Review its details and choose **Install disabled**.
3. Turn on the plugin's switch and confirm the prompt.

Use **Check for updates** to refresh the catalogue and review available
updates. Select an installed plugin to change its settings, disable it or
remove it. Plugin settings and enablement are separate for each profile.

If the catalogue is unavailable or empty, you can still import plugin
packages manually. Plugins run as trusted code and can access or change
Wave's data. A verified signature confirms where a plugin came from, not that
it is safe; only install and enable plugins you trust.

To make your own plugin, see the [plugin development guide](docs/plugin-development.md)
and the [Wave-Plugins repository](https://github.com/190Q/Wave-Plugins).

### Generated playlists

In **Library**, choose **New playlist**, then **Generate by artist**,
**Generate by genre** or **Generate from my taste**. Enter an artist name to
generate a playlist of their top songs; Wave suggests artists already in your
library, but you can enter another name. Artist mixes use your listening
history when available and suggest songs not already in your library. Genre
mixes use genres in your library; taste-based mixes need enough listening
history. Wave uses Deezer to find suggestions, and genre and taste mixes can
reuse songs already in your library. Missing songs can be downloaded from the
generated playlist by searching YouTube.

Set the target length under **Settings → Library → Generated playlist length**.
The default is 50 songs; a mix can be shorter if not enough songs match.
By default, Wave also checks new suggestions against YouTube, leaves unmatched
songs out and saves matched videos for later downloads. Switch off **Require a
YouTube match** in **Settings → Library** to skip this check. Songs already in
your library are kept.

### Importing from a link

Open **Import** and paste a link. YouTube videos, playlists and mixes, Spotify
and Tidal links are supported on desktop and Android; Deezer links are supported
on desktop. YouTube mixes import up to 50 videos and may differ from personalised
mixes on YouTube.

Spotify and Deezer provide track information; Wave searches YouTube for
matching audio, which may differ from the originals. YouTube links download
the specified videos directly. Tidal links use Tidal subscriber audio, and
retries from those imports use Tidal too. Lossless availability depends on
subscriber access, and reused library songs can remain lossy. Wave playlists
also use Tidal for missing songs recorded as Tidal downloads. When importing a
Tidal link, choose a maximum audio quality; the choice also applies to retries
and missing Tidal songs in Wave playlists.

Sign in through **Import → Spotify account** to import your liked songs or
saved playlists, including private playlists. Liked songs are imported as a
regular Wave playlist rather than added to Wave's likes.

Sign in through **Import → Tidal account**, then copy the final browser
redirect URL back into Wave. From that section you can import your own and
saved Tidal playlists, including private playlists, without developer
credentials. Pasted Tidal links still need developer credentials for metadata;
see [Tidal setup](docs/guides.md#tidal-setup). Deezer and pasted Tidal playlists
must be public. Non-track playlist items are not imported.

### Playlists and listening history

To move a playlist, export it on desktop from **Settings → Library → Export
playlist**, then use **Import → Import Wave playlist** on the destination. A
`.wavelist` includes song details, timed lyrics and audio edited in Wave,
including the original audio and saved cuts for cut songs, but not other audio.
Import your music first to preserve the original recordings. For missing songs,
Wave uses Tidal for recorded Tidal downloads and YouTube for the rest. Tidal
downloads require a subscriber sign-in on the destination.

Listening history can be exported and imported separately through **Settings →
Wave Swell**. Importing it replaces the destination's listening record.
See the [transfer guide](docs/guides.md#moving-playlists-and-music), including
[migration to Android](docs/guides.md#migrating-to-android).

### Editing audio and lyrics

Right-click a song, or open its menu on a phone, and choose **Edit audio & lyrics**.
You can edit lyric lines and timings, cut audio or import replacement audio and lyrics.
Cuts are saved separately from the original audio and can be restored
individually after reopening Wave. Other applications still see the uncut
file. Cuts saved by older versions cannot be restored individually because
their ranges were not recorded. When replacing audio, Wave keeps a backup in
`config/audio-backups` inside the library. Desktop and Linux phone waveforms
require FFmpeg, included in normal desktop builds. On Android, waveforms and
cut previews use the device's audio decoder and can use substantial memory for
long files. Songs with cuts play only while Wave is visible; notification and
lock-screen controls cannot control these songs.

### Sound, appearance and shortcuts

Open **Settings → Playback** for volume normalisation and the equaliser. You
can import a headphone profile using the [AutoEq guide](docs/guides.md#headphone-eq-with-autoeq).
On Android, the equaliser shows presets and rules rather than the band editor;
equaliser and output selection support depends on the device's webview.

In **Settings → Appearance**, choose a bundled font or import one TTF, OTF,
WOFF or WOFF2 font. ZIP archives can also be used; choose one font from the
archive. Importing another custom font replaces the previous one, which is
stored on this device. The bundled fonts' licences are in `public/licenses`.

On desktop, press `M` for the always-on-top mini player; hold `M` and press
`1`–`4` to place it in a corner. The mini player is unavailable on Hyprland.
Press `Space` to play or pause, `O` to search and `I` to open Import. Shortcuts
are ignored while typing in a text field.

### Updates

Check for updates in **Settings → Updates**. Linux uses the package matching
your installation; system packages require graphical administrator
authorisation. On Android, allow installs from Wave if prompted and confirm
the update in the system installer. The new APK must be signed with the same
key as the installed app.

## Troubleshooting

- **A YouTube download fails on desktop:** Open the download log in the import
  dialog. Check that yt-dlp, FFmpeg and Deno are available, especially with a
  slim build.
- **YouTube blocks a download:** Wave tries without an account first. On
  desktop, optional cookies may help with restricted content; see the
  [cookie guide](docs/guides.md#optional-youtube-cookies-desktop). Android
  does not support authenticated YouTube downloads.
- **A song will not play on Linux:** Install the GStreamer plugins for its
  format. The packaged builds include or depend on the usual plugins.
- **A Linux window is blank or flickers:** Try launching Wave with
  `WEBKIT_DISABLE_DMABUF_RENDERER=1`. This can reduce performance. For the
  phone Flatpak, run `flatpak run --env=WEBKIT_DISABLE_DMABUF_RENDERER=1 com.wave.app`.
- **Spotify or Deezer cannot open a playlist:** Spotify's editorial playlists
  are unavailable through its API; Deezer playlists must be public.
- **Android playback stops with the screen off:** This has been observed on an
  emulator even with the foreground service running. Try playback with the
  screen awake.

## Development

Wave uses TypeScript and the DOM for its interface, with a Rust and Tauri 2
backend. You need Node.js 20.19+ or 22.12+, npm and Rust stable 1.98 or newer.
Windows also needs Microsoft C++ Build Tools and WebView2. Linux needs
WebKitGTK 4.1, GTK 3, OpenSSL and the other [Tauri prerequisites](https://tauri.app/start/prerequisites/).
Android builds also need the Android SDK and NDK.

```sh
git clone https://github.com/190Q/Wave.git
cd Wave
npm install
npm run tauri dev isolated
```

The `isolated` option keeps development data separate from an installed Wave
library. Without it, `npm run tauri dev` uses the installed library, where
edits and deletions affect your actual music. Shared development also uses the
installed profile selection; initialise a new profile in the installed app
before switching to it in shared mode.

Loading previews are off by default. To enable skeleton previews during
development, add `VITE_SKELETON_PREVIEW=true` to the repository-root
`.env.local` and restart the dev app. Remove that line or set it to `false` to
disable the preview.

```sh
npm run build       # Type-check and build the frontend
npm test            # Run the Node.js and Linux playback tests
npm run dev:phone   # Preview the phone interface in a browser
```

`npm test` also checks release scripts and the phone interface. It needs Python
3, PowerShell, a running Docker engine, and either Google Chrome or Playwright
Chromium (install the latter with `npx playwright install chromium`). The
WebKit test uses a temporary Alpine container and needs network access to
install its dependencies. The Linux playback tests use a Docker build image and
cache Rust build files in a Docker volume; the first run needs network access
and can take considerably longer. Run `npm run test:linux-playback` to run
only those tests. On Windows, the shell-script checks also need a working WSL
Linux installation with Python 3.

The desktop app also has a CLI (`wave help`) and an optional local HTTP API.
The API is disabled by default, unavailable on Android and has no
authentication when enabled. See the [development guide](docs/development.md)
for build commands, library modes and testing, and the
[API documentation](docs/api.md) for endpoints.

## Licence

Copyright (c) 2026 190Q

Wave is released under the [GNU General Public License version 3 only](LICENSE) (GPL-3.0-only).