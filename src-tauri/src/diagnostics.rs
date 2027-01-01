#[cfg(any(target_os = "linux", test))]
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::diagnostics_metrics::{Metrics, timestamp_ms};

const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);
const MAX_DURATION: Duration = Duration::from_secs(45 * 60);
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const END_RESERVE: u64 = 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiagnosticStatus {
    active: bool,
    available: bool,
    bytes: u64,
    limit_bytes: u64,
    max_duration_seconds: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FrontendReport {
    version: u8,
    elapsed_ms: f64,
    visibility: Visibility,
    focused: bool,
    platform: Platform,
    ready: bool,
    playing: bool,
    library_open: bool,
    queue_open: bool,
    scanning: bool,
    analysing: bool,
    importing: bool,
    transferring: bool,
    lyrics_loading: bool,
    equaliser_enabled: bool,
    ui_active: bool,
    system_media_controls: bool,
    discord_presence: bool,
    local_api_enabled: bool,
    background_playback: bool,
    native_playback: bool,
    has_tracks: bool,
    has_queue: bool,
    timeouts_scheduled: u64,
    intervals_scheduled: u64,
    animation_frames_scheduled: u64,
    ipc_calls: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Visibility {
    Visible,
    Hidden,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Platform {
    Desktop,
    Android,
    LinuxPhone,
}

#[derive(Default)]
struct Recording {
    active: bool,
    file: Option<File>,
    bytes: u64,
    stop_reason: Option<&'static str>,
}

impl Recording {
    fn write(&mut self, value: &Value, end: bool) -> bool {
        let Ok(mut bytes) = serde_json::to_vec(value) else {
            return false;
        };
        bytes.push(b'\n');
        let limit = if end {
            MAX_BYTES
        } else {
            MAX_BYTES - END_RESERVE
        };
        if self.bytes.saturating_add(bytes.len() as u64) > limit {
            self.stop_reason = Some("size_limit");
            return false;
        }
        let Some(file) = self.file.as_mut() else {
            return false;
        };
        if file.write_all(&bytes).is_err() {
            self.stop_reason = Some("write_error");
            return false;
        }
        self.bytes += bytes.len() as u64;
        true
    }
}

#[derive(Default)]
struct Lifecycle {
    stop: Option<mpsc::Sender<()>>,
    worker: Option<JoinHandle<()>>,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Serialize)]
struct LoudnessJob {
    tid: u32,
    background: bool,
    started_at_ms: u64,
    total: Option<usize>,
    completed: usize,
    failed: usize,
}

#[cfg(any(target_os = "linux", test))]
#[derive(Default)]
struct LoudnessActivity {
    jobs: Mutex<HashMap<u32, LoudnessJob>>,
}

#[cfg(any(target_os = "linux", test))]
impl LoudnessActivity {
    fn start(&self, tid: u32, background: bool) -> LoudnessGuard<'_> {
        let job = LoudnessJob {
            tid,
            background,
            started_at_ms: timestamp_ms(),
            total: None,
            completed: 0,
            failed: 0,
        };
        self.jobs
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(tid, job);
        LoudnessGuard {
            activity: self,
            tid,
            diagnostics: None,
        }
    }

    fn snapshot(&self) -> Vec<LoudnessJob> {
        let mut jobs: Vec<_> = self
            .jobs
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .values()
            .cloned()
            .collect();
        jobs.sort_by_key(|job| job.tid);
        jobs
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) struct LoudnessGuard<'a> {
    activity: &'a LoudnessActivity,
    tid: u32,
    diagnostics: Option<&'a Diagnostics>,
}

#[cfg(any(target_os = "linux", test))]
impl LoudnessGuard<'_> {
    pub(crate) fn set_total(&self, total: usize) {
        if let Some(job) = self
            .activity
            .jobs
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get_mut(&self.tid)
        {
            job.total = Some(total);
        }
    }

    pub(crate) fn finished(&self, success: bool) {
        if let Some(job) = self
            .activity
            .jobs
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get_mut(&self.tid)
        {
            job.completed += 1;
            if !success {
                job.failed += 1;
            }
        }
    }
}

#[cfg(any(target_os = "linux", test))]
impl Drop for LoudnessGuard<'_> {
    fn drop(&mut self) {
        let job = self
            .activity
            .jobs
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.tid);
        if let (Some(diagnostics), Some(job)) = (self.diagnostics, job) {
            diagnostics.record_event(|| {
                json!({
                    "type": "linux_loudness_finished",
                    "at_ms": timestamp_ms(),
                    "job": job,
                })
            });
        }
    }
}

