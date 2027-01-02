# Using Wave

[Back to the README](../README.md)

## Library profiles

Open **Profiles** to create a named library, rename a profile or switch to
another one. The existing library becomes the default profile, and new
profiles start empty.

Each profile has its own songs, playlists, likes, settings, listening history,
account sign-ins and custom font. Wave saves the current queue, song and
position before switching, and restores the selected profile paused. The
regular resume-on-launch setting still applies when starting Wave normally.
Finish active imports and other library work before switching. Separately
running Wave instances and CLI jobs are not stopped by a profile switch.
If Android does not reopen Wave automatically after a switch, open it again.

Import local music into each profile that needs it. Local imports link to the
original files, so keep those files available even when switching profiles.

## Editing audio and lyrics

In a collection, right-click a song, or long-press it on a phone, and choose
**Edit audio & lyrics**. The editor previews changes without changing the
song until you save. Choose **Save changes** to keep them, or close the editor
and discard them. **Undo** and **Redo** work while the editor is open.

### Timeline and cuts

Click the waveform or ruler to seek. Drag across the waveform to select a
range, or enter start and end times in **Cut audio**. Use the flag buttons to
set either end at the playhead. On a phone, swipe the timeline to scroll, tap
to seek and switch on **Select range** before dragging a range.

Choose **Audio only** to cut the sound while leaving lyric times unchanged, or
**Audio and lyrics** to remove timed lines inside the range and move later
lines with the audio. Choose **Add cut** to apply the selected mode. The list
of cuts lets you restore them individually, including after saving. Cuts do
not overwrite the original audio. **Import audio** replaces the song's audio;
Wave keeps a backup of the previous file.

### Lyrics and playback

Edit a line's text or time directly, or leave its time blank to make it
untimed. Add a line at the playhead, drag a lyric marker on the timeline to
retime it, or use the line's actions to seek, set its time or remove it.
**Timing** opens a popup for shifting every timed line or the selected line
and those following it. **Sort by time** orders timed lines, and **Import
lyrics** accepts `.lrc` and `.txt` files. The player preview shows timed,
non-empty lines; the moving highlight in the list follows playback.

On phones, use the **Lyrics** and **Cut audio** tabs, or swipe between them.
Open a line's actions with its three-dot button. Tap play to preview the edit.
On a keyboard, tap Space to play or pause; hold Space while playback is
already running to listen at double speed until you release it.

