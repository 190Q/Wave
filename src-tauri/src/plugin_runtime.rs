use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, mpsc};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use boa_engine::builtins::promise::PromiseState;
use boa_engine::object::builtins::JsPromise;
use boa_engine::{Context, JsValue, Module, Source, js_string};
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, State};

#[path = "plugin_host_lock.rs"]
mod plugin_host_lock;
#[path = "plugin_languages.rs"]
mod plugin_languages;

const TIMEOUT: Duration = Duration::from_secs(2);
const STORAGE_LIMIT: usize = 1024 * 1024;
const SOURCE_LIMIT: usize = 32 * 1024 * 1024;
const BOOTSTRAP: &str = r#"
globalThis.__waveStorage = Object.create(null);
globalThis.__waveSettings = Object.create(null);
globalThis.__waveChanges = [];
globalThis.__waveCommands = Object.create(null);
globalThis.__waveEvents = Object.create(null);
globalThis.__waveHooks = Object.create(null);
globalThis.__waveApi = {
  registerCommand(name, handler) {
    if (typeof name !== "string" || typeof handler !== "function") throw new Error("Invalid command");
    __waveCommands[name] = handler;
  },
  on(name, handler) {
    if (typeof name !== "string" || typeof handler !== "function") throw new Error("Invalid event");
    (__waveEvents[name] ??= []).push(handler);
  },
  registerHook(name, handler) {
    if (typeof name !== "string" || typeof handler !== "function") throw new Error("Invalid hook");
    (__waveHooks[name] ??= []).push(handler);
  },
  settings: {
    get(key) {
      if (typeof key !== "string") throw new Error("Invalid setting key");
      return Object.hasOwn(__waveSettings, key) ? __waveSettings[key] : null;
    }
  },
  storage: {
    get(key) {
      if (typeof key !== "string" || key.length > 256) throw new Error("Invalid storage key");
      return Object.hasOwn(__waveStorage, key) ? __waveStorage[key] : null;
    },
    set(key, value) {
      if (typeof key !== "string" || key.length > 256 || value === undefined) throw new Error("Invalid storage value");
      const copy = JSON.parse(JSON.stringify(value));
      __waveStorage[key] = copy;
      __waveChanges.push(["set", key, copy]);
    },
    delete(key) {
      if (typeof key !== "string" || key.length > 256) throw new Error("Invalid storage key");
      delete __waveStorage[key];
      __waveChanges.push(["delete", key]);
    }
  }
};
globalThis.__waveDispatch = async (kind, name, payload) => {
  if (kind === "setting") {
    __waveSettings[payload.key] = payload.value;
    kind = "event";
    name = "settings";
  }
  if (kind === "command") {
    const handler = __waveCommands[name];
    if (!handler) throw new Error("Plugin command not found: " + name);
    return (await handler(payload)) ?? null;
  }
  const handlers = (kind === "event" ? __waveEvents : __waveHooks)[name] ?? [];
  for (const handler of handlers) {
    const result = await handler(payload);
    if (kind === "hook" && result != null &&
        (name !== "lyrics" || (typeof result === "string" && result.trim()))) return result;
  }
  return null;
};
"#;

type Reply = mpsc::Sender<Result<Value, String>>;

