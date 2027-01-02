use std::cell::Cell;
use std::rc::Rc;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use mlua::{
    ChunkMode, Function, HookTriggers, Lua, LuaOptions, LuaSerdeExt, StdLib, Value as LuaValue,
    VmState,
};
use monty::MontyRepl;
use monty_types::{CompileOptions, MontyObject, PrintWriter, ResourceLimits, ResourceTracker};
use serde_json::{Map, Value};

#[cfg(test)]
#[path = "plugin_languages_tests.rs"]
mod tests;

type Changes = Vec<Vec<Value>>;

pub(super) enum Engine {
    Lua(LuaEngine),
    Python(PythonEngine),
}

impl Engine {
    pub(super) fn start(
        language: &str,
        source: &str,
        settings: Map<String, Value>,
        storage: Map<String, Value>,
        active: Arc<AtomicBool>,
    ) -> Result<(Self, Changes), String> {
        match language {
            "lua" => {
                let (engine, changes) = LuaEngine::start(source, settings, storage, active)?;
                Ok((Self::Lua(engine), changes))
            }
            "python" => {
                let (engine, changes) = PythonEngine::start(source, settings, storage)?;
                Ok((Self::Python(engine), changes))
            }
            _ => Err("The plugin backend language is not supported.".into()),
        }
    }

    pub(super) fn dispatch(
        &mut self,
        kind: &str,
        name: &str,
        payload: Value,
        storage: Map<String, Value>,
    ) -> Result<(Value, Changes), String> {
        match self {
            Self::Lua(engine) => engine.dispatch(kind, name, payload, storage),
            Self::Python(engine) => engine.dispatch(kind, name, payload, storage),
        }
    }

    pub(super) fn stop(&mut self, storage: Map<String, Value>) -> Result<Changes, String> {
        match self {
            Self::Lua(engine) => engine.stop(storage),
            Self::Python(engine) => engine.stop(storage),
        }
    }
}

pub(super) struct LuaEngine {
    lua: Lua,
    instructions: Rc<Cell<u32>>,
}

