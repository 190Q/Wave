use std::collections::HashMap;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

const POT_PLUGIN: &str = "bgutil-ytdlp-pot-provider.zip";

#[derive(Clone, Hash, PartialEq, Eq)]
struct Key {
    deno: PathBuf,
    server: PathBuf,
    plugin: PathBuf,
    version: String,
}

enum State {
    Unstarted,
    Running(Server),
    Failed(String),
}

struct Server {
    child: Child,
    base_url: String,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn reuses_a_provider_for_the_same_bundle_and_runtime() {
        let temp = tempfile::tempdir().unwrap();
        let tools = temp.path().join("tools");
        let server = tools.join("bgutil").join("server");
        let plugin = tools.join("yt-dlp-plugins");
        let deno = tools.join("deno.exe");
        fs::create_dir_all(server.join("src")).unwrap();
        fs::create_dir_all(server.join("node_modules")).unwrap();
        fs::create_dir_all(&plugin).unwrap();
        fs::write(tools.join("bgutil").join("VERSION"), "2.0.2\n").unwrap();
        fs::write(server.join("src").join("main.ts"), "").unwrap();
        fs::write(plugin.join(POT_PLUGIN), "").unwrap();
        fs::write(&deno, "").unwrap();

        let first = from_bundle(Some(&tools), Some(&deno)).unwrap();
        let second = from_bundle(Some(&tools), Some(&deno)).unwrap();

        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(first.plugin_dir(), plugin);
    }

    #[test]
    fn ignores_incomplete_provider_resources() {
        let temp = tempfile::tempdir().unwrap();
        let tools = temp.path().join("tools");
        let deno = tools.join("deno.exe");
        fs::create_dir_all(&tools).unwrap();
        fs::write(&deno, "").unwrap();

        assert!(from_bundle(Some(&tools), Some(&deno)).is_none());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn finds_the_provider_outside_the_appimage_library_directory() {
        let temp = tempfile::tempdir().unwrap();
        let usr = temp.path().join("usr");
        let tools = usr.join("lib/Wave/tools");
        let provider = usr.join("libexec/Wave/tools/bgutil");
        let server = provider.join("server");
        let plugin = tools.join("yt-dlp-plugins");
        let deno = tools.join("deno");
        fs::create_dir_all(server.join("src")).unwrap();
        fs::create_dir_all(server.join("node_modules")).unwrap();
        fs::create_dir_all(&plugin).unwrap();
        fs::write(provider.join("VERSION"), "2.0.2\n").unwrap();
        fs::write(server.join("src/main.ts"), "").unwrap();
        fs::write(plugin.join(POT_PLUGIN), "").unwrap();
        fs::write(&deno, "").unwrap();

        let found = from_bundle(Some(&tools), Some(&deno)).unwrap();
        assert_eq!(found.key.server, server);
        assert_eq!(found.plugin_dir(), plugin);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn keeps_user_library_paths_outside_the_appimage() {
        let appdir = Path::new("/tmp/.mount_wave");
        let paths =
            std::ffi::OsStr::new("/tmp/.mount_wave/usr/lib:/opt/custom/lib:/tmp/.mount_wave-other");
        assert_eq!(
            provider_library_path(appdir, paths),
            Some(std::ffi::OsString::from(
                "/opt/custom/lib:/tmp/.mount_wave-other"
            ))
        );
        assert_eq!(
            provider_library_path(appdir, std::ffi::OsStr::new("/tmp/.mount_wave/usr/lib")),
            None
        );
    }
}

pub struct Provider {
    key: Key,
    node_modules: PathBuf,
    state: Mutex<State>,
}

static PROVIDERS: OnceLock<Mutex<HashMap<Key, Weak<Provider>>>> = OnceLock::new();

#[cfg(target_os = "linux")]
fn provider_library_path(appdir: &Path, paths: &std::ffi::OsStr) -> Option<std::ffi::OsString> {
    let paths: Vec<_> = std::env::split_paths(paths)
        .filter(|path| !path.starts_with(appdir))
        .collect();
    if paths.is_empty() {
        None
    } else {
        std::env::join_paths(paths).ok()
    }
}

pub fn from_bundle(bundled: Option<&Path>, deno: Option<&Path>) -> Option<Arc<Provider>> {
    let bundled = bundled?;
    let deno = deno?;
    let provider = bundled.join("bgutil");
    #[cfg(target_os = "linux")]
    let provider = if provider.is_dir() {
        provider
    } else {
        bundled
            .parent()?
            .parent()?
            .parent()?
            .join("libexec/Wave/tools/bgutil")
    };
    let server = provider.join("server");
    let node_modules = server.join("node_modules");
    let plugin = bundled.join("yt-dlp-plugins");
    let version = std::fs::read_to_string(provider.join("VERSION")).ok()?;

    if version.trim().is_empty()
        || !deno.is_file()
        || !server.join("src").join("main.ts").is_file()
        || !node_modules.is_dir()
        || !plugin.join(POT_PLUGIN).is_file()
    {
        return None;
    }

    let key = Key {
        deno: deno.to_path_buf(),
        server,
        plugin,
        version: version.trim().to_string(),
    };
    let providers = PROVIDERS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut providers = providers.lock().ok()?;
    providers.retain(|_, provider| provider.strong_count() > 0);
    if let Some(provider) = providers.get(&key).and_then(Weak::upgrade) {
        return Some(provider);
    }

    let provider = Arc::new(Provider {
        node_modules,
        key: key.clone(),
        state: Mutex::new(State::Unstarted),
    });
    providers.insert(key, Arc::downgrade(&provider));
    Some(provider)
}

impl Provider {
    pub fn plugin_dir(&self) -> &Path {
        &self.key.plugin
    }

    pub fn base_url(&self) -> Result<String, String> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "the PO-token provider state could not be read".to_string())?;

        match &mut *state {
            State::Running(server) => match server.child.try_wait() {
                Ok(None) => return Ok(server.base_url.clone()),
                Ok(Some(_)) => {
                    *state =
                        State::Failed("the PO-token provider stopped unexpectedly".to_string());
                }
                Err(error) => {
                    *state =
                        State::Failed(format!("could not check the PO-token provider: {error}"));
                }
            },
            State::Failed(error) => return Err(error.clone()),
            State::Unstarted => {}
        }

        if let State::Failed(error) = &*state {
            return Err(error.clone());
        }

        match self.start() {
            Ok(server) => {
                let base_url = server.base_url.clone();
                *state = State::Running(server);
                Ok(base_url)
            }
            Err(error) => {
                *state = State::Failed(error.clone());
                Err(error)
            }
        }
    }

