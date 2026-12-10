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