enum Request {
    Dispatch { kind: &'static str, name: String, payload: Value, reply: Option<Reply> },
    Stop(Reply),
}

#[tauri::command]
pub(crate) fn plugin_host_acquire(app: AppHandle, runtime: State<'_, PluginRuntime>) -> Result<(), String> {
    let mut held = runtime.host_lock.lock().map_err(|error| error.to_string())?;
    let workers = runtime.workers.lock().map_err(|error| error.to_string())?;
    if !workers.is_empty() { return Err("A plugin backend has not stopped; restart Wave.".into()); }
    if held.is_none() {
        let base = app.path().app_data_dir().map_err(|error| error.to_string())?;
        *held = Some(plugin_host_lock::acquire(&base)?);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn plugin_host_release(runtime: State<'_, PluginRuntime>) -> Result<(), String> {
    let mut held = runtime.host_lock.lock().map_err(|error| error.to_string())?;
    let workers = runtime.workers.lock().map_err(|error| error.to_string())?;
    if !workers.is_empty() { return Err("A plugin backend has not stopped; restart Wave.".into()); }
    held.take();
    Ok(())
}

#[tauri::command]
pub(crate) fn plugin_storage_restore_profile(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String, profile_id: String, values: Map<String, Value>) -> Result<(), String> {
    let held = runtime.host_lock.lock().map_err(|error| error.to_string())?;
    if held.is_none() { return Err("The plugin host is not active.".into()); }
    let workers = runtime.workers.lock().map_err(|error| error.to_string())?;
    if workers.contains_key(&id) { return Err("The plugin backend has not stopped; restart Wave.".into()); }
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    write_storage(&storage_path_for_profile(&app, &id, &profile_id)?, &values)
}

impl Worker {
    fn cancel(&self) {
        let _lock = self.storage.lock().unwrap_or_else(|error| error.into_inner());
        self.active.store(false, Ordering::Release);
    }
}

#[derive(Clone)]
struct Worker {
    sender: mpsc::SyncSender<Request>,
    active: Arc<AtomicBool>,
    storage: Arc<Mutex<()>>,
}

#[derive(Default)]
pub(crate) struct PluginRuntime {
    workers: Mutex<BTreeMap<String, Worker>>,
    storage: Arc<Mutex<()>>,
    host_lock: Mutex<Option<fs::File>>,
}

fn valid_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 128 {
        return false;
    }
    let mut previous_separator = true;
    for byte in id.bytes() {
        let separator = byte == b'.' || byte == b'-';
        if !(byte.is_ascii_lowercase() || byte.is_ascii_digit() || separator)
            || (separator && previous_separator)
        {
            return false;
        }
        previous_separator = separator;
    }
    !previous_separator
}

fn filename(id: &str) -> Result<String, String> {
    if !valid_id(id) {
        return Err("The plugin ID is invalid.".into());
    }
    Ok(format!("{}.json", id.bytes().map(|byte| format!("{byte:02x}")).collect::<String>()))
}

fn storage_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    Ok(crate::profiles::data_dir(app)?.join("plugin-storage").join(filename(id)?))
}

fn storage_path_for_profile(app: &AppHandle, id: &str, profile: &str) -> Result<PathBuf, String> {
    if profile != "default" && !uuid::Uuid::parse_str(profile).is_ok_and(|id| id.to_string() == profile) {
        return Err("The plugin profile ID is invalid.".into());
    }
    let base = app.path().app_data_dir().map_err(|error| error.to_string())?;
    Ok(crate::profiles::scoped(base, profile).join("plugin-storage").join(filename(id)?))
}

fn read_storage(path: &Path) -> Result<Map<String, Value>, String> {
    match fs::read(path) {
        Ok(bytes) if bytes.len() <= STORAGE_LIMIT => {
            serde_json::from_slice(&bytes).map_err(|error| format!("Could not read plugin storage: {error}"))
        }
        Ok(_) => Err("Plugin storage is too large.".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(format!("Could not read plugin storage: {error}")),
    }
}

fn write_storage(path: &Path, values: &Map<String, Value>) -> Result<(), String> {
    let bytes = serde_json::to_vec(values).map_err(|error| error.to_string())?;
    if bytes.len() > STORAGE_LIMIT {
        return Err("Plugin storage is too large.".into());
    }
    let parent = path.parent().ok_or("Invalid plugin storage path.")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|error| error.to_string())?;
    file.write_all(&bytes).and_then(|_| file.as_file().sync_all()).map_err(|error| error.to_string())?;
    file.persist(path).map_err(|error| format!("Could not save plugin storage: {error}"))?;
    #[cfg(unix)]
    fs::File::open(parent).and_then(|dir| dir.sync_all())
        .map_err(|error| format!("Could not finish saving plugin storage: {error}"))?;
    Ok(())
}

fn storage_key(key: &str) -> Result<(), String> {
    if key.len() > 256 { Err("The plugin storage key is too long.".into()) } else { Ok(()) }
}

#[tauri::command]
pub(crate) fn plugin_storage_get(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String, key: String) -> Result<Value, String> {
    storage_key(&key)?;
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    Ok(read_storage(&storage_path(&app, &id)?)?.get(&key).cloned().unwrap_or(Value::Null))
}

#[tauri::command]
pub(crate) fn plugin_storage_set(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String, key: String, value: Value) -> Result<(), String> {
    storage_key(&key)?;
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    let path = storage_path(&app, &id)?;
    let mut values = read_storage(&path)?;
    values.insert(key, value);
    write_storage(&path, &values)
}

#[tauri::command]
pub(crate) fn plugin_storage_delete(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String, key: String) -> Result<(), String> {
    storage_key(&key)?;
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    let path = storage_path(&app, &id)?;
    let mut values = read_storage(&path)?;
    values.remove(&key);
    write_storage(&path, &values)
}

#[tauri::command]
pub(crate) fn plugin_storage_snapshot(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String) -> Result<Map<String, Value>, String> {
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    read_storage(&storage_path(&app, &id)?)
}

#[tauri::command]
pub(crate) fn plugin_storage_restore(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String, values: Map<String, Value>) -> Result<(), String> {
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    write_storage(&storage_path(&app, &id)?, &values)
}

#[tauri::command]
pub(crate) fn plugin_storage_remove(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String) -> Result<(), String> {
    let name = filename(&id)?;
    let _lock = runtime.storage.lock().map_err(|error| error.to_string())?;
    let base = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let mut paths = vec![base.join("plugin-storage").join(&name)];
    if let Ok(profiles) = fs::read_dir(base.join("profiles")) {
        for profile in profiles.flatten() {
            if profile.file_type().map(|kind| kind.is_dir()).unwrap_or(false) {
                paths.push(profile.path().join("plugin-storage").join(&name));
            }
        }
    }
    for path in paths {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Could not remove plugin data: {error}")),
        }
    }
    Ok(())
}

