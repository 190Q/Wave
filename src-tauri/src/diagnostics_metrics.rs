use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sysinfo::{CpuRefreshKind, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

const DISCOVERY_INTERVAL: Duration = Duration::from_secs(60);
#[cfg(any(target_os = "linux", target_os = "android"))]
const THREAD_INTERVAL: Duration = Duration::from_secs(30);

pub(crate) fn timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

struct PreviousProcess {
    start: u64,
    cpu_ms: u64,
    at: Instant,
}

pub(crate) struct Metrics {
    sampled: System,
    pids: Vec<(Pid, &'static str)>,
    identities: HashMap<Pid, u64>,
    previous: HashMap<Pid, PreviousProcess>,
    discovered: Option<Instant>,
    last_sample: Option<(Instant, u64)>,
    logical_cpus: usize,
    #[cfg(any(target_os = "linux", target_os = "android"))]
    threads: ThreadMetrics,
}

impl Metrics {
    pub(crate) fn new() -> Self {
        let mut cpu_info = System::new();
        cpu_info.refresh_cpu_list(CpuRefreshKind::nothing());
        let logical_cpus = cpu_info.cpus().len().max(1);
        Self {
            sampled: System::new(),
            pids: Vec::new(),
            identities: HashMap::new(),
            previous: HashMap::new(),
            discovered: None,
            last_sample: None,
            logical_cpus,
            #[cfg(any(target_os = "linux", target_os = "android"))]
            threads: ThreadMetrics::default(),
        }
    }

    pub(crate) fn sample(&mut self, package: &str) -> Value {
        let now = Instant::now();
        let wall = timestamp_ms();
        let interval = self
            .last_sample
            .map(|(at, _)| now.duration_since(at).as_millis() as u64);
        let wall_interval = self.last_sample.map(|(_, at)| wall.saturating_sub(at));
        self.last_sample = Some((now, wall));
        if self
            .discovered
            .is_none_or(|at| now.duration_since(at) >= DISCOVERY_INTERVAL)
        {
            self.discover(package);
            self.discovered = Some(now);
        }

        #[cfg(target_os = "android")]
        let playback_status = if let Some((pid, _)) = self
            .pids
            .iter()
            .find(|(_, kind)| *kind == "android_playback")
        {
            if AndroidPlaybackIdentity::new(package).is_some_and(|identity| identity.matches(*pid))
            {
                "verified"
            } else {
                self.pids.retain(|(_, kind)| *kind != "android_playback");
                "unavailable_or_unverified"
            }
        } else {
            "not_found_or_inaccessible"
        };
        #[cfg(not(target_os = "android"))]
        let playback_status = "not_applicable";

        let pids: Vec<Pid> = self.pids.iter().map(|(pid, _)| *pid).collect();
        self.sampled.refresh_processes_specifics(
            ProcessesToUpdate::Some(&pids),
            true,
            ProcessRefreshKind::nothing().without_tasks().with_cpu(),
        );

        let mut processes = Vec::new();
        let mut live = HashSet::new();
        let mut validated = Vec::new();
        for (pid, kind) in &self.pids {
            let Some(process) = self.sampled.process(*pid) else {
                processes.push(json!({ "pid": pid.as_u32(), "kind": kind, "available": false }));
                continue;
            };
            if self
                .identities
                .get(pid)
                .is_some_and(|expected| *expected != process.start_time())
            {
                processes.push(json!({
                    "pid": pid.as_u32(), "kind": kind, "available": false, "reason": "identity_changed",
                }));
                continue;
            }
            live.insert(*pid);
            validated.push((*pid, *kind));
            let start = process.start_time();
            let cpu_ms = process.accumulated_cpu_time();
            let delta = self
                .previous
                .get(pid)
                .filter(|old| old.start == start && cpu_ms >= old.cpu_ms)
                .and_then(|old| {
                    let elapsed = now.duration_since(old.at).as_secs_f64();
                    (elapsed > 0.0).then_some((cpu_ms - old.cpu_ms) as f64 / (elapsed * 10.0))
                });
            self.previous.insert(
                *pid,
                PreviousProcess {
                    start,
                    cpu_ms,
                    at: now,
                },
            );
            processes.push(json!({
                "pid": pid.as_u32(),
                "kind": kind,
                "available": true,
                "start_time_s": start,
                "cpu_total_ms": cpu_ms,
                "cpu_one_core_percent": delta,
                "cpu_machine_percent": delta.map(|value| value / self.logical_cpus as f64),
            }));
        }
        self.previous.retain(|pid, _| live.contains(pid));

        #[cfg(any(target_os = "linux", target_os = "android"))]
        let threads = self.threads.sample(&validated, now);
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let threads = json!({ "available": false, "reason": "unsupported_platform" });

        json!({
            "type": "sample",
            "at_ms": wall,
            "interval_ms": interval,
            "wall_interval_ms": wall_interval,
            "wall_minus_monotonic_ms": wall_interval.zip(interval).map(|(w, m)| w as i128 - m as i128),
            "logical_cpus": self.logical_cpus,
            "android_playback_process": playback_status,
            "processes": processes,
            "threads": threads,
        })
    }

    fn discover(&mut self, package: &str) {
        let mut discovery = System::new();
        discovery.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks(),
        );
        let root = Pid::from_u32(std::process::id());
        let mut descendants = HashSet::from([root]);
        loop {
            let before = descendants.len();
            for (pid, process) in discovery.processes() {
                if process
                    .parent()
                    .is_some_and(|parent| descendants.contains(&parent))
                {
                    descendants.insert(*pid);
                }
            }
            if descendants.len() == before {
                break;
            }
        }
        self.pids = vec![(root, "wave")];
        self.identities.clear();
        #[cfg(target_os = "android")]
        if let Some(identity) = AndroidPlaybackIdentity::new(package) {
            for (pid, process) in discovery.processes() {
                if *pid != root && process.start_time() != 0 && identity.matches(*pid) {
                    self.pids.push((*pid, "android_playback"));
                    self.identities.insert(*pid, process.start_time());
                    break;
                }
            }
        }
        #[cfg(not(target_os = "android"))]
        let _ = package;
        for pid in descendants {
            if pid == root {
                continue;
            }
            let Some(process) = discovery.process(pid) else {
                continue;
            };
            let name = process.name().to_string_lossy().to_ascii_lowercase();
            let kind = if name.starts_with("webkit") {
                Some("webkit")
            } else if name == "msedgewebview2.exe" {
                Some("webview2")
            } else if name == "bwrap" || name == "bubblewrap" {
                Some("sandbox")
            } else {
                None
            };
            if let Some(kind) = kind.filter(|_| process.start_time() != 0) {
                self.pids.push((pid, kind));
                self.identities.insert(pid, process.start_time());
            }
        }
        self.pids.sort_by_key(|(pid, _)| pid.as_u32());
    }
}

#[cfg(target_os = "android")]
struct AndroidPlaybackIdentity {
    uid: u32,
    name: Vec<u8>,
}

#[cfg(target_os = "android")]
impl AndroidPlaybackIdentity {
    fn new(package: &str) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        let uid = std::fs::metadata("/proc/self").ok()?.uid();
        let command = std::fs::read("/proc/self/cmdline").ok()?;
        let name = command.split(|byte| *byte == 0).next()?;
        if name != package.as_bytes() && name != format!("{package}.dev").as_bytes() {
            return None;
        }
        let mut name = name.to_vec();
        name.extend_from_slice(b":playback");
        Some(Self { uid, name })
    }

    fn matches(&self, pid: Pid) -> bool {
        use std::os::unix::fs::MetadataExt;
        let root = format!("/proc/{}", pid.as_u32());
        if !std::fs::metadata(&root).is_ok_and(|metadata| metadata.uid() == self.uid) {
            return false;
        }
        std::fs::read(format!("{root}/cmdline"))
            .ok()
            .is_some_and(|command| {
                command.split(|byte| *byte == 0).next() == Some(self.name.as_slice())
            })
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[derive(Default)]
struct ThreadMetrics {
    last_sample: Option<Instant>,
    previous: HashMap<(u32, u32, u64), ThreadCounters>,
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[derive(Clone)]
struct ThreadCounters {
    user_ticks: u64,
    system_ticks: u64,
    voluntary: Option<u64>,
    involuntary: Option<u64>,
}

#[cfg(any(target_os = "linux", target_os = "android"))]
impl ThreadMetrics {
    fn sample(&mut self, processes: &[(Pid, &'static str)], now: Instant) -> Value {
        if self
            .last_sample
            .is_some_and(|at| now.duration_since(at) < THREAD_INTERVAL)
        {
            return json!({ "available": null, "reason": "not_sampled_this_interval" });
        }
        let elapsed = self
            .last_sample
            .map(|at| now.duration_since(at).as_secs_f64());
        self.last_sample = Some(now);
        let ticks_per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as i64;
        if ticks_per_second <= 0 {
            return json!({ "available": false, "reason": "clock_ticks_unavailable" });
        }
        let mut next = HashMap::new();
        let mut records = Vec::new();
        let mut denied = Vec::new();
        let mut truncated = false;
        for (pid, _) in processes {
            let pid = pid.as_u32();
            let Ok(entries) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
                denied.push(pid);
                continue;
            };
            for (index, entry) in entries.flatten().enumerate() {
                if index >= 192 {
                    truncated = true;
                    break;
                }
                let Ok(tid) = entry.file_name().to_string_lossy().parse::<u32>() else {
                    continue;
                };
                let base = entry.path();
                let Ok(stat) = std::fs::read(base.join("stat")) else {
                    continue;
                };
                let stat = String::from_utf8_lossy(&stat);
                let Some(thread) = parse_thread_stat(&stat) else {
                    continue;
                };
                let status = std::fs::read_to_string(base.join("status")).ok();
                let count = |prefix: &str| {
                    status.as_ref().and_then(|text| {
                        text.lines()
                            .find_map(|line| line.strip_prefix(prefix))
                            .and_then(|number| number.trim().parse::<u64>().ok())
                    })
                };
                let current = ThreadCounters {
                    user_ticks: thread.user_ticks,
                    system_ticks: thread.system_ticks,
                    voluntary: count("voluntary_ctxt_switches:"),
                    involuntary: count("nonvoluntary_ctxt_switches:"),
                };
                let key = (pid, tid, thread.start);
                let old = self.previous.get(&key);
                let user_cpu = old.zip(elapsed).and_then(|(old, seconds)| {
                    tick_percent(
                        current.user_ticks,
                        old.user_ticks,
                        ticks_per_second,
                        seconds,
                    )
                });
                let system_cpu = old.zip(elapsed).and_then(|(old, seconds)| {
                    tick_percent(
                        current.system_ticks,
                        old.system_ticks,
                        ticks_per_second,
                        seconds,
                    )
                });
                let cpu = user_cpu.zip(system_cpu).map(|(user, system)| user + system);
                let difference = |current: Option<u64>, previous: Option<u64>| {
                    current.zip(previous).and_then(|(a, b)| a.checked_sub(b))
                };
                let record = json!({
                    "pid": pid, "tid": tid, "start_ticks": thread.start,
                    "name": if pid == tid { "main" } else { safe_thread_name(thread.name) },
                    "state": thread.state,
                    "cpu_one_core_percent": cpu,
                    "user_cpu_one_core_percent": user_cpu,
                    "system_cpu_one_core_percent": system_cpu,
                    "voluntary_switches": old.and_then(|old| difference(current.voluntary, old.voluntary)),
                    "involuntary_switches": old.and_then(|old| difference(current.involuntary, old.involuntary)),
                });
                #[cfg(target_os = "linux")]
                let record = {
                    let mut record = record;
                    record["raw_name"] = json!(thread.name);
                    record["wait_channel"] = json!(
                        std::fs::read_to_string(base.join("wchan"))
                            .ok()
                            .map(|value| value.trim().to_owned())
                            .filter(|value| !value.is_empty() && value != "0")
                    );
                    record["syscall"] = std::fs::read_to_string(base.join("syscall"))
                        .ok()
                        .and_then(|value| parse_syscall(&value))
                        .unwrap_or(Value::Null);
                    record
                };
                records.push(record);
                next.insert(key, current);
            }
        }
        self.previous = next;
        json!({
            "available": denied.is_empty(),
            "unavailable_pids": denied,
            "interval_ms": elapsed.map(|value| (value * 1000.0) as u64),
            "ticks_per_second": ticks_per_second,
            "truncated": truncated,
            "items": records,
        })
    }
}

#[cfg(any(target_os = "linux", target_os = "android", test))]
struct ThreadStat<'a> {
    name: &'a str,
    state: &'a str,
    start: u64,
    user_ticks: u64,
    system_ticks: u64,
}

#[cfg(any(target_os = "linux", target_os = "android", test))]
fn parse_thread_stat(stat: &str) -> Option<ThreadStat<'_>> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    let name = stat.get(open + 1..close)?;
    let fields: Vec<&str> = stat.get(close + 1..)?.split_whitespace().collect();
    Some(ThreadStat {
        name,
        state: fields.first()?,
        start: fields.get(19)?.parse().ok()?,
        user_ticks: fields.get(11)?.parse().ok()?,
        system_ticks: fields.get(12)?.parse().ok()?,
    })
}

#[cfg(any(target_os = "linux", target_os = "android", test))]
fn tick_percent(current: u64, previous: u64, ticks_per_second: i64, elapsed: f64) -> Option<f64> {
    if ticks_per_second <= 0 || !elapsed.is_finite() || elapsed <= 0.0 {
        return None;
    }
    Some(current.checked_sub(previous)? as f64 * 100.0 / (ticks_per_second as f64 * elapsed))
}

#[cfg(any(target_os = "linux", test))]
fn parse_syscall(value: &str) -> Option<Value> {
    let number = value.split_whitespace().next()?;
    if number == "running" {
        Some(json!("running"))
    } else {
        number.parse::<i64>().ok().map(|number| json!(number))
    }
}

#[cfg(any(target_os = "linux", target_os = "android", test))]
fn safe_thread_name(name: &str) -> &'static str {
    match name {
        "wave-diag" => "diagnostics",
        "wave-playback" => "native_playback",
        "wave-screen" => "screen_watcher",
        "wave-stream" => "audio_stream",
        "wave-media" => "media_controls",
        "wave-mpris" => "mpris_service",
        "wave-restore" => "session_restore",
        "gmain" => "glib_main",
        "gdbus" => "glib_dbus",
        "tokio-runtime-w" => "tokio_runtime",
        "WebKitWebProces" => "webkit_web",
        "WebKitNetworkPr" => "webkit_network",
        "WebKitComposito" => "webkit_compositor",
        "RenderThread" => "android_render",
        "CrBrowserMain" => "chromium_browser",
        "CrRendererMain" => "chromium_renderer",
        "AudioThread" => "audio",
        "Main Thread" => "main",
        _ if name.starts_with("llvmpipe-") => "software_renderer",
        _ => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initial_sample_contains_wave_and_no_fabricated_percentage() {
        let mut metrics = Metrics::new();
        let sample = metrics.sample("com.wave.app");
        let processes = sample["processes"].as_array().unwrap();
        let wave = processes
            .iter()
            .find(|process| process["kind"] == "wave")
            .unwrap();
        assert!(wave["cpu_one_core_percent"].is_null());
        assert_eq!(wave["pid"], std::process::id());
    }

    #[test]
    fn thread_stat_handles_parentheses_in_names() {
        let stat = "42 (secret) (name) S 0 0 0 0 0 0 0 0 0 0 12 7 0 0 0 0 0 0 99";
        let thread = parse_thread_stat(stat).unwrap();
        assert_eq!(thread.name, "secret) (name");
        assert_eq!(thread.state, "S");
        assert_eq!(
            (thread.start, thread.user_ticks, thread.system_ticks),
            (99, 12, 7)
        );
        assert_eq!(safe_thread_name(thread.name), "other");
        assert_eq!(safe_thread_name("wave"), "other");
        assert_eq!(safe_thread_name("llvmpipe-3"), "software_renderer");
    }

    #[test]
    fn thread_cpu_and_syscall_details_are_bounded_to_the_sample() {
        assert_eq!(tick_percent(130, 100, 100, 30.0), Some(1.0));
        assert_eq!(tick_percent(1, 2, 100, 30.0), None);
        assert_eq!(tick_percent(1, 0, 100, 0.0), None);
        assert_eq!(parse_syscall("63 0x123 0x456"), Some(json!(63)));
        assert_eq!(parse_syscall("running"), Some(json!("running")));
        assert_eq!(parse_syscall("unavailable"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_thread_samples_include_real_names_and_cpu_components() {
        let (tid_tx, tid_rx) = std::sync::mpsc::channel();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::Builder::new()
            .name("diag-worker".into())
            .spawn(move || {
                tid_tx
                    .send(unsafe { libc::syscall(libc::SYS_gettid) as u32 })
                    .unwrap();
                let _ = stop_rx.recv();
            })
            .unwrap();
        let tid = tid_rx.recv().unwrap();
        let pid = std::process::id();
        let processes = [(Pid::from_u32(pid), "wave")];
        let mut metrics = ThreadMetrics::default();
        let now = Instant::now();
        let first = metrics.sample(&processes, now);
        let item = first["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["tid"] == tid)
            .unwrap();
        assert_eq!(item["raw_name"], "diag-worker");
        assert!(item["cpu_one_core_percent"].is_null());
        assert!(item["user_cpu_one_core_percent"].is_null());
        assert!(item["system_cpu_one_core_percent"].is_null());

        let second = metrics.sample(&processes, now + THREAD_INTERVAL);
        let item = second["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["tid"] == tid)
            .unwrap();
        assert_eq!(item["pid"], pid);
        assert!(item["cpu_one_core_percent"].is_number());
        assert!(item["user_cpu_one_core_percent"].is_number());
        assert!(item["system_cpu_one_core_percent"].is_number());
        assert!(item.get("syscall").is_some());
        assert!(item.get("wait_channel").is_some());
        stop_tx.send(()).unwrap();
        worker.join().unwrap();
    }
}
