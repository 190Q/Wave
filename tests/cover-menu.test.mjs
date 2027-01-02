import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Android" },
});

let menu;
const calls = [];
let selected = null;
let replacement = null;
let resolveOldColour;
globalThis.Audio = class {
  paused = true;
  addEventListener() {}
};
globalThis.document = {
  documentElement: { dataset: {}, style: { setProperty() {} } },
  body: { appendChild(element) { if (element.className === "menu" || element.className.includes("menu-submenu")) menu = element; } },
  createElement() {
    return {
      style: {},
      classList: { add() {}, remove() {} },
      offsetWidth: 180,
      offsetHeight: 200,
      getBoundingClientRect: () => ({ left: 40, right: 220, top: 50, bottom: 250 }),
      setAttribute() {},
      addEventListener(type, callback) { this[type] = callback; },
      querySelectorAll() { return []; },
      remove() {},
    };
  },
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = {
  innerWidth: 800,
  innerHeight: 600,
  matchMedia: () => ({ matches: false }),
  setTimeout: () => 1,
  clearTimeout() {},
  setInterval() {},
  addEventListener() {},
  removeEventListener() {},
  __TAURI_INTERNALS__: {
    invoke(command, args) {
      calls.push({ command, args });
      if (command === "plugin:dialog|open") return Promise.resolve(selected);
      if (command === "replace_cover") return Promise.resolve(replacement);
      if (command === "artwork_colour") {
        return args.path === "old-cover"
          ? new Promise((resolve) => { resolveOldColour = resolve; })
          : Promise.resolve("#12ab34");
      }
      if (command === "scan_library") {
        return Promise.resolve({ changed: [], removed: [], total: 1, root: "library", skipped: 0, errors: [] });
      }
      if (command === "get_state") {
        return Promise.resolve({ settings: getState().settings, playlists: [], likes: [], artworkColours: {} });
      }
      return Promise.resolve(null);
    },
  },
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());
const { setDevice } = await vite.ssrLoadModule("/src/lib/device.ts");
const { ensureColour, getState, player, replaceTrackCover } = await vite.ssrLoadModule("/src/lib/state.ts");
const { openTrackMenu } = await vite.ssrLoadModule("/src/ui/library.ts");
const { closeMenu } = await vite.ssrLoadModule("/src/ui/popup-menu.ts");
const row = { closest: () => null, getBoundingClientRect: () => ({ top: 50, right: 100, bottom: 80 }) };
getState().tracksById.set("song", { id: "song", title: "Song", path: "song.flac" });

for (const device of ["desktop", "android", "linuxPhone"]) {
  test(`${device} song menu opens the native cover picker`, async () => {
    calls.length = 0;
    setDevice(device);
    openTrackMenu(row, null, ["song"], { x: 100, y: 100 });
    assert.doesNotMatch(menu.innerHTML, />Replace cover<\/button>/);
    chooseMenuItem("Edit");
    chooseMenuItem("Replace cover");
    await Promise.resolve();
    assert.equal(calls[0].command, "plugin:dialog|open");
    assert.equal(calls.length, 1);
    closeMenu();
  });
}

test("the action is not offered for missing or multiple songs", () => {
  setDevice("desktop");
  menu = null;
  openTrackMenu(row, null, ["missing"], { x: 100, y: 100 });
  assert.equal(menu, null);
  getState().tracksById.set("other", { id: "other", title: "Other", path: "other.flac" });
  openTrackMenu(row, null, ["song", "other"], { x: 100, y: 100 });
  assert.doesNotMatch(menu.innerHTML, />Edit<\/button>/);
  closeMenu();
});

test("song menus offer jumping only for the current song on every device", () => {
  getState().tracksById.set("other", { id: "other", title: "Other", path: "other.flac" });
  player.order = ["song", "other"];
  player.cursor = 0;
  for (const device of ["android", "linuxPhone", "desktop"]) {
    setDevice(device);
    openTrackMenu(row, null, ["song"], { x: 100, y: 100 });
    assert.match(menu.innerHTML, />Jump to time<\/button>/);
    closeMenu();
    openTrackMenu(row, null, ["other"], { x: 100, y: 100 });
    assert.doesNotMatch(menu.innerHTML, />Jump to time<\/button>/);
    closeMenu();
    openTrackMenu(row, null, ["song", "other"], { x: 100, y: 100 });
    assert.doesNotMatch(menu.innerHTML, />Jump to time<\/button>/);
    closeMenu();
  }
});

function addQueueTrack(id, path = `${id}.flac`) {
  getState().tracksById.set(id, {
    id,
    title: id,
    path,
    relativePath: path,
    audioExtension: path.split(".").at(-1),
  });
}

function setQueue(ids, sourceId = null) {
  player.sourceId = sourceId;
  player.sourceName = sourceId ?? "";
  player.order = [...ids];
  player.sourceOrder = [...ids];
  player.cursor = 0;
  player.shuffle = false;
}

function openSongMenu(trackIds, queueItem = false) {
  menu = null;
  openTrackMenu(row, null, trackIds, { x: 100, y: 100 }, undefined, { queueItem });
  return menu;
}

function chooseMenuItem(label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = menu.innerHTML.match(new RegExp(`data-index="(\\d+)"[^>]*>${escaped}</button>`));
  assert.ok(match, `${label} is missing from the menu`);
  const button = {
    dataset: { index: match[1] },
    closest() { return this; },
    hasAttribute() { return false; },
    setAttribute() {},
    removeAttribute() {},
    getBoundingClientRect: () => ({ left: 40, right: 220, top: 50, bottom: 80 }),
  };
  menu.click({ target: button });
}

test("song menus add selected tracks after the current track in selection order", () => {
  setDevice("desktop");
  addQueueTrack("current");
  addQueueTrack("first");
  addQueueTrack("second");
  setQueue(["current"]);

  openSongMenu(["first", "second"]);
  assert.match(menu.innerHTML, />Add 2 songs to queue<\/button>/);
  assert.doesNotMatch(menu.innerHTML, />Remove from queue<\/button>/);
  chooseMenuItem("Add 2 songs to queue");

  assert.deepEqual(player.snapshot().order, ["current", "first", "second"]);
  closeMenu();
});

test("adding a selection skips songs that are already queued", () => {
  setDevice("desktop");
  addQueueTrack("current");
  addQueueTrack("queued");
  addQueueTrack("new");
  setQueue(["current", "queued"]);

  openSongMenu(["queued", "new"]);
  assert.match(menu.innerHTML, />Add to queue<\/button>/);
  chooseMenuItem("Add to queue");

  assert.deepEqual(player.snapshot().order, ["current", "new", "queued"]);
  closeMenu();
});

test("library source songs can be moved to next but queue menus cannot add them", () => {
  setDevice("desktop");
  const state = getState();
  const previousCollections = state.collections;

  try {
    state.collections = [{
      id: "all",
      kind: "all",
      name: "All songs",
      subtitle: "3 songs",
      trackIds: ["current", "next", "later"],
      entries: ["current", "next", "later"],
    }];
    addQueueTrack("current");
    addQueueTrack("next");
    addQueueTrack("later");
    setQueue(["current", "next", "later"], "all");

    openSongMenu(["later"]);
    assert.match(menu.innerHTML, />Add to queue<\/button>/);
    chooseMenuItem("Add to queue");
    assert.deepEqual(player.snapshot().order, ["current", "later", "next"]);

    openSongMenu(["later"], true);
    assert.doesNotMatch(menu.innerHTML, />Add to queue<\/button>/);
    assert.match(menu.innerHTML, />Remove from queue<\/button>/);
  } finally {
    closeMenu();
    state.collections = previousCollections;
  }
});

test("queue actions are hidden without a current track or queued items", () => {
  setDevice("desktop");
  setQueue([]);

  openSongMenu(["song"], true);
  assert.doesNotMatch(menu.innerHTML, />Add to queue<\/button>/);
  assert.doesNotMatch(menu.innerHTML, />Remove from queue<\/button>/);
  closeMenu();
});

test("only queue menus offer removal, and removal updates the queue", () => {
  setDevice("desktop");
  addQueueTrack("current");
  addQueueTrack("queued");
  setQueue(["current", "queued"]);

  openSongMenu(["queued"]);
  assert.doesNotMatch(menu.innerHTML, />Add to queue<\/button>/);
  assert.doesNotMatch(menu.innerHTML, />Remove from queue<\/button>/);
  closeMenu();

  openSongMenu(["queued"], true);
  assert.doesNotMatch(menu.innerHTML, />Add to queue<\/button>/);
  assert.match(menu.innerHTML, />Remove from queue<\/button>/);
  chooseMenuItem("Remove from queue");

  assert.deepEqual(player.snapshot().order, ["current"]);
  closeMenu();
});

test("audiobook context menus do not offer queue actions", () => {
  setDevice("desktop");
  const state = getState();
  const previousSettings = state.settings;
  state.settings = {
    ...state.settings,
    audiobookExtensions: ["m4b"],
    audiobookMatchMode: "all",
    audiobookIdentifyByGenre: false,
    audiobookIdentifyByLength: false,
  };
  try {
    addQueueTrack("book", "book.m4b");
    setQueue(["book"]);

    openSongMenu(["book"], true);
    assert.match(menu.innerHTML, />Manage bookmarks<\/button>/);
    assert.doesNotMatch(menu.innerHTML, />Add to queue<\/button>/);
    assert.doesNotMatch(menu.innerHTML, />Remove from queue<\/button>/);
  } finally {
    closeMenu();
    state.settings = previousSettings;
  }
});

test("replacing a cover refreshes the track and rejects an old colour result", async () => {
  const track = {
    id: "song",
    title: "Song",
    path: "audio.wav",
    relativePath: "audio.wav",
    artist: null,
    album: null,
    albumArtist: null,
    genre: null,
    year: null,
    trackNo: null,
    discNo: null,
    durationMs: 1000,
    codec: "WAV",
    bitrate: null,
    sampleRate: null,
    artworkPath: "old-cover",
    lyricsPath: null,
    hasEmbeddedArt: false,
    lufs: null,
    peak: null,
    addedAt: 0,
  };
  const state = getState();
  state.tracks = [track];
  state.tracksById = new Map([[track.id, track]]);
  player.order = [track.id];
  ensureColour(track);
  assert.ok(resolveOldColour);

  calls.length = 0;
  selected = "content://documents/image/123";
  replacement = { ...track, artworkPath: "new-cover" };
  await replaceTrackCover(track.id);
  assert.equal(state.tracksById.get(track.id).artworkPath, "new-cover");
  assert.equal(state.tracks[0].artworkPath, "new-cover");
  assert.equal(state.scanning, false);
  assert.equal(state.notice, 'Cover updated for "Song".');
  assert.ok(calls.some((call) => call.command === "replace_cover" && call.args.path === selected));

  resolveOldColour("#ff0000");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.colours.get(track.id), "#12ab34");
  assert.ok(calls.some((call) => call.command === "artwork_colour" && call.args.path === "new-cover"));
  selected = null;
});