pub(crate) struct Diagnostics {
    path: Option<PathBuf>,
    recording: Arc<Mutex<Recording>>,
    lifecycle: Mutex<Lifecycle>,
    #[cfg(any(target_os = "linux", test))]
    loudness: LoudnessActivity,
}

impl Diagnostics {
    pub(crate) fn new(app: &AppHandle) -> Self {
        Self {
            path: app
                .path()
                .app_data_dir()
                .ok()
                .map(|path| path.join("cpu-diagnostics.jsonl")),
            recording: Arc::new(Mutex::new(Recording::default())),
            lifecycle: Mutex::new(Lifecycle::default()),
            #[cfg(any(target_os = "linux", test))]
            loudness: LoudnessActivity::default(),
        }
    }

    fn path(&self) -> Result<&Path, String> {
        self.path
            .as_deref()
            .ok_or_else(|| "The private diagnostics folder is unavailable.".into())
    }

    fn status(&self) -> DiagnosticStatus {
        let recording = self
            .recording
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let bytes = self
            .path
            .as_ref()
            .and_then(|path| fs::metadata(path).ok())
            .map(|meta| meta.len());
        DiagnosticStatus {
            active: recording.active,
            available: bytes.is_some(),
            bytes: bytes.unwrap_or(0),
            limit_bytes: MAX_BYTES,
            max_duration_seconds: MAX_DURATION.as_secs(),
        }
    }

    pub(crate) fn start(&self, app: &AppHandle) -> Result<DiagnosticStatus, String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self
            .recording
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .active
        {
            return Err("Diagnostics are already recording.".into());
        }
        if let Some(worker) = lifecycle.worker.take() {
            let _ = worker.join();
        }
        lifecycle.stop = None;
        let path = self.path()?;
        let parent = path
            .parent()
            .ok_or("The private diagnostics folder is unavailable.")?;
        fs::create_dir_all(parent)
            .map_err(|_| "Could not create the private diagnostics folder.")?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path).map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                "Export or delete the previous recording before starting another.".to_string()
            } else {
                "Could not create the private diagnostics recording.".to_string()
            }
        })?;
        {
            let mut recording = self
                .recording
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            *recording = Recording {
                active: true,
                file: Some(file),
                ..Recording::default()
            };
            let header = json!({
                "type": "header",
                "format": "wave-cpu-diagnostics",
                "version": 1,
                "at_ms": timestamp_ms(),
                "wave_version": app.package_info().version.to_string(),
                "package": app.config().identifier,
                "os": std::env::consts::OS,
                "arch": std::env::consts::ARCH,
                "sample_interval_s": SAMPLE_INTERVAL.as_secs(),
                "thread_interval_s": 30,
                "process_discovery_interval_s": 60,
                "max_duration_s": MAX_DURATION.as_secs(),
                "max_bytes": MAX_BYTES,
                "notes": [
                    "Process percentages use CPU time divided by elapsed monotonic time; 100 is one core.",
                    "Whole-machine percentages divide by the available logical CPU count.",
                    "Context switches are not wake-up counts.",
                    "Frontend counts cover scheduling while recording, not pre-existing callbacks or native workers.",
                    "Unattributable, shared or inaccessible processes and threads may be absent.",
                    "The screen watcher reports a screensaver signal, not necessarily physical display power.",
                    "Linux thread names may contain personal information; review recordings before sharing.",
                    "Thread state, wait channel and syscall are instantaneous snapshots, not CPU profiles.",
                    "Recorder thread CPU cost excludes frontend instrumentation and work performed by other threads."
                ],
            });
            if !recording.write(&header, false) {
                recording.active = false;
                recording.file.take();
                return Err("Could not write the diagnostics recording.".into());
            }
        }
        let (send, receive) = mpsc::channel();
        let recording = self.recording.clone();
        let handle = app.clone();
        let worker = match thread::Builder::new()
            .name("wave-diag".into())
            .spawn(move || run(handle, recording, receive))
        {
            Ok(worker) => worker,
            Err(_) => {
                let mut recording = self
                    .recording
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                recording.active = false;
                recording.file.take();
                return Err("Could not start the diagnostics recorder.".into());
            }
        };
        lifecycle.stop = Some(send);
        lifecycle.worker = Some(worker);
        let _ = app.emit("diagnostics-mode", true);
        Ok(self.status())
    }

    pub(crate) fn stop(&self) -> DiagnosticStatus {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(stop) = lifecycle.stop.take() {
            let _ = stop.send(());
        }
        if let Some(worker) = lifecycle.worker.take() {
            let _ = worker.join();
        }
        self.status()
    }

    pub(crate) fn record_event(&self, value: impl FnOnce() -> Value) {
        let mut recording = self
            .recording
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if recording.active {
            let _ = recording.write(&value(), false);
        }
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn loudness_start(&self, background: bool) -> LoudnessGuard<'_> {
        let tid = unsafe { libc::syscall(libc::SYS_gettid) as u32 };
        self.loudness_start_for_tid(tid, background)
    }

    #[cfg(any(target_os = "linux", test))]
    fn loudness_start_for_tid(&self, tid: u32, background: bool) -> LoudnessGuard<'_> {
        let mut guard = self.loudness.start(tid, background);
        guard.diagnostics = Some(self);
        self.record_event(|| {
            json!({
                "type": "linux_loudness_started",
                "at_ms": timestamp_ms(),
                "tid": tid,
                "background": background,
            })
        });
        guard
    }
}