fn marker_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::profiles::data_dir(app)?.join("plugin-startup"))
}

#[tauri::command]
pub(crate) fn plugin_startup_mark(app: AppHandle) -> Result<u32, String> {
    let path = marker_path(&app)?;
    let count = fs::read_to_string(&path).ok().and_then(|text| text.parse::<u32>().ok()).unwrap_or(0);
    let parent = path.parent().ok_or("Invalid startup marker path.")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let mut file = fs::File::create(path).map_err(|error| error.to_string())?;
    write!(file, "{}", count.saturating_add(1)).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())?;
    Ok(count)
}

#[tauri::command]
pub(crate) fn plugin_startup_clear(app: AppHandle) -> Result<(), String> {
    match fs::remove_file(marker_path(&app)?) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub(crate) async fn plugin_download(url: String, limit: usize) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || download(&url, limit))
        .await.map_err(|error| format!("The plugin download stopped unexpectedly: {error}"))?
}

fn download(url: &str, limit: usize) -> Result<tauri::ipc::Response, String> {
    if limit == 0 || limit > 64 * 1024 * 1024 { return Err("The download limit is invalid.".into()); }
    let url = reqwest::Url::parse(url).map_err(|_| "The download URL is invalid.")?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("Plugin downloads require an HTTPS URL.".into());
    }
    let client = crate::source::client_builder()
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 8 || attempt.url().scheme() != "https"
                || !attempt.url().username().is_empty() || attempt.url().password().is_some()
            {
                attempt.error("Plugin downloads only permit HTTPS redirects.")
            } else {
                attempt.follow()
            }
        }))
        .build().map_err(|error| error.to_string())?;
    let response = client.get(url).send().and_then(|response| response.error_for_status())
        .map_err(|error| format!("Could not download the plugin: {error}"))?;
    if response.content_length().is_some_and(|size| size > limit as u64) {
        return Err("The download is too large.".into());
    }
    let mut bytes = Vec::new();
    response.take(limit as u64 + 1).read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read the plugin download: {error}"))?;
    if bytes.len() > limit { return Err("The download is too large.".into()); }
    Ok(tauri::ipc::Response::new(bytes))
}

