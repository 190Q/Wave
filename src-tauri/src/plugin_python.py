import json as _wave_json

_wave_storage = {}
_wave_settings = {}
_wave_changes = []
_wave_commands = {}
_wave_events = {}
_wave_hooks = {}
_wave_cleanup = None


class _WaveStorage:
    def get(self, key):
        if not isinstance(key, str) or len(key) > 256:
            raise ValueError("Invalid storage key")
        return _wave_storage.get(key)

    def set(self, key, value):
        if not isinstance(key, str) or len(key) > 256:
            raise ValueError("Invalid storage key")
        value = _wave_json.loads(_wave_json.dumps(value, allow_nan=False))
        _wave_storage[key] = value
        _wave_changes.append(["set", key, value])

    def delete(self, key):
        if not isinstance(key, str) or len(key) > 256:
            raise ValueError("Invalid storage key")
        _wave_storage.pop(key, None)
        _wave_changes.append(["delete", key])


class _WaveSettings:
    def get(self, key):
        if not isinstance(key, str):
            raise ValueError("Invalid setting key")
        return _wave_settings.get(key)


class _WaveApi:
    def __init__(self):
        self.storage = _WaveStorage()
        self.settings = _WaveSettings()

    def registerCommand(self, name, handler):
        if not isinstance(name, str):
            raise ValueError("Invalid command")
        _wave_commands[name] = handler

    def on(self, name, handler):
        if not isinstance(name, str):
            raise ValueError("Invalid event")
        _wave_events.setdefault(name, []).append(handler)

    def registerHook(self, name, handler):
        if not isinstance(name, str):
            raise ValueError("Invalid hook")
        _wave_hooks.setdefault(name, []).append(handler)


_wave_api = _WaveApi()


def _wave_load(settings, storage):
    global _wave_settings, _wave_storage, _wave_changes
    _wave_settings = _wave_json.loads(settings)
    _wave_storage = _wave_json.loads(storage)
    _wave_changes = []


def _wave_reload_storage(storage):
    global _wave_storage, _wave_changes
    _wave_storage = _wave_json.loads(storage)
    _wave_changes = []


def _wave_start():
    global _wave_cleanup
    _wave_cleanup = activate(_wave_api)
    return _wave_json.dumps(_wave_changes, allow_nan=False)


def _wave_dispatch(kind, name, payload, storage):
    _wave_reload_storage(storage)
    payload = _wave_json.loads(payload)
    if kind == "setting":
        _wave_settings[payload["key"]] = payload["value"]
        kind = "event"
        name = "settings"
    result = None
    if kind == "command":
        handler = _wave_commands.get(name)
        if handler is None:
            raise ValueError("Plugin command not found: " + name)
        result = handler(payload)
    else:
        handlers = (_wave_events if kind == "event" else _wave_hooks).get(name, [])
        for handler in handlers:
            value = handler(payload)
            if kind == "hook" and value is not None:
                if name != "lyrics" or isinstance(value, str) and value.strip():
                    result = value
                    break
    return _wave_json.dumps([result, _wave_changes], allow_nan=False)


def _wave_stop(storage):
    _wave_reload_storage(storage)
    if isinstance(_wave_cleanup, type(_wave_start)):
        _wave_cleanup()
    return _wave_json.dumps(_wave_changes, allow_nan=False)