Press ``Shift+` `` in the editor to open or close its shortcut list. The full
keyboard reference is also in **Settings → Shortcuts**. Useful starting points
are the arrow keys or `H` and `L` to seek, `J` and `K` to select lyrics,
`gg` and `Shift+G` to select the first or last lyric, and `T` to stamp a
selected lyric at the playhead. Use `[` and `]` to adjust its time, `I` and
`O` to mark a range, `R` to play that range, `X` to cut audio, and `Shift+X`
to cut audio and lyrics. `Ctrl+S` saves, `U` or `Ctrl+Z` undoes an edit, and
`Ctrl+R` redoes it. Single-letter shortcuts are ignored while typing.

## Moving playlists and music

Open a playlist or collection and select its share button. **Plain text**
shares the collection name and its ordered song list, including songs waiting
to be downloaded. On desktop and Linux phones this copies the text; on Android
it opens the system share sheet. Android 10 and later can copy from the share
sheet; Android 9 and earlier also offer **Copy text** directly. If the text is
too long to share, Wave copies it instead.

Choose **Wave playlist** to share an importable `.wavelist`: Android opens the
system share sheet, while desktop and Linux phones offer a save dialogue. You
can also export from **Settings → Library → Export playlist** on desktop. On
the other device, open **Import → Import Wave playlist** and choose whether
to create a playlist or import only its songs. The apps available for Android
sharing depend on the device. Wave playlists support up to 10,000 songs.

A `.wavelist` contains an ordered song list, metadata, available timed
lyrics and copies of audio edited in Wave. For cut songs it includes the
original audio and the saved cuts, so they remain reversible. Other audio is
not included. Wave reuses included audio and songs already in the destination
library. For missing audio, it uses Tidal for recorded Tidal downloads and
searches YouTube for the rest; downloaded matches may differ from the original
recordings. Tidal downloads require a subscriber sign-in on the destination.
Older entries with both service IDs but no recorded source or Tidal link use
YouTube.
Entries that cannot be downloaded remain in the playlist and can be retried
with **Download**, or their audio can be imported later.

Edited audio can make an export much larger. It is limited to 4 GiB per song
and 64 GiB per export. Existing lyrics and different recordings on the
destination are left untouched. Saved cuts can be applied to an existing
original recording, but importing a different existing cut history reports a
conflict instead of replacing it. Older exports can still be imported, but
cannot restore individual cuts from older Wave versions; older Wave versions
cannot read the newer formats.

### Migrating to Android

For the most reliable transfer, copy the music before importing playlists.
Check that titles and artists are tagged in the audio files: matching uses
metadata, and names derived only from filenames may not survive the copy.

1. On desktop, export each playlist from **Settings → Library → Export
   playlist**. You can also export **Liked Songs**.
2. Transfer the original audio files and `.wavelist` files to accessible phone
   storage, for example over USB. For tracks stored in Wave's library, also
   transfer the `songs` folder from **Open in Explorer**.
3. If linked tracks have artwork or lyrics in Wave's `songs` folder, copy
   those sidecars alongside their corresponding original audio files. Rename
   each sidecar to match its audio's filename, keeping its own extension.
4. On Android, open **Import → Import folder**, select the transferred music
   folder and grant access when prompted. Import the transferred `songs`
   folder separately if it contains library-owned audio.
5. Open **Import → Import Wave playlist**, select each `.wavelist` and choose
   **As a playlist**. Wave restores included edited audio, matches the other
   songs and downloads missing Tidal-sourced songs from Tidal and the rest from
   YouTube. Sign in to Tidal on the phone if needed.
6. If you exported **Liked Songs**, it is imported as a regular playlist, not
   as likes. Open that playlist, long-press a song and choose **Select all**;
   long-press again and choose **Like** if offered.

Wave links to the selected audio rather than copying it, so keep the
transferred files in place and accessible. A linked desktop track's `.wave-link`
file alone does not transfer its audio. Settings are not transferred.
Listening history can be transferred separately as described below.

Songs with cuts play only while Wave is visible and pause when it goes into
the background. Notification and lock-screen controls cannot control them or
skip directly to them.

The Android file browser's menu can switch between internal storage, SD cards
and other available providers. File selection shows all file types, but only
supported audio formats are imported. Android may restrict access to some
folders, especially other apps' private data and certain storage roots.
When editing tags on linked Android songs, grant write access if prompted. For
an older import, the picker may ask you to select the original file again.
Read-only providers cannot be edited. Wave keeps a copy of the original before
writing tags. To retrieve a copy, browse **Wave audio backups** in an Android
file manager and copy it to another folder; the files are grouped by song.

## Android home-screen widgets

Long-press an empty space on the home screen, choose **Widgets**, and select
one of Wave's circle, artwork or compact players. The exact steps depend on
the phone's launcher. The widgets show the current song and its artwork, with
previous, play/pause and next controls. Tap the rest of the widget to open Wave.
The compact player uses a 2×1 space and can be widened if needed.

Widget controls need background playback and system media controls enabled in
Wave. Otherwise they open the app instead. Songs with cuts can only play while
Wave is visible, so their widget controls also open the app.

## Moving listening history

Open **Wave Swell**, select a month, year or **All time**, and choose the share
button next to the period controls. **Plain text** shares a recap with rankings
and percentages; the percentages are the share of all streams in that period.
**Image** copies a portrait image of the recap to the clipboard. Android opens
the system share sheet for text; Android 9 and earlier also offer **Copy text**
directly. Desktop and Linux phones copy the text directly. If the text is too
long to share, Wave copies it instead.

**Analytics database** shares a standalone SQLite `.db` file in the same
format as Wave's analytics database. It contains the selected period's detailed
listening activity, including timestamps and playlist or source names, but no
audio. A listen is counted in the period when it started, even if it finishes
outside that period. Sharing does not replace or remove anything from your
listening record. The Settings importer accepts `.waveanalytics` backups, not
these `.db` files; use the Settings export below for a complete backup.

Import the songs first. Then use **Settings → Wave Swell → Export** on the
source device and **Import** on the destination. Importing a `.waveanalytics`
backup replaces the destination's listening record after confirmation. It
contains listening activity, not audio, playlists, likes or settings. Songs are
matched by ID or unambiguous metadata.

On Android 10 and later, uninstalling Wave through system settings may offer a
checkbox to keep its app data for a later reinstall with the same package and
signing key. The version being uninstalled must already include this option,
so update Wave before uninstalling. This is not a backup: the data stays on
the device and is deleted if the option is not selected.

## Headphone EQ with AutoEq

1. Open the [AutoEq results](https://github.com/jaakkopasanen/AutoEq/tree/master/results)
   and find your exact headphone or headset model, including the matching
   variant such as ANC on or off.
2. Open the model's folder and download the file ending in `ParametricEQ.txt`
   using GitHub's **Download raw file** button.
3. In Wave, open **Settings → Playback → Equaliser**, choose **Open**, then
   select **Import a profile** under **Curves** and pick the downloaded file.
4. Wave saves and enables the profile. Select it under **Curves** to use it
   again later.

Wave imports the filters and calculates its own automatic preamp rather than
using the preamp value in the file. On Android, the equaliser shows presets and
rules rather than the band editor; support depends on the device's webview.

## Spotify setup

Spotify link imports need your own developer app.

1. Create an app in the [Spotify developer dashboard](https://developer.spotify.com/dashboard).
2. Add `http://127.0.0.1:45678` as a redirect URI in the app's settings.
3. In Wave, open **Import → Set up Spotify**, enter the app's Client ID and
   Client Secret and choose **Save and check**. Wave stores them as plain
   text in its local config `.env`. On desktop, you can instead choose **Open
   the config folder** and enter them manually:

   ```dotenv
   SPOTIFY_CLIENT_ID=your_client_id
   SPOTIFY_CLIENT_SECRET=your_client_secret
   ```