fn settle(value: JsValue, context: &mut Context) -> Result<JsValue, String> {
    let Some(object) = value.as_object() else { return Ok(value) };
    let Ok(promise) = JsPromise::from_object(object.clone()) else { return Ok(value) };
    context.run_jobs();
    match promise.state() {
        PromiseState::Fulfilled(value) => Ok(value),
        PromiseState::Rejected(error) => Err(error.display().to_string()),
        PromiseState::Pending => Err("The plugin returned a promise that did not settle.".into()),
    }
}

fn load_storage(context: &mut Context, path: &Path, storage: &Mutex<()>) -> Result<(), String> {
    let values = {
        let _lock = storage.lock().map_err(|error| error.to_string())?;
        read_storage(path)?
    };
    let json = serde_json::to_string(&values).map_err(|error| error.to_string())?;
    let quoted = serde_json::to_string(&json).map_err(|error| error.to_string())?;
    let script = format!("globalThis.__waveStorage = Object.assign(Object.create(null), JSON.parse({quoted})); globalThis.__waveChanges = [];");
    context.eval(Source::from_bytes(&script)).map_err(|error| error.to_string())?;
    Ok(())
}

fn save_changes(context: &mut Context, path: &Path, storage: &Mutex<()>, active: &AtomicBool) -> Result<(), String> {
    let changes = context.eval(Source::from_bytes("JSON.stringify(globalThis.__waveChanges)"))
        .map_err(|error| error.to_string())?
        .to_string(context).map_err(|error| error.to_string())?.to_std_string_escaped();
    let changes: Vec<Vec<Value>> = serde_json::from_str(&changes).map_err(|error| error.to_string())?;
    apply_changes(changes, path, storage, active)
}

fn storage_snapshot(path: &Path, storage: &Mutex<()>) -> Result<Map<String, Value>, String> {
    let _lock = storage.lock().map_err(|error| error.to_string())?;
    read_storage(path)
}

fn apply_changes(changes: Vec<Vec<Value>>, path: &Path, storage: &Mutex<()>, active: &AtomicBool) -> Result<(), String> {
    let _lock = storage.lock().map_err(|error| error.to_string())?;
    if !active.load(Ordering::Acquire) { return Err("The plugin backend was stopped.".into()); }
    if changes.is_empty() { return Ok(()); }
    let mut values = read_storage(path)?;
    for change in changes {
        let key = change.get(1).and_then(Value::as_str).ok_or("Invalid plugin storage key.")?;
        storage_key(key)?;
        match change.first().and_then(Value::as_str) {
            Some("set") => { values.insert(key.into(), change.get(2).cloned().ok_or("Invalid plugin storage value.")?); }
            Some("delete") => { values.remove(key); }
            _ => return Err("Invalid plugin storage operation.".into()),
        }
    }
    write_storage(path, &values)
}