fn run(app: AppHandle, recording: Arc<Mutex<Recording>>, stop: mpsc::Receiver<()>) {
    let mut metrics = Metrics::new();
    let started_wall = timestamp_ms();
    let reason = loop {
        let started = Instant::now();
        let cpu_before = thread_cpu_us();
        let mut sample = metrics.sample(&app.config().identifier);
        #[cfg(target_os = "linux")]
        {
            sample["screen"] = app
                .try_state::<crate::screen::ScreenBlanked>()
                .map(|state| state.diagnostics())
                .unwrap_or(Value::Null);
            sample["linux_playback"] = app
                .try_state::<crate::linux_playback::NativePlayback>()
                .map(|player| player.diagnostics())
                .unwrap_or(Value::Null);
            sample["linux_loudness"] = app
                .try_state::<Diagnostics>()
                .map(|diagnostics| json!(diagnostics.loudness.snapshot()))
                .unwrap_or(Value::Null);
        }
        sample["recorder_cpu_us"] = json!(
            thread_cpu_us()
                .zip(cpu_before)
                .and_then(|(after, before)| after.checked_sub(before))
        );
        sample["recorder_wall_us"] =
            json!(started.elapsed().as_micros().min(u64::MAX as u128) as u64);
        {
            let mut state = recording.lock().unwrap_or_else(|error| error.into_inner());
            if !state.write(&sample, false) {
                break state.stop_reason.unwrap_or("write_error");
            }
        }
        let _ = app.emit("diagnostics-sample", ());
        if timestamp_ms().saturating_sub(started_wall) >= MAX_DURATION.as_millis() as u64 {
            break "duration_limit";
        }
        match stop.recv_timeout(SAMPLE_INTERVAL) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => break "stopped",
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if let Some(reason) = recording
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .stop_reason
        {
            break reason;
        }
    };
    {
        let mut state = recording.lock().unwrap_or_else(|error| error.into_inner());
        let _ = state.write(
            &json!({ "type": "end", "at_ms": timestamp_ms(), "reason": reason }),
            true,
        );
        if let Some(file) = state.file.take() {
            let _ = file.sync_data();
        }
        state.active = false;
    }
    let _ = app.emit("diagnostics-mode", false);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn thread_cpu_us() -> Option<u64> {
    let mut time = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut time) } != 0 {
        return None;
    }
    Some(
        (time.tv_sec as u64)
            .saturating_mul(1_000_000)
            .saturating_add(time.tv_nsec as u64 / 1_000),
    )
}

