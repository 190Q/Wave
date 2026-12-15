import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const messages = [];
const listeners = new Map();
const clone = (value) => structuredClone(value);
let timer = 0;
let backend;
let scanTracks = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Android" },
});
globalThis.HTMLMediaElement = { HAVE_METADATA: 1 };
globalThis.Audio = class {
  paused = true;
  readyState = 0;
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
  load() {}
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
};
globalThis.document = {
  hidden: false,
  addEventListener() {},
  documentElement: { dataset: {}, style: { setProperty() {} } },
};
globalThis.window = {
  setTimeout() { return ++timer; },
  clearTimeout() {},
  setInterval() { return ++timer; },
  clearInterval() {},
  addEventListener() {},
  cancelAnimationFrame() {},
  waveNativePlayback: {
    onmessage: null,
    postMessage(message) {
      const update = JSON.parse(message);
      messages.push(update);
      if (update.type === "connect") {
        this.onmessage?.({ data: JSON.stringify({
          type: "snapshot",
          available: false,
          live: false,
          currentId: null,
          path: null,
          positionMs: 0,
          durationMs: 0,
          playing: false,
          playback: {},
        }) });
      }
    },
  },
};
globalThis.requestAnimationFrame = () => ++timer;
globalThis.__nativeQueueListeners = listeners;
globalThis.__nativeQueueIpc = new Proxy({
  getProfiles: async () => ({ activeId: "default", profiles: [{ id: "default", name: "Default" }], restoreOnSwitch: false }),
  loadState: async () => clone(backend),
  patchSettings: async (patch) => {
    backend.settings = { ...backend.settings, ...patch };
    return clone(backend);
  },
  audioStreamBase: async () => "http://127.0.0.1:1234",
  scanLibrary: async () => ({ changed: clone(scanTracks), removed: [], root: "", skipped: 0, errors: [] }),
  libraryInfo: async () => ({ tracks: scanTracks.length }),
  analyticsPlayCounts: async () => ({}),
  artworkColour: async () => "#abcdef",
}, { get: (target, name) => target[name] ?? (async () => null) });

const ipcFile = await readFile(new URL("../src/lib/ipc.ts", import.meta.url), "utf8");
const ipcNames = [...ipcFile.matchAll(/export (?:async )?function (\w+)\(/g)].map((match) => match[1]);

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  ssr: { noExternal: ["@tauri-apps/api"] },
  plugins: [{
    name: "native-queue-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "@tauri-apps/api/event") return "\0native-queue-events";
      if (source === "@tauri-apps/api/app") return "\0native-queue-app";
      if (source === "./ipc" && /[\\/]src[\\/]lib[\\/]/.test(importer ?? "")) return "\0native-queue-ipc";
      if (source === "./analytics" && /[\\/]state\.ts$/.test(importer ?? "")) return "\0native-queue-analytics";
      if (source === "./audio-watchdog" && /[\\/]state\.ts$/.test(importer ?? "")) return "\0native-queue-watchdog";
    },
    load(id) {
      if (id === "\0native-queue-events") {
        return "export const listen = async (name, callback) => { globalThis.__nativeQueueListeners.set(name, callback); return () => globalThis.__nativeQueueListeners.delete(name); };";
      }
      if (id === "\0native-queue-app") return "export const getVersion = async () => 'test';";
      if (id === "\0native-queue-ipc") {
        return ipcNames.map((name) => `export const ${name} = (...args) => globalThis.__nativeQueueIpc.${name}(...args);`).join("\n");
      }
      if (id === "\0native-queue-analytics") {
        return "export { mediaTypeOf } from '/src/lib/audiobook-identification.ts'; export const flushAnalytics = async () => {}; export const mountAnalytics = () => {}; export const notePlaybackError = () => {}; export const noteTrackEnded = () => {}; export const recordEvent = () => {}; export const rememberTracks = () => {};";
      }
      if (id === "\0native-queue-watchdog") return "export const mountAudioWatchdog = () => {};";
    },
  }],
});
after(() => vite.close());