fn start_engine(source: &str, settings: Map<String, Value>, path: &Path, storage: &Mutex<()>, active: &AtomicBool) -> Result<Context, String> {
    let mut context = Context::default();
    context.runtime_limits_mut().set_loop_iteration_limit(1_000_000);
    context.runtime_limits_mut().set_recursion_limit(256);
    context.eval(Source::from_bytes(BOOTSTRAP)).map_err(|error| error.to_string())?;
    let values = JsValue::from_json(&Value::Object(settings), &mut context).map_err(|error| error.to_string())?;
    context.global_object().set(js_string!("__waveSettings"), values, true, &mut context).map_err(|error| error.to_string())?;
    context.eval(Source::from_bytes("__waveSettings = Object.assign(Object.create(null), __waveSettings)"))
        .map_err(|error| error.to_string())?;
    load_storage(&mut context, path, storage)?;
    let module = Module::parse(Source::from_bytes(source), None, &mut context).map_err(|error| error.to_string())?;
    let promise = module.load_link_evaluate(&mut context);
    context.run_jobs();
    match promise.state() {
        PromiseState::Fulfilled(_) => {}
        PromiseState::Rejected(error) => return Err(error.display().to_string()),
        PromiseState::Pending => return Err("The plugin module did not finish loading.".into()),
    }
    let activate = module.namespace(&mut context).get(js_string!("activate"), &mut context)
        .map_err(|error| error.to_string())?;
    let function = activate.as_callable().ok_or("The backend entry must export activate(api).")?;
    let api = context.global_object().get(js_string!("__waveApi"), &mut context).map_err(|error| error.to_string())?;
    let result = function.call(&JsValue::undefined(), &[api], &mut context).map_err(|error| error.to_string())?;
    let cleanup = settle(result, &mut context)?;
    context.global_object().set(js_string!("__waveCleanup"), cleanup, true, &mut context).map_err(|error| error.to_string())?;
    save_changes(&mut context, path, storage, active)?;
    Ok(context)
}

fn dispatch(context: &mut Context, path: &Path, storage: &Mutex<()>, active: &AtomicBool, kind: &str, name: &str, payload: Value) -> Result<Value, String> {
    if !active.load(Ordering::Acquire) { return Err("The plugin backend was stopped.".into()); }
    load_storage(context, path, storage)?;
    let function = context.global_object().get(js_string!("__waveDispatch"), context).map_err(|error| error.to_string())?;
    let function = function.as_callable().ok_or("The plugin dispatcher is unavailable.")?;
    let payload = JsValue::from_json(&payload, context).map_err(|error| error.to_string())?;
    let result = function.call(&JsValue::undefined(), &[JsValue::from(js_string!(kind)), JsValue::from(js_string!(name)), payload], context)
        .map_err(|error| error.to_string())?;
    let result = settle(result, context)?;
    let result = if result.is_undefined() { Value::Null } else { result.to_json(context).map_err(|error| error.to_string())? };
    save_changes(context, path, storage, active)?;
    Ok(result)
}

enum Backend {
    JavaScript(Context),
    Script(plugin_languages::Engine),
}

fn worker(language: String, source: String, settings: Map<String, Value>, path: PathBuf, storage: Arc<Mutex<()>>, active: Arc<AtomicBool>, receiver: mpsc::Receiver<Request>, ready: Reply) {
    let start = if language == "javascript" {
        start_engine(&source, settings, &path, &storage, &active).map(Backend::JavaScript)
    } else {
        storage_snapshot(&path, &storage).and_then(|values| {
            let (engine, changes) = plugin_languages::Engine::start(&language, &source, settings, values, active.clone())?;
            apply_changes(changes, &path, &storage, &active)?;
            Ok(Backend::Script(engine))
        })
    };
    let mut backend = match start {
        Ok(context) => { let _ = ready.send(Ok(Value::Null)); context }
        Err(error) => { let _ = ready.send(Err(error)); return; }
    };
    while let Ok(request) = receiver.recv() {
        match request {
            Request::Dispatch { kind, name, payload, reply } => {
                let result = match &mut backend {
                    Backend::JavaScript(context) => dispatch(context, &path, &storage, &active, kind, &name, payload),
                    Backend::Script(engine) => {
                        if !active.load(Ordering::Acquire) {
                            Err("The plugin backend was stopped.".into())
                        } else {
                            storage_snapshot(&path, &storage).and_then(|values| {
                                let (result, changes) = engine.dispatch(kind, &name, payload, values)?;
                                apply_changes(changes, &path, &storage, &active)?;
                                Ok(result)
                            })
                        }
                    }
                };
                if let Some(reply) = reply { let _ = reply.send(result); }
            }
            Request::Stop(reply) => {
                if !active.load(Ordering::Acquire) {
                    let _ = reply.send(Ok(Value::Null));
                    break;
                }
                let result = match &mut backend {
                    Backend::JavaScript(context) => load_storage(context, &path, &storage).and_then(|()| {
                        let value = context.eval(Source::from_bytes("typeof __waveCleanup === 'function' ? __waveCleanup() : null"))
                            .map_err(|error| error.to_string())?;
                        settle(value, context)?;
                        save_changes(context, &path, &storage, &active)?;
                        Ok(Value::Null)
                    }),
                    Backend::Script(engine) => storage_snapshot(&path, &storage).and_then(|values| {
                        let changes = engine.stop(values)?;
                        apply_changes(changes, &path, &storage, &active)?;
                        Ok(Value::Null)
                    }),
                };
                let _ = reply.send(result);
                break;
            }
        }
    }
}

