# Developing Wave

[Back to the README](../README.md)

The interface uses TypeScript and the DOM; the backend uses Rust and Tauri 2.
See the README for prerequisites and the basic development setup.
Linux builds also need the D-Bus development package (`libdbus-1-dev` on
Debian and Ubuntu, or `dbus-dev` on Alpine).

## Commands

```sh
npm run build               # Type-check and build the frontend
npm test                    # Run the Node.js and Linux playback tests
npm run test:linux-playback # Run the Linux playback tests in Docker
npm run tauri build         # Build the desktop app and installers
npm run dev:phone           # Browser phone simulator with mock data
npm run phone               # Tauri window with the Linux phone layout
npx tauri android dev       # Run on an Android device or emulator
```

The browser phone simulator does not need a phone or the Rust backend. Select
`linuxPhone` and a small or landscape device size to test its popups. Android
requests portrait orientation on phone-sized screens.

For UI overflow checks, install the test browser with `npx playwright install
chromium`, then run `npm run test:ui`. The checks cover desktop and portrait
phone views and popups. To use an existing Chromium browser instead, set
`WAVE_TEST_BROWSER` to its executable path.

## Loading previews

Loading skeleton previews are off by default. To enable them for development,
add `VITE_SKELETON_PREVIEW=true` to the repository-root `.env.local` and
restart the dev app. Remove the line or set it to `false` to turn previews off
again. This flag has no effect on production builds.

The WebKit phone release test requires Docker. On Windows and macOS, it starts
Docker Desktop automatically when using its local Docker context. Docker
Desktop 4.37 or newer is required for automatic startup. To keep the dashboard
closed, disable "Open Docker Dashboard when Docker Desktop starts" in Docker
Desktop settings.

With Node.js 22 or newer, run `npm run benchmark:eq` to compare native
playback with the disabled equaliser graph in a muted, headless Chromium
browser. Set `WAVE_BENCHMARK_BROWSER` to the executable if the default is not
installed. Results measure CPU on that browser and device, not battery use.

`npm run tauri build` fetches the bundled download tools as needed. Run
`node scripts/release.mjs slim` for a desktop build without them. For an
Android APK, run `npm run release -- android` (or add `debug` for a debug
build). The APK is written to `src-tauri/target/android/`.

## Development libraries

Desktop development builds can run alongside an installed release. By default,
`npm run tauri dev` uses the installed library. Select the library explicitly
with either command:

```sh
npm run tauri dev shared
npm run tauri dev isolated
```

Shared mode uses the installed app's actual songs, artwork and playlist
catalogue: edits and deletions affect the installed library. Its source
credentials and tool configuration in `library/config/.env` are shared too.
Restart the other app to see changes made by one instance. If Wave is not
installed, use isolated mode to create a separate test library.

Starting shared Dev scans the library and may update the catalogue. Avoid
editing or importing while either app is scanning, editing or importing: their
file operations are not coordinated across processes. If the installed
catalogue needs a migration or does not match the development build, shared
mode refuses to open it.

Shared Dev loads a fresh copy of the installed settings, likes, queue and
window state each time it starts; changes to those in Dev stay separate and
are reset from the installed app on the next launch. Wave Swell uses the
installed listening history, so plays, imports and clearing history affect
both apps. The import log is shared too.

Both modes keep their own WebView data and cannot install release updates.
Isolated mode never uses the installed library or other installed data. When
the local API is enabled in shared Dev, it uses an available loopback port and
prints that port in the terminal, leaving the installed app's port free.

Android debug builds install as **Wave Dev** (`com.wave.app.dev`), alongside the
release app (`com.wave.app`). They have separate private data, and Wave Dev
cannot install release updates. Do not use `tauri android dev --release` to
test alongside the release app: that option uses the release package ID.

## CLI and API

The desktop executable accepts commands such as:

```sh
wave help
wave list --json
wave search "artist name"
wave import "path/to/music"
wave help import
```

The executable must be on `PATH`, or invoked by its full path. Windows
installers do not add it to `PATH`. Commands use the same library and config
as the app and require a desktop session on Linux.

The local HTTP API is off by default on all platforms. Enable it
under **Settings → Developer** to listen on `127.0.0.1:45679`. It has no
authentication, so local processes can access it. Set `WAVE_API_PORT` in the
config `.env` to change the port. See the [API documentation](api.md) for
endpoints and examples.

## CPU diagnostics

The CPU recorder works during playback, imports and other activity as well as
when idle. It is off by default; the sampler and frontend counters only run
while recording. To capture a report:

1. Open **Settings → Developer → CPU diagnostic** and select **Start**.
2. Use Wave normally or reproduce the activity to be measured.
3. Return to the same settings section, select **Stop**, then **Export** to
   save a JSONL file for inspection.

