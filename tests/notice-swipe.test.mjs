import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "notice-device-mock",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer?.endsWith("/src/ui/swipe-dismiss.ts") && source === "../lib/device") {
        return "\0notice-device";
      }
    },
    load(id) {
      if (id === "\0notice-device") return "export const device = () => globalThis.__noticeDevice;";
    },
  }],
});
after(() => vite.close());

const { listenForSwipeUp } = await vite.ssrLoadModule("/src/ui/swipe-dismiss.ts");

class Element {
  listeners = new Map();
  classList = {
    classes: new Set(),
    toggle(name, enabled) {
      if (enabled) this.classes.add(name);
      else this.classes.delete(name);
    },
    contains(name) { return this.classes.has(name); },
  };
  hidden = false;
  textContent = "";
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  setAttribute() {}
  addEventListener(type, callback) { this.listeners.set(type, callback); }
  dispatch(type, event) { this.listeners.get(type)?.(event); }
}

function swipe(element, endX = 50, endY = 40) {
  const start = { identifier: 1, clientX: 50, clientY: 100 };
  let prevented = false;
  element.dispatch("touchstart", { touches: [start] });
  element.dispatch("touchend", {
    touches: [],
    changedTouches: [{ ...start, clientX: endX, clientY: endY }],
    preventDefault: () => { prevented = true; },
  });
  return prevented;
}

test("only an upward phone swipe dismisses a notice, leaving scrollable text usable", () => {
  const element = new Element();
  let dismissals = 0;
  listenForSwipeUp(element, () => { dismissals += 1; });
  globalThis.__noticeDevice = "android";

  assert.equal(swipe(element, 50, 90), false);
  assert.equal(swipe(element, 120, 40), false);
  assert.equal(swipe(element, 50, 160), false);
  element.scrollHeight = 200;
  assert.equal(swipe(element), false);
  element.scrollTop = 100;
  assert.equal(swipe(element), true);
  assert.equal(dismissals, 1);

  globalThis.__noticeDevice = "desktop";
  assert.equal(swipe(element), false);
  assert.equal(dismissals, 1);
});

test("swiping status messages clears notices and hides ongoing progress until it ends", async () => {
  const source = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const start = source.indexOf("function mountStatus()");
  const end = source.indexOf("\nfunction mountShortcuts()", start);
  assert.ok(start >= 0 && end > start);

  const status = new Element();
  const state = { notice: "Saved", noticeOverLibrary: true, folderImport: null, scanning: false, analysing: null, ready: true, tracks: [{}] };
  let render;
  let nextTimer = 0;
  const timers = new Map();
  globalThis.__noticeDevice = "linuxPhone";
  runInNewContext(`${ts.transpile(source.slice(start, end))}\nmountStatus();`, {
    document: { getElementById: () => status },
    window: {
      setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer; },
      clearTimeout: (id) => timers.delete(id),
    },
    NOTICE_TIMEOUT_MS: 6000,
    SKELETON_PREVIEW: false,
    getState: () => state,
    subscribe: (callback) => { render = callback; },
    setNotice: (notice) => { state.notice = notice; state.noticeOverLibrary = false; render(); },
    listenForSwipeUp,
  });

  assert.equal(status.textContent, "Saved");
  assert.equal(status.classList.contains("is-over-library"), true);
  assert.equal(timers.size, 1);
  assert.equal(swipe(status), true);
  assert.equal(state.notice, null);
  assert.equal(status.classList.contains("is-over-library"), false);
  assert.equal(status.hidden, true);
  assert.equal(timers.size, 0);

  state.analysing = { done: 1, total: 3 };
  render();
  assert.equal(status.hidden, false);
  assert.equal(swipe(status), true);
  state.analysing.done = 2;
  render();
  assert.equal(status.hidden, true);
  assert.equal(state.analysing.done, 2);

  state.notice = "Finished";
  render();
  assert.equal(status.hidden, false);
  assert.equal(swipe(status), true);
  assert.equal(status.hidden, true);
  state.analysing = null;
  render();
  state.analysing = { done: 0, total: 1 };
  render();
  assert.equal(status.hidden, false);
});