#[tauri::command(async)]
pub(crate) fn plugin_start(app: AppHandle, runtime: State<'_, PluginRuntime>, id: String, source: String, settings: Map<String, Value>, language: Option<String>) -> Result<(), String> {
    let held = runtime.host_lock.lock().map_err(|error| error.to_string())?;
    if held.is_none() { return Err("The plugin host is not active.".into()); }
    if source.len() > SOURCE_LIMIT { return Err("The backend entry is too large.".into()); }
    let language = language.unwrap_or_else(|| "javascript".into());
    if !["javascript", "lua", "python"].contains(&language.as_str()) {
        return Err("The plugin backend language is not supported.".into());
    }
    let path = storage_path(&app, &id)?;
    let (sender, receiver) = mpsc::sync_channel(16);
    let (ready, result) = mpsc::channel();
    let storage = runtime.storage.clone();
    let active = Arc::new(AtomicBool::new(true));
    let thread_active = active.clone();
    let thread_storage = storage.clone();
    let mut workers = runtime.workers.lock().map_err(|error| error.to_string())?;
    if workers.contains_key(&id) { return Err("The plugin backend is already running.".into()); }
    std::thread::Builder::new().name(format!("plugin-{id}"))
        .spawn(move || worker(language, source, settings, path, thread_storage, thread_active, receiver, ready)).map_err(|error| error.to_string())?;
    let entry = Worker { sender, active, storage };
    match result.recv_timeout(TIMEOUT) {
        Ok(Ok(_)) => {}
        Ok(Err(error)) => return Err(error),
        Err(_) => {
            entry.cancel();
            workers.insert(id, entry);
            return Err("The plugin backend did not start in time.".into());
        }
    }
    workers.insert(id, entry);
    Ok(())
}

#[tauri::command(async)]
pub(crate) fn plugin_stop(runtime: State<'_, PluginRuntime>, id: String) -> Result<(), String> {
    let mut workers = runtime.workers.lock().map_err(|error| error.to_string())?;
    let Some(worker) = workers.get(&id).cloned() else { return Ok(()) };
    let (reply, result) = mpsc::channel();
    match worker.sender.try_send(Request::Stop(reply)) {
        Ok(()) => {}
        Err(mpsc::TrySendError::Disconnected(_)) => { workers.remove(&id); return Ok(()); }
        Err(mpsc::TrySendError::Full(_)) => { worker.cancel(); return Err("The plugin backend is busy.".into()); }
    }
    drop(workers);
    match result.recv_timeout(TIMEOUT) {
        Ok(result) => {
            result?;
            runtime.workers.lock().map_err(|error| error.to_string())?.remove(&id);
        }
        Err(_) => {
            worker.cancel();
            return Err("The plugin backend did not stop in time.".into());
        }
    }
    Ok(())
}

fn request(worker: &Worker, kind: &'static str, name: &str, payload: Value, timeout: Duration) -> Result<Value, String> {
    let (reply, result) = mpsc::channel();
    worker.sender.try_send(Request::Dispatch { kind, name: name.to_string(), payload, reply: Some(reply) })
        .map_err(|_| "The plugin backend is busy or unavailable.".to_string())?;
    match result.recv_timeout(timeout) {
        Ok(result) => result,
        Err(_) => { worker.cancel(); Err("The plugin backend timed out.".into()) }
    }
}

