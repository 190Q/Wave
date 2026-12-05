import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const context = {
  windowCalls: 0, closeCalls: 0, maximizeCalls: 0, resize: null, moved: null, geometrySaves: 0,
  maximizeResult: null, icons: [],
};
globalThis.__titlebarTest = context;

const mocks = {
  "@tauri-apps/api/window": `
    export const getCurrentWindow = () => {
      const context = globalThis.__titlebarTest;
      context.windowCalls += 1;
      return {
        onCloseRequested: () => {
          context.closeCalls += 1;
          return Promise.reject({ message: "unavailable" });
        },
        onResized: (callback) => {
          context.resize = callback;
          return Promise.reject({ message: "unavailable" });
        },
        onMoved: (callback) => {
          context.moved = callback;
          return Promise.reject({ message: "unavailable" });
        },
        isMaximized: () => {
          context.maximizeCalls += 1;
          return context.maximizeResult === null
            ? Promise.reject({ message: "unavailable" })
            : Promise.resolve(context.maximizeResult);
        },
      };
    };
  `,
  "../assets/icons/index": "export const setIcon = (_, icon) => globalThis.__titlebarTest.icons.push(icon);",
  "../lib/device": "export let isAndroidPlatform = false; export const device = () => isAndroidPlatform ? 'android' : 'desktop'; globalThis.__setTitlebarAndroid = (value) => { isAndroidPlatform = value; };",
  "../lib/ipc": "export const resetWindowGeometry = async () => {}; export const saveWindowGeometry = async () => { globalThis.__titlebarTest.geometrySaves += 1; };",
  "../lib/state": "export const flushSession = async () => {}; export const getState = () => ({ settings: { showTitlebar: null } }); export const subscribe = () => {};",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  ssr: { noExternal: ["@tauri-apps/api"] },
  plugins: [{
    name: "titlebar-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer || !/[\\/]src[\\/]ui[\\/]titlebar\.ts/.test(importer)) return;
      if (source in mocks) return `\0titlebar-test:${source}`;
    },
    load(id) {
      if (id.startsWith("\0titlebar-test:")) return mocks[id.slice("\0titlebar-test:".length)];
    },
  }],
});
after(() => vite.close());

const { mountTitlebar } = await vite.ssrLoadModule("/src/ui/titlebar.ts");

function setup() {
  context.windowCalls = 0;
  context.closeCalls = 0;
  context.maximizeCalls = 0;
  context.resize = null;
  context.moved = null;
  context.geometrySaves = 0;
  context.maximizeResult = null;
  context.icons = [];
  const button = { addEventListener() {}, querySelector: () => ({}), setAttribute() {} };
  const timers = new Map();
  timers.handlers = new Map();
  timers.classes = new Set();
  let timer = 0;
  globalThis.window = {
    addEventListener: (type, callback) => timers.handlers.set(type, callback),
    setTimeout: (callback) => {
      timers.set(++timer, callback);
      return timer;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  globalThis.document = {
    documentElement: {
      dataset: {},
      classList: {
        add: (name) => timers.classes.add(name),
        remove: (name) => timers.classes.delete(name),
      },
    },
    getElementById: () => button,
  };
  return timers;
}

test("Android preserves close handling without desktop-only titlebar APIs", async () => {
  const timers = setup();
  globalThis.__setTitlebarAndroid(true);
  mountTitlebar();
  assert.equal(document.documentElement.dataset.titlebar, "auto");
  assert.equal(context.windowCalls, 1);
  assert.equal(context.closeCalls, 1);
  assert.equal(context.maximizeCalls, 0);
  assert.equal(context.resize, null);
  assert.equal(timers.handlers.has("resize"), false);
  await new Promise((resolve) => setImmediate(resolve));
});

test("desktop resizing suppresses layout transitions until the window settles", () => {
  const timers = setup();
  globalThis.__setTitlebarAndroid(false);
  mountTitlebar();
  const resize = timers.handlers.get("resize");

  resize();
  resize();
  assert.equal(timers.classes.has("is-window-resizing"), true);
  assert.equal(timers.size, 1);
  const [timer, callback] = timers.entries().next().value;
  timers.delete(timer);
  callback();
  assert.equal(timers.classes.has("is-window-resizing"), false);
});

test("resizing only redraws the maximise button when its state changes", async () => {
  setup();
  globalThis.__setTitlebarAndroid(false);
  context.maximizeResult = false;
  mountTitlebar();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.icons, ["maximise"]);

  context.resize();
  context.resize();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.icons, ["maximise"]);

  context.maximizeResult = true;
  context.resize();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.icons, ["maximise", "restore"]);

  context.maximizeResult = false;
  context.resize();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.icons, ["maximise", "restore", "maximise"]);
});

test("desktop titlebar handles rejected window API promises", async () => {
  const timers = setup();
  globalThis.__setTitlebarAndroid(false);
  mountTitlebar();
  assert.equal(context.windowCalls, 1);
  assert.equal(context.maximizeCalls, 1);
  assert.equal(typeof context.moved, "function");
  context.moved();
  context.moved();
  assert.equal(timers.size, 1);
  const [timer, callback] = timers.entries().next().value;
  timers.delete(timer);
  callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.geometrySaves, 1);
  context.resize();
  assert.equal(context.maximizeCalls, 2);
  assert.equal(timers.size, 1);
  await new Promise((resolve) => setImmediate(resolve));
});