const app = await vite.ssrLoadModule("/src/lib/state.ts");
backend = {
  settings: { ...clone(app.getState().settings), autoUpdate: false },
  likes: [], playlists: [], windowSlots: [], recentImports: [], artworkColours: {},
};
await app.init();
const initialStopOnClose = messages.filter((message) => message.type === "stopOnClose");
const initialMediaButtonsSeek = messages.filter((message) => message.type === "audiobookMediaButtonsSeek");

class CountedMap extends Map {
  reads = 0;

  get(key) {
    this.reads += 1;
    return super.get(key);
  }
}

function queueMessages() {
  return messages.filter((message) => message.type === "queue");
}

test("the close-playback setting is synchronised with the Android player", async () => {
  assert.deepEqual(initialStopOnClose, [{ type: "stopOnClose", enabled: false }]);
  messages.length = 0;
  await app.updateSettings({ stopPlaybackOnClose: true });
  await app.updateSettings({ stopPlaybackOnClose: false });
  assert.deepEqual(messages.filter((message) => message.type === "stopOnClose"), [
    { type: "stopOnClose", enabled: true },
    { type: "stopOnClose", enabled: false },
  ]);
});

test("audiobook media-button seeking is synchronised with the Android player", async () => {
  assert.deepEqual(initialMediaButtonsSeek, [{ type: "audiobookMediaButtonsSeek", enabled: true }]);
  messages.length = 0;
  await app.updateSettings({ audiobookMediaButtonsSeek: false });
  await app.updateSettings({ audiobookMediaButtonsSeek: true });
  assert.deepEqual(messages.filter((message) => message.type === "audiobookMediaButtonsSeek"), [
    { type: "audiobookMediaButtonsSeek", enabled: false },
    { type: "audiobookMediaButtonsSeek", enabled: true },
  ]);
});

test("native queue payloads are reused until the queue or track data changes", async () => {
  const tracks = Array.from({ length: 200 }, (_, index) => ({
    id: `track-${index}`,
    path: `C:\\music\\${index}.mp3`,
    title: `Track ${index}`,
    artist: "Artist",
    album: "Album",
    durationMs: 120000,
    artworkPath: index === 50 ? "cover.jpg" : null,
    lufs: null,
    peak: null,
  }));
  const state = app.getState();
  const byId = new CountedMap(tracks.map((track) => [track.id, track]));
  state.ready = true;
  state.tracks = tracks;
  state.tracksById = byId;
  state.colours = new Map();
  app.player.setQueue("queue", "Queue", tracks.slice(0, -1).map((track) => track.id));
  messages.length = 0;
  byId.reads = 0;

  app.syncNativeQueue();
  assert.equal(queueMessages().length, 1);
  assert.ok(byId.reads >= tracks.length - 1 && byId.reads < tracks.length + 5);
  assert.equal(queueMessages()[0].tracks.length, tracks.length - 1);

  byId.reads = 0;
  app.syncNativeQueue();
  assert.ok(byId.reads < tracks.length);
  assert.equal(queueMessages().length, 1);

  byId.reads = 0;
  app.player.toggleMute();
  app.syncNativeQueue();
  assert.ok(byId.reads < tracks.length);
  assert.equal(queueMessages().length, 2);
  assert.equal(queueMessages().at(-1).playback.muted, true);

  byId.reads = 0;
  app.player.moveTo(tracks[100].id);
  byId.reads = 0;
  app.syncNativeQueue();
  assert.ok(byId.reads < tracks.length);
  assert.equal(queueMessages().length, 2);

  byId.reads = 0;
  app.player.setRepeat("all");
  app.syncNativeQueue();
  assert.ok(byId.reads < tracks.length);
  assert.equal(queueMessages().length, 3);
  assert.equal(queueMessages().at(-1).playback.repeat, "all");

  app.player.appendToQueue(tracks.at(-1).id);
  byId.reads = 0;
  app.syncNativeQueue();
  assert.ok(byId.reads >= tracks.length && byId.reads < tracks.length + 5);
  assert.equal(queueMessages().length, 4);
  assert.equal(queueMessages().at(-1).tracks.at(-1).id, tracks.at(-1).id);

  const changed = { ...tracks[10], title: "Renamed track" };
  const updated = new CountedMap([...byId].map(([id, track]) => [id, id === changed.id ? changed : track]));
  state.tracksById = updated;
  app.syncNativeQueue();
  assert.ok(updated.reads >= tracks.length && updated.reads < tracks.length + 5);
  assert.equal(queueMessages().length, 5);
  assert.equal(queueMessages().at(-1).tracks[10].title, "Renamed track");

  const landed = { ...changed, title: "Landed track" };
  updated.set(landed.id, landed);
  listeners.get("library-landed")({ payload: [landed] });
  app.syncNativeQueue();
  assert.equal(queueMessages().length, 6);
  assert.equal(queueMessages().at(-1).tracks[10].title, "Landed track");

  const previousGain = queueMessages().at(-1).tracks[100].gain;
  listeners.get("loudness-scan")({ payload: {
    id: tracks[100].id, lufs: -20, peak: 0.5, done: 1, total: 1,
  } });
  app.syncNativeQueue();
  assert.equal(queueMessages().length, 7);
  assert.notEqual(queueMessages().at(-1).tracks[100].gain, previousGain);

  const colours = state.colours;
  app.ensureColour(tracks[50]);
  await tick();
  app.syncNativeQueue();
  assert.equal(state.colours, colours);
  assert.equal(queueMessages().length, 8);
  assert.equal(queueMessages().at(-1).tracks[50].colour, "#abcdef");
});