#[tauri::command(async)]
pub(crate) fn plugin_call(runtime: State<'_, PluginRuntime>, id: String, command: String, payload: Value) -> Result<Value, String> {
    let worker = runtime.workers.lock().map_err(|error| error.to_string())?.get(&id).cloned()
        .ok_or("The plugin backend is not running.")?;
    request(&worker, "command", &command, payload, TIMEOUT)
}

#[tauri::command(async)]
pub(crate) fn plugin_setting_change(runtime: State<'_, PluginRuntime>, id: String, key: String, value: Value) -> Result<(), String> {
    let worker = runtime.workers.lock().map_err(|error| error.to_string())?.get(&id).cloned()
        .ok_or("The plugin backend is not running.")?;
    request(&worker, "setting", "settings", serde_json::json!({ "key": key, "value": value }), TIMEOUT)?;
    Ok(())
}

#[tauri::command]
pub(crate) fn plugin_event(runtime: State<'_, PluginRuntime>, event: String, payload: Value) {
    if let Ok(workers) = runtime.workers.lock() {
        for worker in workers.values() {
            let _ = worker.sender.try_send(Request::Dispatch {
                kind: "event", name: event.clone(), payload: payload.clone(), reply: None,
            });
        }
    }
}

pub(crate) fn hook(runtime: &PluginRuntime, name: &str, payload: Value) -> Option<Value> {
    let workers: Vec<Worker> = runtime.workers.lock().ok()?.values().cloned().collect();
    let deadline = Instant::now() + TIMEOUT;
    for worker in workers {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() { break; }
        if let Ok(value) = request(&worker, "hook", name, payload.clone(), remaining) {
            if name == "lyrics" {
                if value.as_str().is_some_and(|text| !text.trim().is_empty()) { return Some(value); }
            } else if !value.is_null() { return Some(value); }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn backend_commands_hooks_and_storage_work() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("storage.json");
        let storage = Mutex::new(());
        let active = AtomicBool::new(true);
        let mut context = start_engine(r#"
            export function activate(api) {
                api.registerCommand("save", async ({key, value}) => {
                    api.storage.set(key, value);
                    return api.storage.get(key);
                });
                api.registerHook("lyrics", ({trackId}) => api.storage.get(trackId));
            }
        "#, Map::new(), &path, &storage, &active).unwrap();
        assert_eq!(dispatch(&mut context, &path, &storage, &active, "command", "save", json!({"key":"song","value":"words"})).unwrap(), json!("words"));
        assert_eq!(dispatch(&mut context, &path, &storage, &active, "hook", "lyrics", json!({"trackId":"song"})).unwrap(), json!("words"));
        assert_eq!(read_storage(&path).unwrap().get("song"), Some(&json!("words")));
    }

    #[test]
    fn backend_settings_are_available_at_start_and_change_per_plugin() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("storage.json");
        let storage = Mutex::new(());
        let active = AtomicBool::new(true);
        let source = r#"
            export function activate(api) {
                api.registerCommand("read", () => api.settings.get("greeting"));
                api.on("settings", ({key, value}) => api.storage.set(key, value));
            }
        "#;
        let settings = json!({"greeting": "hello"}).as_object().unwrap().clone();
        let mut first = start_engine(source, settings.clone(), &path, &storage, &active).unwrap();
        let mut second = start_engine(source, settings, &path, &storage, &active).unwrap();
        assert_eq!(dispatch(&mut first, &path, &storage, &active, "command", "read", Value::Null).unwrap(), json!("hello"));
        dispatch(&mut first, &path, &storage, &active, "setting", "settings", json!({"key": "greeting", "value": "hi"})).unwrap();
        assert_eq!(dispatch(&mut first, &path, &storage, &active, "command", "read", Value::Null).unwrap(), json!("hi"));
        assert_eq!(dispatch(&mut second, &path, &storage, &active, "command", "read", Value::Null).unwrap(), json!("hello"));
        assert_eq!(read_storage(&path).unwrap().get("greeting"), Some(&json!("hi")));
    }

    #[test]
    fn lua_and_python_backends_share_the_plugin_lifecycle() {
        let fixtures = [
            ("lua", r#"
                return { activate = function(api)
                    api.storage.set("initial", api.settings.get("greeting"))
                    api.registerCommand("save", function(payload)
                        api.storage.set(payload.key, payload.value)
                        return api.storage.get(payload.key)
                    end)
                    api.on("settings", function(payload) api.storage.set("changed", payload.value) end)
                    api.on("player", function(payload) api.storage.set("playing", payload.playing) end)
                    api.registerHook("lyrics", function(payload) return api.storage.get(payload.trackId) end)
                    return function() api.storage.set("cleaned", true) end
                end }
            "#),
            ("python", r#"
def activate(api):
    api.storage.set("initial", api.settings.get("greeting"))
    def save(payload):
        api.storage.set(payload["key"], payload["value"])
        return api.storage.get(payload["key"])
    def setting(payload):
        api.storage.set("changed", payload["value"])
    def player(payload):
        api.storage.set("playing", payload["playing"])
    def lyrics(payload):
        return api.storage.get(payload["trackId"])
    def cleanup():
        api.storage.set("cleaned", True)
    api.registerCommand("save", save)
    api.on("settings", setting)
    api.on("player", player)
    api.registerHook("lyrics", lyrics)
    return cleanup
            "#),
        ];
        for (language, source) in fixtures {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("storage.json");
            let storage = Arc::new(Mutex::new(()));
            let active = Arc::new(AtomicBool::new(true));
            let (sender, receiver) = mpsc::sync_channel(16);
            let (ready, started) = mpsc::channel();
            let thread_path = path.clone();
            let thread_storage = storage.clone();
            let thread_active = active.clone();
            let handle = std::thread::spawn(move || worker(
                language.into(), source.into(), json!({"greeting": "hello"}).as_object().unwrap().clone(),
                thread_path, thread_storage, thread_active, receiver, ready,
            ));
            started.recv_timeout(Duration::from_secs(10)).unwrap().unwrap_or_else(|error| panic!("{language}: {error}"));
            let worker = Worker { sender, active, storage };
            assert_eq!(read_storage(&path).unwrap().get("initial"), Some(&json!("hello")), "{language}");
            let saved = json!({"text": "words", "list": [1, null, false], "empty": {}});
            assert_eq!(request(&worker, "command", "save", json!({"key": "song", "value": saved}), TIMEOUT).unwrap(), saved, "{language}");
            assert_eq!(request(&worker, "hook", "lyrics", json!({"trackId": "missing"}), TIMEOUT).unwrap(), Value::Null, "{language}");
            request(&worker, "setting", "settings", json!({"key": "greeting", "value": "hi"}), TIMEOUT).unwrap();
            request(&worker, "event", "player", json!({"playing": true}), TIMEOUT).unwrap();
            let values = read_storage(&path).unwrap();
            assert_eq!(values.get("song"), Some(&saved), "{language}");
            assert_eq!(values.get("changed"), Some(&json!("hi")), "{language}");
            assert_eq!(values.get("playing"), Some(&json!(true)), "{language}");
            let (reply, stopped) = mpsc::channel();
            worker.sender.send(Request::Stop(reply)).unwrap();
            stopped.recv_timeout(TIMEOUT).unwrap().unwrap();
            handle.join().unwrap();
            assert_eq!(read_storage(&path).unwrap().get("cleaned"), Some(&json!(true)), "{language}");
        }
    }

    #[test]
    fn plugin_ids_are_restricted() {
        assert!(valid_id("wave.notes-2"));
        for id in ["", "../escape", ".notes", "wave..notes", "Wave", "notes-", "foo_bar"] {
            assert!(!valid_id(id));
        }
    }
}