4. Import the link and sign in when prompted. On Android, return to Wave after
   signing in. Spotify's API allows your own and collaborative playlists but
   does not provide its editorial playlists.

Spotify provides track information; Wave searches YouTube for matching audio.
Explicit YouTube links instead download the specified videos. On desktop, the
import dialog reports missing YouTube download tools and can open the download
log. To use your own copies instead of bundled tools, set `YTDLP_PATH`,
`FFMPEG_PATH` or `DENO_PATH` in the same `.env` file. Wave ignores yt-dlp's
own configuration files, including any cookies or proxy settings in them.

## Optional YouTube cookies (desktop)

Wave uses an automatic PO-token provider for routine YouTube downloads, so
cookie exports are not the routine fix for bot-check errors. Cookies are
optional and are only used as a fallback for content that requires an account,
such as age-restricted, private or members-only videos. They cannot guarantee
a download or remove every network/IP restriction. Android does not support
authenticated YouTube downloads.

To let Wave read cookies from a signed-in Firefox browser:

1. Sign in to YouTube in Firefox with an account that can watch the content.
2. In Wave, open **Import → Spotify setup → Open the config folder**, then
   open the `.env` file in a text editor. Spotify credentials are not needed.
3. Add `YTDLP_COOKIES_FROM_BROWSER=firefox`, or remove the `#` from that line
   if it is already there. Save the file and retry the song or import.

On Windows, Chrome and Edge may prevent yt-dlp from reading their encrypted
cookies. Use Firefox or export a cookie file instead:

1. Install a reputable extension that exports cookies in Netscape format and
   allow it in private browsing if needed. See [yt-dlp's cookie guide](https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp)
   for examples and extension safety advice.
2. Open a new private or incognito window with just one tab and sign in to
   YouTube. In that same tab, go to `https://www.youtube.com/robots.txt`.
3. Use the extension to export the `youtube.com` cookies to a text file, then
   close the private window promptly. This helps avoid YouTube rotating the
   exported session cookies. Follow
   [yt-dlp's YouTube-specific instructions](https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies)
   for details.
4. In Wave's config `.env`, add the absolute path to the exported file, for
   example `YTDLP_COOKIES="C:\Users\YourName\youtube-cookies.txt"`. Replace
   the example path with the actual location, save the file and retry the song
   or import. An existing cookie file takes precedence if both settings exist.

Cookie files contain account access: keep them private and never share or
commit them. Refresh the export only if account-protected content stops
working because the signed-in session expired. Using an account with yt-dlp
can lead to YouTube restricting or banning the account.

## Tidal setup

Tidal account playlists, link imports and retries from those imports use Tidal
subscriber audio. In **Import → Tidal account**, choose **Sign in to Tidal**
and authorise in the browser. Copy the final redirect URL from the browser's
address bar and paste it into Wave, even if the redirect page does not load,
then choose **Complete sign-in**. If
the browser does not open, copy the displayed authorisation URL into it. Use
**Sign out** in the same section to remove the subscriber sign-in. Once signed
in, select one of your own or saved playlists to import it, including private
playlists. Account playlist imports do not need developer credentials.

Signing in does not verify that a particular track or lossless audio is
available to the account. Availability depends on subscriber access, matching
recordings may differ, and songs already in the library can remain lossy when
reused. Wave playlist imports use this sign-in for missing songs recorded as
Tidal downloads. Spotify, Deezer, generated playlists and direct YouTube
imports do not use it.

When importing a Tidal link, choose Low (96 or 320 kbps AAC), High (up to
16-bit, 44.1 kHz FLAC) or Max (up to 24-bit, 192 kHz FLAC). Wave remembers
the limit for account playlists, Tidal retries and missing Tidal songs in Wave
playlists. Tidal may provide a lower quality when the selected one is
unavailable; songs already in the library are reused unchanged.

Tidal links also need a separate Tidal developer app for catalogue metadata.
Create an app in the [Tidal developer dashboard](https://developer.tidal.com/dashboard),
then open **Import → Set up Tidal**. Enter the app's Client ID and Client Secret,
optionally enter a country code and choose **Save and check**. Wave stores
them as plain text in its local config `.env`. On desktop, you can instead choose
**Open the config folder** and add them manually:

```dotenv
TIDAL_CLIENT_ID=your_client_id
TIDAL_CLIENT_SECRET=your_client_secret
TIDAL_COUNTRY_CODE=US
```

Set the country code to your two-letter catalogue country; it defaults to `US`
when omitted. A successful credential check does not verify catalogue or playlist
access; the app must also have access to Tidal's catalogue and playlist API.
Track, album and public playlist links are supported where the API makes them
available to the developer app. Videos and other non-track playlist items are
skipped. Developer credential acceptance does not establish subscriber access
to audio.
