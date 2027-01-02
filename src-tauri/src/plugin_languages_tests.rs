use std::sync::{Arc, atomic::AtomicBool};

use serde_json::{Map, Value, json};

use super::Engine;

fn apply(storage: &mut Map<String, Value>, changes: Vec<Vec<Value>>) {
    for change in changes {
        let key = change[1].as_str().unwrap().to_owned();
        if change[0] == "set" {
            storage.insert(key, change[2].clone());
        } else {
            storage.remove(&key);
        }
    }
}

#[test]
fn language_adapters_handle_commands_events_hooks_and_cleanup() {
    let fixtures = [
        (
            "lua",
            r#"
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
        "#,
        ),
        (
            "python",
            r#"
class Plugin:
    def __init__(self, api):
        self.api = api
    def cleanup(self):
        self.api.storage.set("cleaned", True)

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
    api.registerCommand("save", save)
    api.on("settings", setting)
    api.on("player", player)
    api.registerHook("lyrics", lyrics)
    return Plugin(api).cleanup
        "#,
        ),
    ];
    for (language, source) in fixtures {
        let mut storage = Map::new();
        let settings = json!({"greeting": "hello"}).as_object().unwrap().clone();
        let (mut engine, changes) = Engine::start(
            language,
            source,
            settings,
            storage.clone(),
            Arc::new(AtomicBool::new(true)),
        )
        .unwrap_or_else(|error| panic!("{language}: {error}"));
        apply(&mut storage, changes);
        assert_eq!(storage.get("initial"), Some(&json!("hello")), "{language}");

        let saved = json!({"text": "words", "list": [1, null, false], "empty": {}});
        let (result, changes) = engine
            .dispatch(
                "command",
                "save",
                json!({"key": "song", "value": saved}),
                storage.clone(),
            )
            .unwrap_or_else(|error| panic!("{language}: {error}"));
        assert_eq!(result, saved, "{language}");
        apply(&mut storage, changes);
        let (result, _) = engine
            .dispatch(
                "hook",
                "lyrics",
                json!({"trackId": "missing"}),
                storage.clone(),
            )
            .unwrap();
        assert_eq!(result, Value::Null, "{language}");
        let (_, changes) = engine
            .dispatch(
                "setting",
                "settings",
                json!({"key": "greeting", "value": "hi"}),
                storage.clone(),
            )
            .unwrap();
        apply(&mut storage, changes);
        let (_, changes) = engine
            .dispatch("event", "player", json!({"playing": true}), storage.clone())
            .unwrap();
        apply(&mut storage, changes);
        assert_eq!(storage.get("song"), Some(&saved), "{language}");
        assert_eq!(storage.get("changed"), Some(&json!("hi")), "{language}");
        assert_eq!(storage.get("playing"), Some(&json!(true)), "{language}");
        let changes = engine.stop(storage.clone()).unwrap();
        apply(&mut storage, changes);
        assert_eq!(storage.get("cleaned"), Some(&json!(true)), "{language}");
    }
}

#[test]
fn language_adapters_accept_empty_changes_and_json_values() {
    for (language, source) in [
        (
            "lua",
            r#"
            return { activate = function(api)
                api.registerCommand("values", function()
                    return {array = api.array(), object = {}, null = api.null}
                end)
                return true
            end }
        "#,
        ),
        (
            "python",
            r#"
def activate(api):
    def values(payload):
        return {"array": [], "object": {}, "null": None}
    api.registerCommand("values", values)
    return True
        "#,
        ),
    ] {
        let (mut engine, changes) = Engine::start(
            language,
            source,
            Map::new(),
            Map::new(),
            Arc::new(AtomicBool::new(true)),
        )
        .unwrap_or_else(|error| panic!("{language}: {error}"));
        assert!(changes.is_empty(), "{language}");
        let (result, changes) = engine
            .dispatch("command", "values", Value::Null, Map::new())
            .unwrap_or_else(|error| panic!("{language}: {error}"));
        assert_eq!(
            result,
            json!({"array": [], "object": {}, "null": null}),
            "{language}"
        );
        assert!(changes.is_empty(), "{language}");
        assert!(engine.stop(Map::new()).unwrap().is_empty(), "{language}");
    }
}

#[test]
fn language_adapters_stop_infinite_loops() {
    for (language, source) in [
        ("lua", "while true do end"),
        ("python", "while True:\n    pass"),
    ] {
        let result = Engine::start(
            language,
            source,
            Map::new(),
            Map::new(),
            Arc::new(AtomicBool::new(true)),
        );
        assert!(result.is_err(), "{language} should stop an infinite loop");
    }
}