#[cfg(windows)]
fn thread_cpu_us() -> Option<u64> {
    use windows::Win32::Foundation::FILETIME;
    use windows::Win32::System::Threading::{GetCurrentThread, GetThreadTimes};
    let (mut created, mut exited, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    unsafe {
        GetThreadTimes(
            GetCurrentThread(),
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
        .ok()?
    };
    let value = |time: FILETIME| ((time.dwHighDateTime as u64) << 32) | time.dwLowDateTime as u64;
    Some(value(kernel).saturating_add(value(user)) / 10)
}

#[cfg(not(any(target_os = "linux", target_os = "android", windows)))]
fn thread_cpu_us() -> Option<u64> {
    None
}

#[tauri::command]
pub(crate) fn diagnostic_status(diagnostics: State<'_, Diagnostics>) -> DiagnosticStatus {
    diagnostics.status()
}

#[tauri::command]
pub(crate) fn diagnostic_start(
    app: AppHandle,
    diagnostics: State<'_, Diagnostics>,
) -> Result<DiagnosticStatus, String> {
    diagnostics.start(&app)
}

#[tauri::command]
pub(crate) fn diagnostic_stop(diagnostics: State<'_, Diagnostics>) -> DiagnosticStatus {
    diagnostics.stop()
}

#[tauri::command]
pub(crate) fn diagnostic_delete(
    diagnostics: State<'_, Diagnostics>,
) -> Result<DiagnosticStatus, String> {
    let _lifecycle = diagnostics
        .lifecycle
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if diagnostics
        .recording
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .active
    {
        return Err("Stop recording before deleting it.".into());
    }
    let path = diagnostics.path()?;
    if path.exists() {
        fs::remove_file(path).map_err(|_| "Could not delete the diagnostics recording.")?;
    }
    Ok(diagnostics.status())
}

#[tauri::command]
pub(crate) fn diagnostic_export(
    app: AppHandle,
    path: String,
    diagnostics: State<'_, Diagnostics>,
) -> Result<(), String> {
    let _lifecycle = diagnostics
        .lifecycle
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if diagnostics
        .recording
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .active
    {
        return Err("Stop recording before exporting it.".into());
    }
    let file =
        File::open(diagnostics.path()?).map_err(|_| "The diagnostics recording is unavailable.")?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read the diagnostics recording.")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("The diagnostics recording exceeds its size limit.".into());
    }
    crate::transfer::write_bytes(&app, &path, &bytes)
}

#[tauri::command]
pub(crate) fn diagnostic_frontend(report: FrontendReport, diagnostics: State<'_, Diagnostics>) {
    let mut recording = diagnostics
        .recording
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if !recording.active
        || report.version != 1
        || !report.elapsed_ms.is_finite()
        || report.elapsed_ms < 0.0
    {
        return;
    }
    let _ = recording.write(
        &json!({ "type": "frontend", "at_ms": timestamp_ms(), "report": report }),
        false,
    );
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum StartupStage {
    FrontendLoaded,
    UiMounted,
    SettingsLoaded,
    ShellFrame,
    PlayerReady,
    ArtworkFinished,
    ScanStarted,
    ScanFinished,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartupMark {
    stage: StartupStage,
    elapsed_ms: f64,
    time_origin_ms: f64,
}

#[tauri::command]
pub(crate) fn diagnostic_startup(mark: StartupMark, diagnostics: State<'_, Diagnostics>) {
    if !mark.elapsed_ms.is_finite() || mark.elapsed_ms < 0.0
        || !mark.time_origin_ms.is_finite() || mark.time_origin_ms < 0.0
    {
        return;
    }
    diagnostics.record_event(|| json!({ "type": "startup_frontend", "mark": mark }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loudness_activity_tracks_workers_until_they_finish() {
        let activity = LoudnessActivity::default();
        let first = activity.start(42, true);
        let second = activity.start(21, false);
        first.set_total(3);
        first.finished(true);
        first.finished(false);
        let jobs = activity.snapshot();
        assert_eq!(
            jobs.iter().map(|job| job.tid).collect::<Vec<_>>(),
            vec![21, 42]
        );
        assert!(!jobs[0].background);
        assert!(jobs[1].background);
        assert_eq!(
            (jobs[1].total, jobs[1].completed, jobs[1].failed),
            (Some(3), 2, 1)
        );
        drop(first);
        assert_eq!(activity.snapshot().len(), 1);
        drop(second);
        assert!(activity.snapshot().is_empty());
    }

    #[test]
    fn loudness_events_record_progress_without_song_details() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("recording");
        let file = File::create(&path).unwrap();
        let diagnostics = Diagnostics {
            path: None,
            recording: Arc::new(Mutex::new(Recording {
                active: true,
                file: Some(file),
                ..Recording::default()
            })),
            lifecycle: Mutex::new(Lifecycle::default()),
            loudness: LoudnessActivity::default(),
        };
        let job = diagnostics.loudness_start_for_tid(42, true);
        job.set_total(2);
        job.finished(true);
        drop(job);
        drop(diagnostics);

        let content = fs::read_to_string(path).unwrap();
        let records: Vec<Value> = content
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0]["type"], "linux_loudness_started");
        assert_eq!(records[0]["tid"], 42);
        assert_eq!(records[1]["type"], "linux_loudness_finished");
        assert_eq!(records[1]["job"]["completed"], 1);
        assert_eq!(records[1]["job"]["total"], 2);
        assert!(!content.contains("song"));
    }

    #[test]
    fn bounded_records_are_json_lines_and_do_not_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dir.path().join("recording"))
            .unwrap();
        let mut recording = Recording {
            active: true,
            file: Some(file),
            ..Recording::default()
        };
        assert!(recording.write(&json!({ "type": "sample", "value": 1 }), false));
        recording.bytes = MAX_BYTES - END_RESERVE;
        assert!(!recording.write(&json!({ "type": "sample" }), false));
        assert_eq!(recording.stop_reason, Some("size_limit"));
        drop(recording);
        let content = fs::read_to_string(dir.path().join("recording")).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(content.trim()).unwrap()["type"],
            "sample"
        );
        assert!(
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(dir.path().join("recording"))
                .is_err()
        );
    }
}