impl LuaEngine {
    fn start(
        source: &str,
        settings: Map<String, Value>,
        storage: Map<String, Value>,
        active: Arc<AtomicBool>,
    ) -> Result<(Self, Changes), String> {
        let lua = Lua::new_with(
            StdLib::TABLE | StdLib::STRING | StdLib::MATH | StdLib::UTF8,
            LuaOptions::default(),
        )
        .map_err(|error| error.to_string())?;
        lua.set_memory_limit(128 * 1024 * 1024)
            .map_err(|error| error.to_string())?;
        let instructions = Rc::new(Cell::new(0u32));
        let count = instructions.clone();
        lua.set_global_hook(
            HookTriggers::new().every_nth_instruction(1000),
            move |_, _| {
                let next = count.get().saturating_add(1000);
                count.set(next);
                if !active.load(Ordering::Acquire) || next > 1_000_000 {
                    return Err(mlua::Error::RuntimeError(
                        "The plugin backend exceeded its execution limit.".into(),
                    ));
                }
                Ok(VmState::Continue)
            },
        )
        .map_err(|error| error.to_string())?;
        let globals = lua.globals();
        for name in ["dofile", "loadfile", "load", "print"] {
            globals
                .set(name, LuaValue::Nil)
                .map_err(|error| error.to_string())?;
        }
        globals
            .set("__wave_null", lua.null())
            .map_err(|error| error.to_string())?;
        globals
            .set(
                "__wave_array",
                lua.create_function(|lua, ()| lua.to_value(&Vec::<Value>::new()))
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
        globals
            .set(
                "__wave_clone",
                lua.create_function(|lua, value: LuaValue| {
                    let value: Value = lua.from_value(value)?;
                    lua.to_value(&value)
                })
                .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
        lua.load(include_str!("plugin_lua.lua"))
            .set_mode(ChunkMode::Text)
            .exec()
            .map_err(|error| error.to_string())?;
        let load: Function = globals
            .get("__wave_load")
            .map_err(|error| error.to_string())?;
        load.call::<()>((
            lua.to_value(&settings).map_err(|error| error.to_string())?,
            lua.to_value(&storage).map_err(|error| error.to_string())?,
        ))
        .map_err(|error| error.to_string())?;
        let module: LuaValue = lua
            .load(source)
            .set_name("plugin.lua")
            .set_mode(ChunkMode::Text)
            .eval()
            .map_err(|error| error.to_string())?;
        let activate: LuaValue = match module {
            LuaValue::Table(table) => table.get("activate").map_err(|error| error.to_string())?,
            _ => globals.get("activate").map_err(|error| error.to_string())?,
        };
        let start: Function = globals
            .get("__wave_start")
            .map_err(|error| error.to_string())?;
        let changes: LuaValue = start.call(activate).map_err(|error| error.to_string())?;
        let changes = lua.from_value(changes).map_err(|error| error.to_string())?;
        drop(globals);
        Ok((Self { lua, instructions }, changes))
    }

    fn dispatch(
        &mut self,
        kind: &str,
        name: &str,
        payload: Value,
        storage: Map<String, Value>,
    ) -> Result<(Value, Changes), String> {
        self.instructions.set(0);
        let function: Function = self
            .lua
            .globals()
            .get("__wave_dispatch")
            .map_err(|error| error.to_string())?;
        let (result, changes): (LuaValue, LuaValue) = function
            .call((
                kind,
                name,
                self.lua
                    .to_value(&payload)
                    .map_err(|error| error.to_string())?,
                self.lua
                    .to_value(&storage)
                    .map_err(|error| error.to_string())?,
            ))
            .map_err(|error| error.to_string())?;
        Ok((
            self.lua
                .from_value(result)
                .map_err(|error| error.to_string())?,
            self.lua
                .from_value(changes)
                .map_err(|error| error.to_string())?,
        ))
    }

    fn stop(&mut self, storage: Map<String, Value>) -> Result<Changes, String> {
        self.instructions.set(0);
        let function: Function = self
            .lua
            .globals()
            .get("__wave_stop")
            .map_err(|error| error.to_string())?;
        let changes: LuaValue = function
            .call(
                self.lua
                    .to_value(&storage)
                    .map_err(|error| error.to_string())?,
            )
            .map_err(|error| error.to_string())?;
        self.lua
            .from_value(changes)
            .map_err(|error| error.to_string())
    }
}

pub(super) struct PythonEngine {
    repl: MontyRepl,
}

impl PythonEngine {
    fn start(
        source: &str,
        settings: Map<String, Value>,
        storage: Map<String, Value>,
    ) -> Result<(Self, Changes), String> {
        let limits = ResourceLimits::default()
            .max_feed_duration(Duration::from_millis(1500))
            .max_recursion_depth(256);
        let mut engine = Self {
            repl: MontyRepl::new(
                "plugin.py",
                ResourceTracker::new(limits),
                CompileOptions::default(),
            ),
        };
        engine
            .repl
            .feed_run(
                include_str!("plugin_python.py"),
                vec![],
                PrintWriter::Disabled,
            )
            .map_err(|error| error.to_string())?;
        engine.call(
            "_wave_load",
            vec![json_arg(&settings)?, json_arg(&storage)?],
        )?;
        engine
            .repl
            .feed_run(source, vec![], PrintWriter::Disabled)
            .map_err(|error| error.to_string())?;
        if !engine.repl.has_function("activate") {
            return Err("The backend entry must define activate(api).".into());
        }
        let changes = engine.call_json("_wave_start", vec![])?;
        Ok((engine, changes))
    }

    fn call(&mut self, name: &str, args: Vec<MontyObject>) -> Result<MontyObject, String> {
        self.repl
            .call_function(name, args, PrintWriter::Disabled)
            .map_err(|error| error.to_string())
    }

    fn call_json<T: serde::de::DeserializeOwned>(
        &mut self,
        name: &str,
        args: Vec<MontyObject>,
    ) -> Result<T, String> {
        let result = self.call(name, args)?;
        let text = String::try_from(&result).map_err(|error| error.to_string())?;
        serde_json::from_str(&text).map_err(|error| error.to_string())
    }

    fn dispatch(
        &mut self,
        kind: &str,
        name: &str,
        payload: Value,
        storage: Map<String, Value>,
    ) -> Result<(Value, Changes), String> {
        self.call_json(
            "_wave_dispatch",
            vec![
                MontyObject::string(kind),
                MontyObject::string(name),
                json_arg(&payload)?,
                json_arg(&storage)?,
            ],
        )
    }

    fn stop(&mut self, storage: Map<String, Value>) -> Result<Changes, String> {
        self.call_json("_wave_stop", vec![json_arg(&storage)?])
    }
}

fn json_arg(value: &impl serde::Serialize) -> Result<MontyObject, String> {
    Ok(MontyObject::string(
        serde_json::to_string(value).map_err(|error| error.to_string())?,
    ))
}
