# Developing Wave plugins
The complete [plugin development guide](https://github.com/190Q/Wave-Plugins/blob/main/docs/plugin-development.md), [developer template](https://github.com/190Q/Wave-Plugins/tree/main/templates/plugin), JavaScript and TypeScript starters, packaging tools and publishing instructions are in the separate [Wave-Plugins repository](https://github.com/190Q/Wave-Plugins). The template can be zipped and imported for testing, but is not listed in Wave's plugin catalogue.

## Lua and Python backends
Backend entries can also be written in Lua or Python. Set `backend` in `manifest.json` to a `.lua` or `.py` file and include it in the plugin ZIP. Existing JavaScript backend entries continue to work. Frontend entries must still be JavaScript modules; use `api.backend.call(name, payload)` to communicate with a Lua or Python backend. The separate repository's build tools currently bundle JavaScript and TypeScript, so package these backend files in the ZIP directly.

Lua entries return a table containing `activate`, or define a global `activate` function:

```lua
return {
  activate = function(api)
    api.registerCommand("greet", function(payload)
      return "Hello " .. payload.name
    end)
  end,
}
```

Python entries define an `activate` function:

```python
def activate(api):
    def greet(payload):
        return "Hello " + payload["name"]

    api.registerCommand("greet", greet)
```

Both expose `api.registerCommand`, `api.registerHook`, `api.on`, `api.settings.get`, and synchronous `api.storage.get`, `set` and `delete` as described in the main guide. Activation may return a cleanup function. Handlers and cleanup functions are synchronous, and values passed to Wave must be JSON-compatible. Lua uses `api.null` for JSON null values and `nil` for missing values; use `api.array()` for an empty JSON array.

Wave includes its own Lua 5.4 runtime and a [Monty](https://pydantic.dev/docs/monty/) Python interpreter; neither requires a system installation. Monty supports a subset of Python and its standard library, not arbitrary Python packages or native extensions. Backend code has no direct access to the host filesystem, processes or network; use a JavaScript frontend and the existing plugin API when those features are needed. Plugin code is trusted, not a security sandbox.