Recordings stop after 45 minutes or 4 MiB and are retained locally, including
after an unexpected exit. Export does not delete
the private copy; use **Delete** in the same section when it is no longer
needed. A retained recording must be deleted before starting another. Android
can suspend or stop the app while the screen is off; diagnostics do not keep
the device awake, so the recording may contain gaps or end without a final
record.

Reports contain timestamps, process and thread IDs, CPU time, app state and
aggregate scheduling counts. On Linux they also contain raw thread names, which
may include personal information, and the thread's state, kernel wait channel
and current system call number where available. System call arguments are not
recorded. Thread names can be truncated or inherited by child threads. The
recorder does not deliberately collect song titles, paths, URLs, credentials,
raw command lines or general environment variables, but those details could
appear in a thread name. Reports are never uploaded automatically; review the
file before sharing it. Missing or inaccessible data is reported rather than
assumed to be zero; shared or unidentifiable WebView helpers may be absent.
The first CPU sample has no percentage because it has no earlier baseline.
CPU percentages are expressed both per logical core and relative to the
observed logical CPU count. Context switches are not equivalent to wake-ups.
Thread CPU is also split into user and kernel time. Thread states, wait
channels and system calls are instantaneous snapshots rather than function-level
CPU profiles. Frontend scheduling counts do not include callbacks already
scheduled before the recording, callback executions, native work or direct
plugin calls.

Samples are taken about every 15 seconds, with thread samples about every 30
seconds and helper discovery about every minute. A playback process started
during a recording may take up to a minute to appear. `recorder_cpu_us`
measures the sampling worker's CPU during each sample, not the full cost of
frontend instrumentation or work in other threads. CPU timers can have coarse
resolution. Compare equivalent activity intervals with diagnostics off and on
when estimating the total impact. Linux screen status comes from the screensaver
service and may not match physical display power. Linux playback and
screensaver changes are also recorded as timestamped events, but cannot
establish when the physical screen was switched on or off. For comparisons,
record each screen and playback condition separately for at least a minute.
A long wall-clock gap relative to monotonic time can indicate suspend or a
clock adjustment.

On Linux, `linux_loudness` identifies active loudness analysis threads and
their progress without recording song details. Start and finish events are
also recorded during a capture. A job already running when recording starts
appears in the samples. The frontend `analysing` flag may remain false until
the first song is successfully measured.

For a desktop startup capture, launch Wave with `WAVE_DIAGNOSTICS=1` in that
process's environment. For example, on Linux:

```sh
WAVE_DIAGNOSTICS=1 wave
```

For a Flatpak, use `flatpak run --env=WAVE_DIAGNOSTICS=1 com.wave.app`. On
Windows PowerShell, set `$env:WAVE_DIAGNOSTICS = '1'` before launching Wave
and remove it afterwards with `Remove-Item Env:WAVE_DIAGNOSTICS`. The variable
does not persist a setting, and startup capture will not overwrite a retained
recording.

If a report identifies a busy native process but not the code responsible,
a separate profile may help. On Linux, where `perf` and permissions allow it,
`perf record -F 19 -p PID -g -- sleep 30` can sample a selected Wave process
for 30 seconds. Replace `PID` with the reported process ID and review the
resulting `perf.data` before sharing: profiles can contain executable paths,
symbols and other sensitive information. Profiling adds overhead, sandbox or
kernel restrictions may prevent attachment, and stripped binaries may provide
limited symbols. Do not change system permissions automatically. Windows
Performance Recorder or Android Studio's System Trace can be used separately
when needed, with the same privacy and overhead considerations.

## Linux phone lab

To test the downloaded ARM phone app from this checkout, start Docker Desktop
or Docker Engine and run `npm run phone:lab`. Open
<http://127.0.0.1:6080/vnc.html> after installation. To hear playback, open
<http://127.0.0.1:6082/stream.mp3> in another tab and press play; the stream
has some delay and supports one listener. To select a release, run
`node scripts/phone-lab.mjs --version 0.3.2` or
`node scripts/phone-lab.mjs --archive /path/to/Wave_0.3.2_aarch64_musl.tar.gz`.
Optionally add `--music /path/to/music` to expose a read-only folder at
`/music`. Press Ctrl+C to stop the lab and remove its container and library;
`docker stop wave-phone-lab` also stops it.

The lab uses ARM emulation, X11 and software rendering, and disables WebKit's
sandbox inside the container; it does not replace testing on a real phone or
postmarketOS Wayland VM.

To run the same installer and graphical smoke test used for the musl release,
start Docker and run `node scripts/musl-package-check.mjs --archive /path/to/Wave_aarch64_musl.tar.gz`.
The checkout must match the package's source revision. Without `--archive`,
the test uses the package under `src-tauri/target/musl/`. A failed run keeps
its graphical diagnostics in the printed temporary directory. ARM emulation
can be slower and cannot replace a native ARM test. The normal local release
checks do not rebuild the ARM package; the release workflow builds and tests
it before publication.