test("starting a collection track sends a single native load and the selected queue", () => {
  const state = app.getState();
  state.collections = [{
    id: "selection", kind: "playlist", name: "Selection",
    entries: ["track-0", "track-1"], trackIds: ["track-0", "track-1"],
  }];
  messages.length = 0;

  app.playFromCollection("selection", "track-1");
  app.syncNativeQueue();

  const loads = messages.filter((message) => message.type === "load");
  assert.equal(loads.length, 1);
  assert.equal(loads[0].path, state.tracksById.get("track-1").path);
  assert.equal(loads[0].autoplay, true);
  assert.equal(queueMessages().at(-1).playback.cursor, 1);
  assert.equal(app.player.snapshot().playing, true);
});

test("native queue is reclassified when identification settings change", async () => {
  app.subscribe(app.syncNativeQueue);
  messages.length = 0;
  await app.updateSettings({ audiobookExtensions: ["mp3"], audiobookIdentifyByGenre: true });
  await app.updateSettings({ audiobookMatchMode: "any" });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "audiobook");
  await app.updateSettings({ audiobookMatchMode: "all" });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "music");
  await app.updateSettings({ audiobookMatchMode: "any" });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "audiobook");
  await app.updateSettings({ audiobookMatchMode: "off" });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "music");
  await app.updateSettings({ audiobookMatchMode: "any" });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "audiobook");
  await app.updateSettings({ audiobookExtensions: [] });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "music");
});

test("native queue receives chapter positions and audiobook mode settings", async () => {
  const state = app.getState();
  const first = { ...state.tracksById.get("track-0"), id: "book-a", relativePath: "first.m4b", audioExtension: "m4b" };
  const second = { ...first, id: "book-b", path: "content://media/book-b", relativePath: "second.m4b" };
  state.tracksById = new Map([...state.tracksById, [first.id, first], [second.id, second]]);
  globalThis.__nativeQueueIpc.audiobookChapters = async () => [
    { startMs: 0, title: "Start" }, { startMs: 60000, title: "Next" },
  ];
  await app.updateSettings({
    audiobookExtensions: ["m4b"], audiobookChaptersEnabled: true, audiobookShowShuffleRepeat: false,
  });
  messages.length = 0;
  app.player.setQueue("books", "Books", [first.id, second.id], first.id, true);
  app.syncNativeQueue();
  await tick();
  app.syncNativeQueue();
  let sent = queueMessages().at(-1).tracks;
  assert.deepEqual(sent.map((track) => track.chapterStartsMs), [[0, 60000], [0, 60000]]);
  assert.ok(sent.every((track) => !track.playbackModesAllowed));
  await app.updateSettings({ audiobookChaptersEnabled: false, audiobookShowShuffleRepeat: true });
  sent = queueMessages().at(-1).tracks;
  assert.ok(sent.every((track) => track.chapterStartsMs.length === 0 && track.playbackModesAllowed));
});

