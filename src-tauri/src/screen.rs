use std::sync::atomic::{AtomicU8, Ordering};

#[cfg(target_os = "linux")]
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(target_os = "linux")]
use zbus::blocking::{Connection, Proxy};

const UNOBSERVED: u8 = 0;
const VISIBLE: u8 = 1;
const BLANKED: u8 = 2;

#[derive(Default)]
pub(crate) struct ScreenBlanked {
    blanked: AtomicU8,
    watcher: AtomicU8,
}

impl ScreenBlanked {
    pub(crate) fn diagnostics(&self) -> serde_json::Value {
        let watcher = match self.watcher.load(Ordering::Acquire) {
            1 => "watching",
            2 => "unavailable",
            3 => "ended",
            _ => "starting",
        };
        let blanked = self.blanked.load(Ordering::Acquire);
        serde_json::json!({
            "watcher": watcher,
            "observed": blanked != UNOBSERVED,
            "blanked": blanked == BLANKED,
        })
    }

    fn update(&self, active: Option<bool>) -> bool {
        let next = match active {
            None => UNOBSERVED,
            Some(false) => VISIBLE,
            Some(true) => BLANKED,
        };
        (self.blanked.swap(next, Ordering::AcqRel) == BLANKED) != active.unwrap_or(false)
    }
}

#[cfg(target_os = "linux")]
#[tauri::command]
pub fn screen_blanked(state: State<'_, ScreenBlanked>) -> bool {
    state.blanked.load(Ordering::Acquire) == BLANKED
}

#[cfg(target_os = "linux")]
pub fn start(app: &AppHandle) {
    app.manage(ScreenBlanked::default());
    let app = app.clone();
    std::thread::Builder::new()
        .name("wave-screen".into())
        .spawn(move || {
            let result = watch(&app);
            let state = app.state::<ScreenBlanked>();
            state
                .watcher
                .store(if result.is_err() { 2 } else { 3 }, Ordering::Release);
            update(&app, None);
        })
        .expect("could not start the screen watcher");
}

#[cfg(target_os = "linux")]
fn watch(app: &AppHandle) -> zbus::Result<()> {
    let connection = Connection::session()?;
    let proxy = Proxy::new(
        &connection,
        "org.gnome.ScreenSaver",
        "/org/gnome/ScreenSaver",
        "org.gnome.ScreenSaver",
    )?;
    let signals = proxy.receive_signal("ActiveChanged")?;
    app.state::<ScreenBlanked>()
        .watcher
        .store(1, Ordering::Release);
    if let Ok(active) = proxy.call::<_, _, bool>("GetActive", &()) {
        update(app, Some(active));
    }
    for signal in signals {
        if let Ok((active,)) = signal.body().deserialize::<(bool,)>() {
            update(app, Some(active));
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn update(app: &AppHandle, active: Option<bool>) {
    let state = app.state::<ScreenBlanked>();
    let changed = state.update(active);
    if let Some(diagnostics) = app.try_state::<crate::diagnostics::Diagnostics>() {
        diagnostics.record_event(|| serde_json::json!({
            "type": "screen_state",
            "at_ms": crate::diagnostics_metrics::timestamp_ms(),
            "blanked": active,
        }));
    }
    if changed {
        let _ = app.emit("screen-blanked", active.unwrap_or(false));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn screen_state_tracks_observations_and_transitions() {
        let state = ScreenBlanked::default();
        assert_eq!(state.diagnostics()["watcher"], "starting");
        assert!(!state.diagnostics()["observed"].as_bool().unwrap());
        state.watcher.store(1, Ordering::Release);
        assert!(!state.update(Some(false)));
        assert!(state.diagnostics()["observed"].as_bool().unwrap());
        assert!(state.update(Some(true)));
        assert!(state.diagnostics()["blanked"].as_bool().unwrap());
        assert!(!state.update(Some(true)));
        state.watcher.store(2, Ordering::Release);
        assert!(state.update(None));
        assert_eq!(state.diagnostics()["watcher"], "unavailable");
        assert!(!state.diagnostics()["observed"].as_bool().unwrap());
        assert!(!state.diagnostics()["blanked"].as_bool().unwrap());
    }
}
