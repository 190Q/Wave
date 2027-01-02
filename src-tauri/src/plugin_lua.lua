local storage = {}
local settings = {}
local changes = __wave_array()
local commands = {}
local events = {}
local hooks = {}
local cleanup = nil

local function check_key(key)
  if type(key) ~= "string" or #key > 256 then error("Invalid storage key") end
end

local api = {
  null = __wave_null,
  array = __wave_array,
  registerCommand = function(name, handler)
    if type(name) ~= "string" or type(handler) ~= "function" then error("Invalid command") end
    commands[name] = handler
  end,
  on = function(name, handler)
    if type(name) ~= "string" or type(handler) ~= "function" then error("Invalid event") end
    events[name] = events[name] or {}
    table.insert(events[name], handler)
  end,
  registerHook = function(name, handler)
    if type(name) ~= "string" or type(handler) ~= "function" then error("Invalid hook") end
    hooks[name] = hooks[name] or {}
    table.insert(hooks[name], handler)
  end,
  settings = {
    get = function(key)
      if type(key) ~= "string" then error("Invalid setting key") end
      return settings[key]
    end,
  },
  storage = {
    get = function(key)
      check_key(key)
      return storage[key]
    end,
    set = function(key, value)
      check_key(key)
      if value == nil then error("Invalid storage value; use api.null for null") end
      local copy = __wave_clone(value)
      storage[key] = copy
      table.insert(changes, {"set", key, copy})
    end,
    delete = function(key)
      check_key(key)
      storage[key] = nil
      table.insert(changes, {"delete", key})
    end,
  },
}

function __wave_load(initial_settings, initial_storage)
  settings = initial_settings
  storage = initial_storage
  changes = __wave_array()
end

function __wave_start(activate)
  if type(activate) ~= "function" then error("The backend entry must provide activate(api)") end
  cleanup = activate(api)
  return changes
end

function __wave_dispatch(kind, name, payload, fresh_storage)
  storage = fresh_storage
  changes = __wave_array()
  if kind == "setting" then
    settings[payload.key] = payload.value
    kind, name = "event", "settings"
  end
  if kind == "command" then
    if not commands[name] then error("Plugin command not found: " .. name) end
    return commands[name](payload), changes
  end
  local handlers = (kind == "event" and events or hooks)[name] or {}
  for _, handler in ipairs(handlers) do
    local result = handler(payload)
    if kind == "hook" and result ~= nil and result ~= __wave_null then
      if name ~= "lyrics" or type(result) == "string" and result:match("%S") then
        return result, changes
      end
    end
  end
  return nil, changes
end

function __wave_stop(fresh_storage)
  storage = fresh_storage
  changes = __wave_array()
  if type(cleanup) == "function" then cleanup() end
  return changes
end