test("native queue classifies linked Android audio by its saved extension", async () => {
  const state = app.getState();
  const track = {
    ...state.tracksById.get("track-0"),
    path: "content://media/external/audio/media/123",
    relativePath: "songs/track-0/audio.wave-link",
    audioExtension: "m4a",
  };
  state.tracksById = new Map(state.tracksById).set(track.id, track);
  app.player.setQueue("selection", "Selection", ["track-0", "track-1"], "track-1", true);
  messages.length = 0;
  await app.updateSettings({ audiobookExtensions: ["m4a"], audiobookIdentifyByGenre: false });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "audiobook");
  await app.updateSettings({ audiobookExtensions: [] });
  assert.equal(queueMessages().at(-1).tracks[0].mediaType, "music");
});

test("editing a linked Android song reloads playback at its current position", async () => {
  const state = app.getState();
  const original = {
    ...state.tracksById.get("track-0"),
    path: "content://media/external/audio/media/123",
    relativePath: "songs/track-0/audio.wave-link",
  };
  const updated = { ...original, title: "Edited" };
  state.tracksById = new Map(state.tracksById).set(original.id, original);
  app.player.setQueue("selection", "Selection", [original.id], original.id, true);
  app.player.seek(23000);
  scanTracks = [updated];
  globalThis.__nativeQueueIpc.editTrack = async () => ({ track: updated, previousPath: null, cleanupId: null });
  messages.length = 0;

  await app.editTrack(original.id, { title: updated.title });
  const load = messages.find((message) => message.type === "load");
  assert.equal(load.path, original.path);
  assert.equal(load.autoplay, true);
  assert.ok(load.positionMs >= 23000 && load.positionMs < 24000);
  app.syncNativeQueue();
  assert.equal(queueMessages().at(-1).tracks[0].title, "Edited");
});

test("Android keeps an audiobook position when native playback changes tracks", async () => {
  const book = {
    id: "native-book", path: "content://media/book", title: "Book", audioExtension: "m4b",
    durationMs: 120000, artist: null, album: null, genre: "Audiobook",
  };
  const song = {
    id: "native-song", path: "content://media/song", title: "Song", audioExtension: "mp3",
    durationMs: 120000, artist: null, album: null, genre: null,
  };
  const state = app.getState();
  state.tracks = [book, song];
  state.tracksById = new Map(state.tracks.map((track) => [track.id, track]));
  await app.updateSettings({
    audiobookChapters: true, audiobookExtensions: ["m4b"], audiobookMatchMode: "any",
  });
  const emit = (patch) => window.waveNativePlayback.onmessage({ data: JSON.stringify({
    type: "state", available: true, live: true, currentId: book.id, path: book.path,
    positionMs: 0, durationMs: 120000, playing: true, ...patch,
  }) });

  try {
    for (const hidden of [false, true]) {
      document.hidden = hidden;
      app.player.setQueue("mixed", "Mixed", [book.id, song.id], book.id, true);
      assert.deepEqual(app.player.snapshot().order, [book.id, song.id]);
      const load = messages.filter((message) => message.type === "load").at(-1);
      emit({ commandId: load.commandId });
      emit({ positionMs: 45000 });
      emit({ currentId: song.id, path: song.path, positionMs: 0 });
      assert.equal(app.player.currentId, song.id);
      app.playCollection(`audiobook:${book.id}`);
      assert.equal(app.player.currentId, book.id);
      assert.ok(Math.abs(app.player.positionMs - 45000) < 100);
    }
  } finally {
    document.hidden = false;
  }
});

