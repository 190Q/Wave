import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const context = {
  state: { settings: { miniPlayer: false }, windowSlots: [] },
  calls: [],
  failSettings: false,
  failSnap: false,
};
globalThis.__windowSlotTest = context;

const mocks = {
  "@tauri-apps/api/window": "export const getCurrentWindow = () => ({});",
  "../lib/ipc": `
    export const applyWindowSlot = async (slot, part) => {
      globalThis.__windowSlotTest.calls.push(["snap", slot, part]);
      if (globalThis.__windowSlotTest.failSnap) throw new Error("No frame");
    };
  `,
  "../lib/player": "export const SEEK_STEP_MS = 10000;",
  "./popup-add-to-playlist": "export const openAddToPlaylist = (anchor, ids) => globalThis.__windowSlotTest.calls.push(['playlist', anchor, ids]);",
  "./modal-bookmarks": "export const openBookmarks = (id) => globalThis.__windowSlotTest.calls.push(['bookmarks', id]);",
  "./dock": `
    export const toggleCurrentLike = () => globalThis.__windowSlotTest.calls.push(["like"]);
    export const stepVolumeFromKey = (direction) => globalThis.__windowSlotTest.calls.push(["volume", direction]);
  `,
  "./page-equaliser": "export const openEq = () => globalThis.__windowSlotTest.calls.push(['eq']);",
  "../lib/state": `
    const context = () => globalThis.__windowSlotTest;
    export const getState = () => context().state;
    export const currentTrack = () => context().track;
    export const updateSettings = async (patch) => {
      context().calls.push(["settings", patch]);
      if (context().failSettings) return false;
      if (context().saveHandler) await context().saveHandler(patch);
      Object.assign(context().state.settings, patch);
      return true;
    };
    export const setNotice = (message) => context().calls.push(["notice", message]);
    export const player = {
      snapshot: () => ({ positionMs: 30000 }),
      seek: (position) => context().calls.push(["seek", position]),
    };
    export const replaceTrackCover = async (id) => context().calls.push(["cover", id]);
    export const setEqEnabled = (value) => {
      context().calls.push(["eq-enabled", value]);
      context().state.settings.eqEnabled = value;
    };
    export const cycleAccent = () => {};
    export const toggleAlwaysOnTop = async () => {};
    export const toggleMiniPlayer = async () => {};
    export const toggleQueue = () => {};
  `,
  "./library": "export const openSwell = () => {};",
  "./popup-seek-time": "export const openSeekTime = () => globalThis.__windowSlotTest.calls.push(['jump']);",
  "./modal-settings": "export const openSettings = () => globalThis.__windowSlotTest.calls.push(['open-settings']);",
  "./page-song-editor": "export const openSongEditor = (id) => globalThis.__windowSlotTest.calls.push(['song-editor', id]);",
  "./modal-theme": "export const openTheme = () => globalThis.__windowSlotTest.calls.push(['theme']);",
  "./popup-search": "export const focusSearch = () => {};",
  "./modal-track-editor": "export const openTrackEditor = (id) => globalThis.__windowSlotTest.calls.push(['track-editor', id]);",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "window-slot-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]ui[\\/]actions\.ts$/.test(importer) && source in mocks) {
        return `\0window-slot-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0window-slot-test:")) return mocks[id.slice("\0window-slot-test:".length)];
    },
  }],
});
after(() => vite.close());
const { runSlotAction } = await vite.ssrLoadModule("/src/ui/actions.ts");

function reset(miniPlayer = false, savedMini = true) {
  context.state = {
    settings: {
      miniPlayer, eqEnabled: false, normalizeVolume: false,
      audiobookMatchMode: "all", audiobookIdentifyByGenre: false,
      audiobookIdentifyByLength: false, audiobookExtensions: ["m4b"], audiobookMinMinutes: 120,
    },
    windowSlots: [{ miniPlayer: savedMini }],
  };
  context.calls = [];
  context.track = { id: "current", path: "song.mp3" };
  context.mini = false;
  context.modal = null;
  context.editor = null;
  context.anchor = { id: "like" };
  context.saveHandler = null;
  context.failSettings = false;
  context.failSnap = false;
  globalThis.document = {
    documentElement: { classList: { contains: () => context.mini } },
    getElementById: (id) => id === "like" ? context.anchor : context.editor,
    querySelector: () => context.modal,
  };
}

test("position actions enable saved mini-player mode before snapping", async () => {
  for (const [action, part] of [["snap-window", "frame"], ["snap-window-position", "position"]]) {
    reset();
    await runSlotAction(action, 0);
    assert.deepEqual(context.calls, [["settings", { miniPlayer: true }], ["snap", 0, part]]);
  }
});

test("size-only, normal and already-mini slots do not change mini-player mode", async () => {
  reset();
  await runSlotAction("snap-window-size", 0);
  assert.deepEqual(context.calls, [["snap", 0, "size"]]);

  reset(false, false);
  await runSlotAction("snap-window-position", 0);
  assert.deepEqual(context.calls, [["snap", 0, "position"]]);

  reset(true);
  await runSlotAction("snap-window", 0);
  assert.deepEqual(context.calls, [["snap", 0, "frame"]]);
});

test("a failed mode change does not apply the saved position", async () => {
  reset();
  context.failSettings = true;
  await runSlotAction("snap-window-position", 0);
  assert.deepEqual(context.calls, [["settings", { miniPlayer: true }]]);
});

test("missing frames still show the existing notice", async () => {
  reset();
  context.state.windowSlots = [];
  context.failSnap = true;
  await runSlotAction("snap-window", 0);
  assert.equal(context.calls[0][0], "snap");
  assert.match(context.calls[1][1], /No window position or size is saved/);
});

test("song and playback actions use the current track and existing controls", async () => {
  reset();
  for (const action of [
    "open-song-editor", "open-track-editor", "add-current-to-playlist", "replace-current-cover",
    "like-current", "jump-to-time", "seek-back", "seek-forward", "volume-up", "volume-down",
  ]) await runSlotAction(action, 0);
  assert.deepEqual(context.calls, [
    ["song-editor", "current"], ["track-editor", "current"], ["playlist", context.anchor, ["current"]],
    ["cover", "current"], ["like"], ["jump"], ["seek", 20000], ["seek", 40000],
    ["volume", 1], ["volume", -1],
  ]);

  context.track = null;
  context.calls = [];
  for (const action of ["open-song-editor", "open-track-editor", "like-current", "jump-to-time", "seek-back"]) {
    await runSlotAction(action, 0);
  }
  assert.equal(context.calls.length, 5);
  assert.ok(context.calls.every(([kind, message]) => kind === "notice" && /Choose a song/.test(message)));
});

test("bookmarks distinguish all saved bookmarks from the current audiobook", async () => {
  reset();
  await runSlotAction("open-bookmarks", 0);
  await runSlotAction("open-current-bookmarks", 0);
  context.track.path = "book.m4b";
  await runSlotAction("open-current-bookmarks", 0);
  context.track = null;
  await runSlotAction("open-current-bookmarks", 0);
  assert.deepEqual(context.calls, [
    ["bookmarks", undefined], ["notice", "Choose an audiobook to view its bookmarks."],
    ["bookmarks", "current"], ["notice", "Choose an audiobook to view its bookmarks."],
  ]);
});

test("editor loading does not open over a dialog or after the track changes", async () => {
  for (const change of [
    () => { context.track = { id: "another" }; },
    () => { context.mini = true; },
    () => { context.modal = {}; },
    () => { context.editor = { hidden: false }; },
  ]) {
    reset();
    const opening = runSlotAction("open-song-editor", 0);
    change();
    await opening;
    assert.deepEqual(context.calls, []);
  }
});

test("sound panels and toggles reuse existing operations, including rapid changes", async () => {
  reset();
  for (const action of ["open-settings", "open-theme", "open-eq", "toggle-eq"]) await runSlotAction(action, 0);
  assert.deepEqual(context.calls, [["open-settings"], ["theme"], ["eq"], ["eq-enabled", true]]);
  const saves = [];
  context.saveHandler = () => new Promise((resolve) => saves.push(resolve));
  const first = runSlotAction("toggle-normalisation", 0);
  const second = runSlotAction("toggle-normalisation", 0);
  await Promise.resolve();
  assert.deepEqual(context.calls.at(-1), ["settings", { normalizeVolume: true }]);
  saves.shift()();
  await first;
  await Promise.resolve();
  assert.deepEqual(context.calls.at(-1), ["settings", { normalizeVolume: false }]);
  saves.shift()();
  await second;
  assert.equal(context.state.settings.normalizeVolume, false);
});
