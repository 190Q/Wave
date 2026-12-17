export async function prepareSimulator(page, { persistFont = false } = {}) {
  await page.addInitScript(({ persistFont }) => {
    let internals;
    let restored = false;
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      get: () => internals,
      set(value) {
        const invoke = value.invoke;
        value.invoke = async (command, args, ...rest) => {
          if (persistFont && command === "get_state" && !restored) {
            restored = true;
            const font = localStorage.getItem("test-font");
            if (font) await invoke("patch_settings", { patch: { font } });
          }
          const result = await invoke(command, args, ...rest);
          if (persistFont && command === "patch_settings" && args?.patch?.font) {
            localStorage.setItem("test-font", args.patch.font);
          }
          if (command === "scan_library" || command === "cached_library") {
            for (const track of result.changed) track.artworkPath = null;
          }
          return result;
        };
        internals = value;
      },
    });
  }, { persistFont });
}

export async function waitForModule(page, path, predicate, options) {
  const waitOptions = { polling: 100, ...options };
  await page.waitForFunction(() => typeof window.__TAURI_INTERNALS__?.invoke === "function", null, waitOptions);
  const module = await page.evaluateHandle((url) => import(url), path);
  try {
    await page.waitForFunction(predicate, module, waitOptions);
  } finally {
    await module.dispose();
  }
}

export function waitForApp(page, { timeout = 30000 } = {}) {
  return waitForModule(page, "/src/lib/state.ts", (app) =>
    app.getState().ready && !document.documentElement.classList.contains("is-starting"), { timeout });
}