test("Android synchronises random queues, omitted source tracks and duplicate cursors", async () => {
  const tracks = ["one", "two", "three"].map((id) => ({
    id, path: `content://media/${id}`, title: id, artist: "Artist", album: "Album",
    genre: null, durationMs: 120000, artworkPath: null, lufs: null, peak: null,
  }));
  const state = app.getState();
  state.tracks = tracks;
  state.tracksById = new Map(tracks.map((track) => [track.id, track]));
  app.player.setShuffle(false);
  app.player.setQueue("queue", "Queue", tracks.map((track) => track.id), "one", false);
  const load = messages.filter((message) => message.type === "load").at(-1);
  const emit = (patch) => window.waveNativePlayback.onmessage({ data: JSON.stringify({
    type: "state", available: true, live: true, currentId: "one", path: tracks[0].path,
    positionMs: 0, durationMs: 120000, playing: false, ...patch,
  }) });
  emit({ commandId: load.commandId, cursor: 0 });
  const original = Math.random;
  Math.random = () => 0;
  try {
    await app.updateSettings({ shuffleMode: "true-random" });
    app.player.setShuffle(true);
    app.syncNativeQueue();
    const queue = queueMessages().at(-1);
    assert.equal(backend.settings.shuffleMode, "true-random");
    assert.equal(queue.playback.shuffleMode, "true-random");
    assert.deepEqual(queue.playback.order, ["one", "one", "one"]);
    assert.deepEqual(queue.tracks.map((track) => track.id), ["one", "two", "three"]);

    const queueCount = queueMessages().length;
    app.player.playAt(2);
    const duplicateLoad = messages.filter((message) => message.type === "load").at(-1);
    assert.equal(duplicateLoad.queueCursor, 2);
    app.syncNativeQueue();
    assert.equal(queueMessages().length, queueCount);
    emit({ cursor: 2, commandId: duplicateLoad.commandId, playing: true });
    assert.equal(app.player.snapshot().cursor, 2);
    emit({ cursor: 2, playing: true, playback: { ...queue.playback, order: ["one", "two", "one"], cursor: 2 } });
    assert.deepEqual(app.player.snapshot().order, ["one", "two", "one"]);
    assert.equal(app.player.snapshot().cursor, 2);

    const draws = [0, 0.4, 0, 0.8];
    Math.random = () => {
      assert.ok(draws.length, "unexpected random draw");
      return draws.shift();
    };
    await app.updateSettings({ shuffleMode: "true-random-all" });
    app.syncNativeQueue();
    const allQueue = queueMessages().at(-1);
    assert.equal(backend.settings.shuffleMode, "true-random-all");
    assert.equal(allQueue.playback.shuffleMode, "true-random-all");
    assert.deepEqual(allQueue.playback.order, ["one", "one", "two", "one", "three"]);
    assert.deepEqual(allQueue.playback.sourceOrder, ["one", "two", "three"]);
    assert.deepEqual(allQueue.tracks.map((track) => track.id), ["one", "two", "three"]);
    const allQueueCount = queueMessages().length;
    app.player.playAt(3);
    const allLoad = messages.filter((message) => message.type === "load").at(-1);
    assert.equal(allLoad.queueCursor, 3);
    app.syncNativeQueue();
    assert.equal(queueMessages().length, allQueueCount);
    emit({ cursor: 3, commandId: allLoad.commandId, playing: true });
    assert.equal(app.player.snapshot().cursor, 3);
    const nativeOrder = ["one", "two", "two", "one", "three", "one"];
    emit({ cursor: 3, playing: true, playback: { ...allQueue.playback, order: nativeOrder, cursor: 3 } });
    assert.deepEqual(app.player.snapshot().order, nativeOrder);
    assert.equal(app.player.snapshot().cursor, 3);
  } finally {
    Math.random = original;
    await app.updateSettings({ shuffleMode: "no-repeats" });
  }
});