    fn start(&self) -> Result<Server, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| {
            format!("could not reserve a loopback port for the PO-token provider: {error}")
        })?;
        let port = listener
            .local_addr()
            .map_err(|error| format!("could not read the PO-token provider port: {error}"))?
            .port();
        drop(listener);

        let base_url = format!("http://127.0.0.1:{port}");
        let mut command = Command::new(&self.key.deno);
        command
            .args([
                "run",
                "--allow-env",
                "--allow-net",
                "--allow-ffi=.",
                "--allow-read=.",
                "../src/main.ts",
                "--host",
                "127.0.0.1",
                "--port",
            ])
            .arg(port.to_string())
            .current_dir(&self.node_modules)
            .env("DENO_NO_PROMPT", "1")
            .env("DENO_NO_UPDATE_CHECK", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        // AppImage desktop libraries can conflict with canvas's private libraries.
        #[cfg(target_os = "linux")]
        if let (Some(appdir), Some(paths)) = (
            std::env::var_os("APPDIR"),
            std::env::var_os("LD_LIBRARY_PATH"),
        ) {
            let appdir = Path::new(&appdir);
            if appdir.is_absolute() {
                match provider_library_path(appdir, &paths) {
                    Some(paths) => {
                        command.env("LD_LIBRARY_PATH", paths);
                    }
                    None => {
                        command.env_remove("LD_LIBRARY_PATH");
                    }
                }
            }
        }
        crate::tools::hide_console(&mut command);

        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(500))
            .build()
            .map_err(|error| format!("could not check the PO-token provider: {error}"))?;
        let mut child = command
            .spawn()
            .map_err(|error| format!("could not start the PO-token provider with Deno: {error}"))?;
        let deadline = Instant::now() + Duration::from_secs(12);
        let ready = loop {
            match child.try_wait() {
                Ok(Some(status)) => {
                    break Err(format!(
                        "the PO-token provider exited during startup ({status})"
                    ));
                }
                Err(error) => {
                    break Err(format!(
                        "could not check the PO-token provider process: {error}"
                    ));
                }
                Ok(None) => {}
            }

            if let Ok(response) = client.get(format!("{base_url}/ping")).send() {
                if response.status().is_success() {
                    let version = response
                        .json::<Value>()
                        .ok()
                        .and_then(|body| body["version"].as_str().map(str::to_string));
                    if version.as_deref() == Some(self.key.version.as_str()) {
                        break Ok(());
                    }
                    break Err(
                        "the PO-token provider server version does not match its plugin"
                            .to_string(),
                    );
                }
            }

            if Instant::now() >= deadline {
                break Err("the PO-token provider did not become ready".to_string());
            }
            thread::sleep(Duration::from_millis(100));
        };

        if let Err(error) = ready {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }

        Ok(Server { child, base_url })
    }
}
