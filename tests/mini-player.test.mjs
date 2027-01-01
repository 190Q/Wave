import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createServer } from "vite";

const { parse } = createRequire(import.meta.resolve("vite"))("postcss");
const context = {
  kind: "desktop",
  mini: false,
  pending: false,
  exiting: false,
  showShuffleRepeat: false,
  coverBackground: true,
  artwork: null,
  tauri: true,
  suspended: 0,
  restored: 0,
  drags: 0,
  track: { title: "Bat Country", artist: "Avenged Sevenfold" },
  listeners: [],
  playerListeners: [],
  prefetched: [],
  cursor: 0,
  timers: new Map(),
};
globalThis.__miniTest = context;

const mocks = {
  "@tauri-apps/api/core": "export const isTauri = () => globalThis.__miniTest.tauri;",
  "@tauri-apps/api/window": "export const getCurrentWindow = () => ({ startDragging: async () => { globalThis.__miniTest.drags++; } });",
  "../lib/device": "export const device = () => globalThis.__miniTest.kind;",
  "../lib/state": `
    export const getState = () => ({ settings: { miniPlayer: globalThis.__miniTest.mini, miniShowShuffleRepeat: globalThis.__miniTest.showShuffleRepeat, miniCoverBackground: globalThis.__miniTest.coverBackground }, likes: new Set() });
    export const miniPlayerExitInProgress = () => globalThis.__miniTest.exiting;
    export const miniPlayerTransitionPending = () => globalThis.__miniTest.pending;
    export const subscribe = (listener) => globalThis.__miniTest.listeners.push(listener);
    export const currentTrack = () => globalThis.__miniTest.track;
    export const colourFor = () => "#123456";
    export const artworkUrlFor = () => globalThis.__miniTest.artwork;
    export const prefetchArtwork = (ids) => globalThis.__miniTest.prefetched.push(ids);
    export const player = {
      onChange: (listener) => globalThis.__miniTest.playerListeners.push(listener),
      snapshot: () => ({ order: ["first", "second", "third"], cursor: globalThis.__miniTest.cursor, repeat: "off" }),
    };
  `,
  "../lib/motion": "export const reduceMotionActive = () => true; export const subscribeMotion = () => {};",
  "./overlay-coordinator": `
    export const suspendOverlay = () => { globalThis.__miniTest.suspended++; };
    export const resumeOverlay = () => { globalThis.__miniTest.restored++; };
  `,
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
    name: "mini-player-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]ui[\\/](mini-player|dock-title)\.ts/.test(importer) && source in mocks) {
        return `\0mini-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0mini-test:")) return mocks[id.slice("\0mini-test:".length)];
    },
  }],
});
after(() => vite.close());
const { mountMiniPlayer } = await vite.ssrLoadModule("/src/ui/mini-player.ts");
const { mountDockTitle } = await vite.ssrLoadModule("/src/ui/dock-title.ts");
const popups = await vite.ssrLoadModule("/src/ui/overlay-coordinator.ts");

function element() {
  const classes = new Set();
  const attributes = new Map();
  const handlers = new Map();
  const properties = new Map();
  return {
    attributes,
    handlers,
    properties,
    style: {
      setProperty: (name, value) => properties.set(name, value),
      removeProperty: (name) => properties.delete(name),
    },
    classList: {
      contains: (name) => classes.has(name),
      add: (name) => classes.add(name),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, force) => {
        if (force ?? !classes.has(name)) classes.add(name);
        else classes.delete(name);
      },
    },
    setAttribute: (name, value) => attributes.set(name, value),
    addEventListener: (name, handler) => handlers.set(name, handler),
    getBoundingClientRect: () => ({ left: 0, width: 200 }),
    scrollWidth: 100,
    clientWidth: 200,
    offsetWidth: 100,
  };
}

function setup() {
  context.kind = "desktop";
  context.mini = false;
  context.pending = false;
  context.exiting = false;
  context.showShuffleRepeat = false;
  context.coverBackground = true;
  context.artwork = null;
  context.tauri = true;
  context.suspended = 0;
  context.restored = 0;
  context.drags = 0;
  context.track = { title: "Bat Country", artist: "Avenged Sevenfold" };
  context.listeners = [];
  context.playerListeners = [];
  context.prefetched = [];
  context.cursor = 0;
  context.timers = new Map();
  const root = element();
  const dock = element();
  const title = element();
  const strip = element();
  const artist = element();
  const buttons = element();
  const hero = element();
  const elements = { dock, "dock-title": title, "dock-title-text": strip, "dock-title-artist": artist, "dock-buttons": buttons, hero };
  const windowHandlers = new Map();
  globalThis.HTMLElement = class {};
  globalThis.document = {
    documentElement: root,
    getElementById: (id) => elements[id] ?? null,
    querySelectorAll: () => [],
    querySelector: () => null,
    activeElement: null,
  };
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener: (name, handler) => {
      const handlers = windowHandlers.get(name) ?? [];
      handlers.push(handler);
      windowHandlers.set(name, handlers);
    },
    dispatchEvent: (event) => {
      for (const handler of windowHandlers.get(event.type) ?? []) handler(event);
    },
    setTimeout: (callback) => {
      const id = context.timers.size + 1;
      context.timers.set(id, callback);
      return id;
    },
    requestAnimationFrame: (callback) => {
      const id = context.timers.size + 1;
      context.timers.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id) => context.timers.delete(id),
    clearTimeout: (id) => context.timers.delete(id),
  };
  return { root, dock, title, strip, artist };
}

function render() {
  for (const listener of context.listeners) listener();
}

function resize(width, height) {
  window.innerWidth = width;
  window.innerHeight = height;
  window.dispatchEvent(new Event("resize"));
}

function flushTimers() {
  const timers = [...context.timers.entries()];
  for (const [id, callback] of timers) {
    context.timers.delete(id);
    callback();
  }
}

test("mini mode follows desktop settings and suspends the interface once", () => {
  const { root, title } = setup();
  mountMiniPlayer();
  assert.equal(root.classList.contains("is-mini-player"), false);
  assert.equal(title.attributes.get("aria-hidden"), "true");

  context.mini = true;
  context.pending = true;
  render();
  assert.equal(root.classList.contains("is-mini-player"), false);
  assert.equal(context.suspended, 0);
  resize(340, 92);
  render();
  assert.equal(root.classList.contains("is-mini-player"), true);
  assert.equal(title.attributes.get("aria-hidden"), "false");
  assert.equal(context.suspended, 1);

  context.kind = "android";
  context.pending = false;
  render();
  flushTimers();
  assert.equal(root.classList.contains("is-mini-player"), false);
  assert.equal(title.attributes.get("aria-hidden"), "true");
});

test("mini mode is rendered when it is already enabled at startup", () => {
  const { root, title } = setup();
  context.mini = true;
  mountMiniPlayer();

  assert.equal(root.classList.contains("is-mini-player"), false);
  resize(340, 92);
  assert.equal(root.classList.contains("is-mini-player"), true);
  assert.equal(title.attributes.get("aria-hidden"), "false");
});

test("startup in mini mode waits for the window to expand before restoring", () => {
  const { root } = setup();
  window.innerWidth = 340;
  window.innerHeight = 92;
  const frames = [];
  window.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
  context.mini = true;
  mountMiniPlayer();
  context.mini = false;
  render();
  for (const frame of frames.splice(0)) frame();
  assert.equal(root.classList.contains("is-mini-player"), true);
  assert.equal(context.restored, 0);

  window.innerWidth = 900;
  window.innerHeight = 655;
  window.dispatchEvent(new Event("resize"));
  for (const frame of frames.splice(0)) frame();
  assert.equal(root.classList.contains("is-mini-player"), false);
  assert.equal(context.restored, 1);
});

test("a queued exit keeps the normal layout until the window shrinks", () => {
  const { root } = setup();
  mountMiniPlayer();
  context.pending = true;
  context.mini = true;
  render();
  context.mini = false;
  render();
  assert.equal(root.classList.contains("is-mini-player"), false);

  resize(340, 92);
  assert.equal(root.classList.contains("is-mini-player"), true);
  context.exiting = true;
  resize(900, 655);
  flushTimers();
  assert.equal(root.classList.contains("is-mini-player"), false);
});

test("mini mode resumes the interface once, including after a rapid re-entry", () => {
  const { root } = setup();
  mountMiniPlayer();
  context.mini = true;
  render();
  resize(340, 92);
  flushTimers();
  assert.equal(root.classList.contains("is-mini-player"), true);
  assert.equal(context.suspended, 1);
  assert.equal(context.restored, 0);
  context.mini = false;
  render();
  context.mini = true;
  render();
  flushTimers();
  assert.equal(root.classList.contains("is-mini-player"), true);
  assert.equal(context.restored, 0);
  context.mini = false;
  render();
  flushTimers();
  assert.equal(root.classList.contains("is-mini-player"), false);
  assert.equal(context.restored, 1);
});

test("popup ownership survives new mini-player popups and repeated transitions", () => {
  const closed = [];
  const editor = () => { closed.push("editor"); popups.releaseOverlay(editor, "popup"); };
  const seek = () => { closed.push("seek"); popups.releaseOverlay(seek, "popup"); };
  popups.claimOverlay(editor, "popup");
  popups.suspendOverlay();
  popups.claimOverlay(seek, "popup");
  popups.resumeOverlay();
  popups.suspendOverlay();
  popups.releaseOverlay(seek, "popup");
  popups.resumeOverlay();
  popups.dismissOverlay("popup");
  assert.deepEqual(closed, ["editor"]);

  popups.claimOverlay(editor, "popup");
  popups.suspendOverlay();
  popups.claimOverlay(seek, "popup");
  popups.resumeOverlay();
  popups.dismissOverlay("popup");
  popups.dismissOverlay("popup");
  assert.deepEqual(closed, ["editor", "seek", "editor"]);
});

test("overlay kinds coexist and same-kind hand-offs skip animation", () => {
  const { root } = setup();
  const closed = [];
  const modal = (animate = true) => {
    closed.push(["modal", animate]);
    popups.releaseOverlay(modal, "modal");
  };
  const popup = (animate = true) => {
    closed.push(["popup", animate]);
    popups.releaseOverlay(popup, "popup");
  };
  const replacement = (animate = true) => {
    closed.push(["replacement", animate]);
    popups.releaseOverlay(replacement, "popup");
  };

  assert.equal(popups.claimOverlay(modal, "modal"), "claimed");
  assert.equal(popups.claimOverlay(popup, "popup"), "claimed");
  assert.deepEqual(closed, []);
  assert.equal(popups.isOtherOverlayShowing(modal), true);
  assert.equal(popups.isOtherOverlayOfKindShowing(modal, "modal"), false);
  assert.equal(popups.claimOverlay(replacement, "popup"), "replaced");
  assert.deepEqual(closed, [["popup", false]]);
  assert.equal(popups.isOtherOverlayOfKindShowing(replacement, "popup"), false);
  assert.equal(popups.isOtherOverlayShowing(replacement), true);
  assert.equal(root.classList.contains("is-overlay-switching"), true);

  popups.dismissOverlay("modal");
  popups.dismissOverlay("popup");
  assert.deepEqual(closed, [["popup", false], ["modal", true], ["replacement", true]]);
  flushTimers();
  flushTimers();
});

test("mini-player suspension restores modal and popup owners independently", () => {
  setup();
  const closed = [];
  const modal = () => {
    closed.push("modal");
    popups.releaseOverlay(modal, "modal");
  };
  const previousPopup = () => {
    closed.push("previous");
    popups.releaseOverlay(previousPopup, "popup");
  };
  const miniPopup = () => {
    closed.push("mini");
    popups.releaseOverlay(miniPopup, "popup");
  };

  popups.claimOverlay(modal, "modal");
  popups.claimOverlay(previousPopup, "popup");
  popups.suspendOverlay();
  popups.claimOverlay(miniPopup, "popup");
  popups.resumeOverlay();

  popups.dismissOverlay("popup");
  assert.deepEqual(closed, ["mini"]);
  popups.dismissOverlay("popup");
  assert.deepEqual(closed, ["mini", "previous"]);
  popups.dismissOverlay("modal");
  assert.deepEqual(closed, ["mini", "previous", "modal"]);
});

test("mini player artwork follows the track, preference and available cover", () => {
  const { dock } = setup();
  context.mini = true;
  mountMiniPlayer();
  assert.equal(dock.classList.contains("has-mini-cover"), false);

  context.artwork = "blob:first";
  render();
  assert.equal(dock.classList.contains("has-mini-cover"), true);
  assert.equal(dock.properties.get("--mini-cover"), 'url("blob:first")');

  context.artwork = "blob:second";
  for (const listener of context.playerListeners) listener();
  assert.equal(dock.properties.get("--mini-cover"), 'url("blob:second")');

  context.coverBackground = false;
  render();
  assert.equal(dock.classList.contains("has-mini-cover"), false);
  assert.equal(dock.properties.has("--mini-cover"), false);

  context.coverBackground = true;
  context.track = null;
  render();
  assert.equal(dock.classList.contains("has-mini-cover"), false);
  context.track = { title: "Song" };
  context.artwork = null;
  render();
  assert.equal(dock.classList.contains("has-mini-cover"), false);
  context.artwork = "blob:first";
  context.mini = false;
  render();
  assert.equal(dock.classList.contains("has-mini-cover"), false);
});

test("mini player wipes from the progress edge and retains the outgoing cover during rapid skips", () => {
  const { dock } = setup();
  resize(340, 92);
  context.mini = true;
  context.track = { id: "first" };
  context.artwork = "blob:first";
  const mini = mountMiniPlayer();
  assert.deepEqual(context.prefetched.at(-1), ["first", "second", "third"]);

  context.track = { id: "second" };
  context.artwork = "blob:second";
  context.cursor = 1;
  for (const listener of context.playerListeners) listener();
  mini.startCoverWipe({ getBoundingClientRect: () => ({ left: 120 }) });
  assert.equal(dock.classList.contains("is-cover-wiping"), true);
  assert.equal(dock.classList.contains("had-mini-cover"), true);
  assert.equal(dock.properties.get("--mini-previous-cover"), 'url("blob:first")');
  assert.equal(dock.properties.get("--mini-cover"), 'url("blob:second")');
  assert.equal(dock.properties.get("--mini-wipe-edge"), "120px");

  context.track = { id: "third" };
  context.artwork = "blob:third";
  context.cursor = 2;
  for (const listener of context.playerListeners) listener();
  assert.equal(dock.properties.get("--mini-previous-cover"), 'url("blob:first")');
  assert.equal(dock.properties.get("--mini-cover"), 'url("blob:third")');
  mini.stopCoverWipe();
  assert.equal(dock.classList.contains("is-cover-wiping"), false);
  assert.equal(dock.properties.has("--mini-previous-cover"), false);

  context.track = { id: "second" };
  context.artwork = null;
  for (const listener of context.playerListeners) listener();
  mini.startCoverWipe({ getBoundingClientRect: () => ({ left: 80 }) });
  assert.equal(dock.classList.contains("had-mini-cover"), true);
  assert.equal(dock.classList.contains("has-mini-cover"), false);
  context.artwork = "blob:late";
  render();
  assert.equal(dock.classList.contains("is-cover-wiping"), true);
  assert.equal(dock.properties.get("--mini-cover"), 'url("blob:late")');
  context.coverBackground = false;
  render();
  assert.equal(dock.classList.contains("is-cover-wiping"), false);
});

test("shuffle and repeat visibility follows the mini player setting", () => {
  const { root } = setup();
  context.mini = true;
  mountMiniPlayer();
  assert.equal(root.classList.contains("show-mini-shuffle-repeat"), false);
  context.showShuffleRepeat = true;
  render();
  assert.equal(root.classList.contains("show-mini-shuffle-repeat"), true);
  context.mini = false;
  render();
  assert.equal(root.classList.contains("show-mini-shuffle-repeat"), false);
  context.mini = true;
  context.kind = "android";
  render();
  assert.equal(root.classList.contains("show-mini-shuffle-repeat"), false);
});

test("dragging the title moves only the native mini player", () => {
  const { title } = setup();
  mountMiniPlayer();
  let prevented = 0;
  let stopped = 0;
  const event = {
    button: 0,
    preventDefault: () => prevented++,
    stopPropagation: () => stopped++,
  };
  title.handlers.get("pointerdown")(event);
  assert.equal(context.drags, 0);

  context.mini = true;
  render();
  resize(340, 92);
  title.handlers.get("pointerdown")({ ...event, button: 2 });
  assert.equal(context.drags, 0);
  title.handlers.get("pointerdown")(event);
  assert.equal(context.drags, 1);
  assert.equal(prevented, 1);
  assert.equal(stopped, 1);

  context.tauri = false;
  title.handlers.get("pointerdown")(event);
  assert.equal(context.drags, 1);
});

test("the track title is shown in mini mode even when the hero has not folded", () => {
  const { root, title, strip, artist } = setup();
  mountMiniPlayer();
  mountDockTitle();
  assert.equal(strip.textContent, "Bat Country");
  assert.equal(artist.textContent, "Avenged Sevenfold");
  assert.equal(title.classList.contains("is-shown"), false);

  context.mini = true;
  render();
  resize(340, 92);
  assert.equal(root.classList.contains("is-title-folded"), false);
  for (const callback of [...context.timers.values()]) callback();
  assert.equal(title.classList.contains("is-shown"), true);

  context.mini = false;
  render();
  flushTimers();
  assert.equal(title.classList.contains("is-shown"), false);
});

test("the mini player updates the artist with the current track and metadata", () => {
  const { strip, artist } = setup();
  context.mini = true;
  mountMiniPlayer();
  mountDockTitle();
  assert.equal(strip.textContent, "Bat Country");
  assert.equal(artist.textContent, "Avenged Sevenfold");

  context.track = { title: "Another song", artist: "Another artist" };
  for (const listener of context.playerListeners) listener();
  assert.equal(strip.textContent, "Another song");
  assert.equal(artist.textContent, "Another artist");
  assert.equal(artist.title, "Another artist");

  context.track = { title: "Another song", artist: null };
  render();
  assert.equal(artist.textContent, "Unknown artist");

  context.track = null;
  render();
  assert.equal(strip.textContent, "");
  assert.equal(artist.textContent, "");
  assert.equal(artist.title, "");
});

test("mini-player styles leave only the dock and hide its side controls", async () => {
  const css = await readFile(new URL("../src/styles/mini-player.css", import.meta.url), "utf8");
  const rules = parse(css).nodes.filter((node) => node.type === "rule");
  for (const selector of [".is-mini-player .stage > :not(.dock):not(.seek-dialog)", ".is-mini-player .dock-side"]) {
    const rule = rules.find((node) => node.selector === selector);
    assert.ok(rule, `Missing ${selector}`);
    assert.ok(rule.nodes.some((node) => node.prop === "display" && node.value === "none"));
  }
  const dock = rules.find((node) => node.selector === ".is-mini-player .dock");
  assert.ok(dock.nodes.some((node) => node.prop === "width" && node.value === "100%"));
  assert.ok(dock.nodes.some((node) => node.prop === "height" && node.value === "100%"));
  assert.ok(dock.nodes.some((node) => node.prop === "border" && node.value === "0"));
  assert.ok(dock.nodes.some((node) => node.prop === "border-radius" && node.value === "0"));
  const title = rules.find((node) => node.selector === ".is-mini-player .dock-title");
  assert.ok(title.nodes.some((node) => node.prop === "mask-image" && node.value === "none"));
  const artist = rules.find((node) => node.selector === ".is-mini-player .dock-title-artist");
  assert.ok(artist.nodes.some((node) => node.prop === "display" && node.value === "block"));
  assert.ok(artist.nodes.some((node) => node.prop === "text-overflow" && node.value === "ellipsis"));
  const dockCss = await readFile(new URL("../src/styles/dock.css", import.meta.url), "utf8");
  const normalArtist = parse(dockCss).nodes.find((node) => node.type === "rule" && node.selector === ".dock-title-artist");
  assert.ok(normalArtist.nodes.some((node) => node.prop === "display" && node.value === "none"));
});

test("mini-player shortcuts cannot change pinning or resize the window", async () => {
  const source = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
  const start = source.indexOf("function mountShortcuts()");
  const end = source.indexOf('\nif (document.readyState', start);
  assert.ok(start >= 0 && end > start);
  const script = ts.transpile(source.slice(start, end));
  const handlers = new Map();
  const calls = [];
  const state = { ready: true, settings: { shortcutSlots: [] }, windowSlots: [] };
  let mini = false;
  let editor = null;
  let modal = null;
  class Editable { constructor() { this.isContentEditable = true; } }
  const root = { classList: { contains: () => mini, add() {}, remove() {} } };
  runInNewContext(`${script}\nmountShortcuts();`, {
    document: { documentElement: root, getElementById: () => editor, querySelector: () => modal },
    window: { addEventListener(type, handler) {
      const list = handlers.get(type) ?? [];
      list.push(handler);
      handlers.set(type, list);
    } },
    HTMLInputElement: class {},
    HTMLSelectElement: class {},
    HTMLTextAreaElement: class {},
    HTMLElement: Editable,
    isTouch: () => false,
    profileSwitchInProgress: () => false,
    getState: () => state,
    toggleAlwaysOnTop: () => calls.push("pin"),
    runSlotAction: (action) => calls.push(action),
  });
  const press = (key, options = {}) => {
    const event = {
      key, code: "", target: {}, ctrlKey: false, shiftKey: false,
      altKey: false, metaKey: false, preventDefault() {}, ...options,
    };
    for (const handler of handlers.get("keydown")) handler(event);
  };

  press("t");
  press("T");
  assert.deepEqual(calls, ["pin", "pin"]);
  mini = true;
  press("t");
  press("T");
  assert.deepEqual(calls, ["pin", "pin"]);

  for (const action of ["toggle-always-on-top", "snap-window", "snap-window-size", "toggle-maximise"]) {
    state.settings.shortcutSlots[0] = action;
    press("1", { code: "Digit1", ctrlKey: true, shiftKey: true });
  }
  assert.deepEqual(calls, ["pin", "pin"]);

  for (const action of ["snap-window-position", "toggle-mini-player", "play-pause"]) {
    state.settings.shortcutSlots[0] = action;
    press("1", { code: "Digit1", ctrlKey: true, shiftKey: true });
  }
  assert.deepEqual(calls.slice(2), ["snap-window-position", "toggle-mini-player", "play-pause"]);

  state.settings.shortcutSlots[0] = "snap-window";
  state.windowSlots[0] = { miniPlayer: true };
  press("1", { code: "Digit1", ctrlKey: true, shiftKey: true });
  assert.equal(calls.at(-1), "snap-window");

  mini = false;
  state.settings.shortcutSlots[0] = "snap-window-size";
  press("1", { code: "Digit1", ctrlKey: true, shiftKey: true });
  press("t");
  assert.deepEqual(calls.slice(-2), ["snap-window-size", "pin"]);

  calls.length = 0;
  state.settings.shortcutSlots[0] = "open-track-editor";
  const shortcut = (options = {}) => press("1", { code: "Digit1", ctrlKey: true, shiftKey: true, ...options });
  shortcut();
  shortcut({ repeat: true });
  editor = { hidden: false };
  shortcut();
  editor = null;
  modal = {};
  shortcut();
  modal = null;
  shortcut({ target: new Editable() });
  assert.deepEqual(calls, ["open-track-editor"]);

  mini = true;
  for (const action of [
    "open-song-editor", "open-track-editor", "add-current-to-playlist", "replace-current-cover",
    "open-bookmarks", "open-current-bookmarks", "open-settings", "open-theme", "open-eq",
  ]) {
    state.settings.shortcutSlots[0] = action;
    shortcut();
  }
  assert.deepEqual(calls, ["open-track-editor"]);
  for (const action of ["jump-to-time", "seek-back", "volume-up", "like-current", "toggle-eq", "toggle-normalisation"]) {
    state.settings.shortcutSlots[0] = action;
    shortcut();
  }
  assert.deepEqual(calls.slice(1), ["jump-to-time", "seek-back", "volume-up", "like-current", "toggle-eq", "toggle-normalisation"]);
  modal = {};
  state.settings.shortcutSlots[0] = "jump-to-time";
  shortcut();
  state.settings.shortcutSlots[0] = "like-current";
  shortcut({ repeat: true });
  state.settings.shortcutSlots[0] = "seek-back";
  shortcut({ repeat: true });
  assert.equal(calls.at(-1), "seek-back");
  assert.equal(calls.length, 8);
});

test("native mini-player sizing locks and restores window resizing", async () => {
  const source = await readFile(new URL("../src-tauri/src/state.rs", import.meta.url), "utf8");
  assert.match(source, /window\.set_resizable\(false\);[\s\S]*?window\.set_maximizable\(false\);[\s\S]*?window\.set_size\(size\)/);
  assert.match(source, /if was_mini \{\s*let _ = window\.set_resizable\(true\);[\s\S]*?apply_geometry/);
  assert.match(source, /window\.set_maximizable\(true\)/);
  assert.match(source, /state\.settings\.mini_player && part != SnapPart::Position/);
  assert.doesNotMatch(source, /fn note_resized/);
});
