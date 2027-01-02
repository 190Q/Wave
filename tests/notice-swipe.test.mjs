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
      if (importer?.endsWith("/src/ui/notice-visibility.ts") && source === "../lib/motion") {
        return "\0notice-motion";
      }
    },
    load(id) {
      if (id === "\0notice-device") return "export const device = () => globalThis.__noticeDevice;";
      if (id === "\0notice-motion") return "export const reduceMotionActive = () => globalThis.__noticeReducedMotion;";
    },
  }],
});
after(() => vite.close());

const { listenForSwipeUp } = await vite.ssrLoadModule("/src/ui/swipe-dismiss.ts");
const { createNoticeVisibility } = await vite.ssrLoadModule("/src/ui/notice-visibility.ts");

class Element {
  listeners = new Map();
  classList = {
    classes: new Set(),
    toggle(name, enabled) {
      if (enabled) this.classes.add(name);
      else this.classes.delete(name);
    },
    contains(name) { return this.classes.has(name); },
    add(name) { this.classes.add(name); },
    remove(name) { this.classes.delete(name); },
  };
  style = {
    values: new Map(),
    setProperty(name, value) { this.values.set(name, value); },
    removeProperty(name) { this.values.delete(name); },
    getPropertyValue(name) { return this.values.get(name) ?? ""; },
  };
  hidden = false;
  inert = false;
  textContent = "";
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  get offsetWidth() { return 100; }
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

test("a phone drag follows the finger and returns when released or cancelled", () => {
  const element = new Element();
  let dismissals = 0;
  listenForSwipeUp(element, () => { dismissals += 1; });
  globalThis.__noticeDevice = "android";
  const start = { identifier: 1, clientX: 50, clientY: 100 };
  const moved = { ...start, clientY: 80 };
  let prevented = false;
  element.dispatch("touchstart", { touches: [start] });
  element.dispatch("touchmove", { touches: [moved], preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(element.style.getPropertyValue("--notice-drag-y"), "-20px");
  assert.equal(element.classList.contains("is-notice-dragging"), true);
  element.dispatch("touchend", { touches: [], changedTouches: [moved], preventDefault() {} });
  assert.equal(element.style.getPropertyValue("--notice-drag-y"), "");
  assert.equal(element.classList.contains("is-notice-dragging"), false);
  assert.equal(dismissals, 0);

  element.dispatch("touchstart", { touches: [start] });
  element.dispatch("touchmove", { touches: [moved], preventDefault() {} });
  element.dispatch("touchcancel", {});
  assert.equal(element.style.getPropertyValue("--notice-drag-y"), "");
  assert.equal(element.classList.contains("is-notice-dragging"), false);
});

test("notice exits can be interrupted and reduced motion hides them immediately", () => {
  const element = new Element();
  element.hidden = true;
  const timers = new Map();
  let nextTimer = 0;
  globalThis.window = {
    setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  };
  globalThis.__noticeReducedMotion = false;
  const setVisible = createNoticeVisibility(element);
  setVisible(true);
  assert.equal(element.hidden, false);
  assert.equal(element.inert, false);
  setVisible(false);
  assert.equal(element.hidden, false);
  assert.equal(element.inert, true);
  assert.equal(element.classList.contains("is-notice-offscreen"), true);
  setVisible(true);
  assert.equal(timers.size, 0);
  assert.equal(element.inert, false);
  assert.equal(element.classList.contains("is-notice-offscreen"), false);
  setVisible(false);
  [...timers.values()][0]();
  assert.equal(element.hidden, true);

  globalThis.__noticeReducedMotion = true;
  setVisible(true);
  setVisible(false);
  assert.equal(element.hidden, true);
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
  globalThis.__noticeReducedMotion = true;
  globalThis.window = {
    setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  };
  runInNewContext(`${ts.transpile(source.slice(start, end))}\nmountStatus();`, {
    document: { getElementById: () => status },
    window: globalThis.window,
    NOTICE_TIMEOUT_MS: 6000,
    SKELETON_PREVIEW: false,
    getState: () => state,
    subscribe: (callback) => { render = callback; },
    setNotice: (notice) => { state.notice = notice; state.noticeOverLibrary = false; render(); },
    createNoticeVisibility,
    listenForSwipeUp,
  });

  assert.equal(status.textContent, "Saved");
  assert.equal(status.classList.contains("is-over-library"), true);
  assert.equal(timers.size, 1);
  assert.equal(swipe(status), true);
  assert.equal(state.notice, null);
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
