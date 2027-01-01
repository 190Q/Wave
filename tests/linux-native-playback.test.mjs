import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const listeners = new Map();
const clone = (value) => structuredClone(value);
const tick = () => new Promise((resolve) => setImmediate(resolve));
let timer = 0;
let backend;
let nativeStatus = {
  active: false,
  reason: null,
  report: {
    command: null, currentId: null, sourceId: null, sourceName: "", order: [], sourceOrder: [],
    cursor: 0, positionMs: 0, durationMs: 0, playing: false, shuffle: false, repeat: "off",
    volume: 70, muted: false,
  },
  revision: 0,
};
const syncs = [];
const commands = [];
let holdNativeSync = false;
let failNextNativeSync = false;
let releaseHeldSync = null;

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Linux WebKit" },
});

globalThis.HTMLMediaElement = { HAVE_METADATA: 1 };
globalThis.Audio = class {
  paused = true;
  ended = false;
  seeking = false;
  readyState = 1;
  currentTime = 0;
  duration = 120;
  src = "";
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() { this.src = ""; }
  load() {}
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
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
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  location: { search: "" },
};
globalThis.requestAnimationFrame = () => ++timer;
globalThis.__linuxNativeListeners = listeners;

const ipcFile = await readFile(new URL("../src/lib/ipc.ts", import.meta.url), "utf8");
const ipcNames = [...ipcFile.matchAll(/export (?:async )?function (\w+)\(/g)].map((match) => match[1]);
const tracks = ["one", "two", "three"].map((id) => ({
  id, path: `/music/${id}.flac`, title: id, artist: "Artist", album: "Album", durationMs: 120000,
  albumArtist: "Album Artist", genre: "Podcast", year: 2024, codec: "flac", relativePath: `${id}.flac`,
  artworkPath: null, lufs: null, peak: null,
}));
let scannedTracks = [];

globalThis.__linuxNativeIpc = new Proxy({
  getProfiles: async () => ({ activeId: "default", profiles: [{ id: "default", name: "Default" }], restoreOnSwitch: false }),
  loadState: async () => clone(backend),
  audioStreamBase: async () => "http://127.0.0.1:1234",
  scanLibrary: async () => ({ changed: clone(scannedTracks), removed: [], root: "", skipped: 0, errors: [] }),
  libraryInfo: async () => ({ tracks: scannedTracks.length }),
  analyticsPlayCounts: async () => ({}),
  linuxNativePlaybackState: async () => clone(nativeStatus),
  linuxNativePlaybackSync: async (sync) => {
    syncs.push(clone(sync));
    const apply = () => {
      if (failNextNativeSync) {
        failNextNativeSync = false;
        throw new Error("native activation failed");
      }
      const active = !sync.equaliserEnabled && sync.report.currentId !== null;
      nativeStatus = {
        active,
        reason: active ? null : sync.equaliserEnabled
          ? "the equaliser is active, so Wave is using the WebKit playback path"
          : "the native queue has no playable current track",
        report: clone(sync.report),
        revision: nativeStatus.revision + 1,
      };
      return clone(nativeStatus);
    };
    if (!holdNativeSync) return apply();
    holdNativeSync = false;
    return new Promise((resolve, reject) => {
      releaseHeldSync = () => {
        try {
          resolve(apply());
        } catch (error) {
          reject(error);
        }
      };
    });
  },
  linuxNativePlaybackCommand: async (command) => {
    commands.push(clone(command));
    if (command.action === "seek") nativeStatus.report.positionMs = command.value;
    if (command.action === "pause") nativeStatus.report.playing = false;
    if (command.action === "play") nativeStatus.report.playing = true;
    if (command.action === "volume") nativeStatus.report.volume = command.value;
    if (command.action === "shuffle") nativeStatus.report.shuffle = command.flag;
    if (command.action === "repeat") nativeStatus.report.repeat = command.text;
    if (command.action === "mute") nativeStatus.report.muted = command.flag;
    nativeStatus.revision += 1;
    return clone(nativeStatus);
  },
}, { get: (target, name) => target[name] ?? (async () => null) });

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  ssr: { noExternal: ["@tauri-apps/api"] },
  plugins: [{
    name: "linux-native-playback-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "@tauri-apps/api/event") return "\0linux-native-events";
      if (source === "@tauri-apps/api/app") return "\0linux-native-app";
      if (source === "@tauri-apps/api/core") return "\0linux-native-core";
      if (source === "./ipc" && /[\\/]src[\\/]lib[\\/]/.test(importer ?? "")) return "\0linux-native-ipc";
      if (source === "./analytics" && /[\\/]state\.ts(?:\?.*)?$/.test(importer ?? "")) return "\0linux-native-analytics";
      if (source === "./audio-watchdog" && /[\\/]state\.ts(?:\?.*)?$/.test(importer ?? "")) return "\0linux-native-watchdog";
    },
    load(id) {
      if (id === "\0linux-native-events") {
        return "export const listen = async (name, callback) => { globalThis.__linuxNativeListeners.set(name, callback); return () => globalThis.__linuxNativeListeners.delete(name); };";
      }
      if (id === "\0linux-native-app") return "export const getVersion = async () => 'test';";
      if (id === "\0linux-native-core") return "export const isTauri = () => true; export const convertFileSrc = (path) => path;";
      if (id === "\0linux-native-ipc") {
        return ipcNames.map((name) => `export const ${name} = (...args) => globalThis.__linuxNativeIpc.${name}(...args);`).join("\n");
      }
      if (id === "\0linux-native-analytics") {
        return "export const flushAnalytics = async () => {}; export const handoffPlaybackToNative = () => {}; export const mediaTypeOf = (track) => /\\.m4b$/i.test(track.relativePath || track.path) || /audiobook/i.test(track.genre || '') ? 'audiobook' : /podcast|spoken word/i.test(track.genre || '') ? 'podcast' : 'music'; export const mountAnalytics = () => {}; export const notePlaybackError = () => {}; export const noteTrackEnded = () => {}; export const reclaimPlaybackOwnership = () => {}; export const recordEvent = () => {}; export const rememberTracks = () => {};";
      }
      if (id === "\0linux-native-watchdog") return "export const mountAudioWatchdog = () => {};";
    },
  }],
});
after(() => vite.close());

const app = await vite.ssrLoadModule("/src/lib/state.ts");
backend = {
  settings: { ...clone(app.getState().settings), autoUpdate: false },
  likes: [], playlists: [], windowSlots: [], recentImports: [], artworkColours: {},
};

test("a fresh Linux library does not attempt native playback without a song", async () => {
  await app.init();
  await tick();
  await tick();

  assert.equal(app.player.snapshot().currentId, null);
  assert.equal(app.usesNativePlayback(), false);
  assert.equal(app.getState().notice, null);
  assert.equal(syncs.length, 0);

  app.player.setVolume(60);
  await tick();
  assert.equal(syncs.length, 0);
  assert.equal(app.getState().notice, null);
  app.player.setVolume(70);
});

test("Linux native playback owns compatible queues without full queue syncs for seeks", async () => {
  scannedTracks = tracks;
  await app.rescan();
  await tick();
  await tick();

  assert.equal(syncs.length, 1, JSON.stringify(syncs));
  assert.equal(syncs[0].replace, false);
  assert.equal(syncs[0].tracks.length, tracks.length);
  const { colour, ...firstNativeTrack } = syncs[0].tracks[0];
  assert.deepEqual(firstNativeTrack, {
    id: "one",
    path: "/music/one.flac",
    title: "one",
    artist: "Artist",
    album: "Album",
    albumArtist: "Album Artist",
    genre: "Podcast",
    year: 2024,
    durationMs: 120000,
    codec: "flac",
    mediaType: "podcast",
    artwork: "",
    gain: 1,
    playbackModesAllowed: true,
  });
  assert.match(colour, /^#[0-9a-f]{6}$/i);
  assert.equal(app.usesNativePlayback(), true);

  app.player.setQueue("queue", "Queue", ["one", "two"]);
  await tick();
  assert.equal(syncs.length, 2);
  assert.equal(syncs.at(-1).replace, true);
  assert.deepEqual(syncs.at(-1).report.order, ["one", "two"]);

  app.player.seek(5000);
  await tick();
  assert.equal(syncs.length, 2);
  assert.equal(commands.at(-1).action, "seek");
  assert.equal(commands.at(-1).value, 5000);

  const nextId = app.player.snapshot().order[1];
  nativeStatus = {
    ...nativeStatus,
    report: {
      ...nativeStatus.report,
      currentId: nextId,
      cursor: 1,
      positionMs: 0,
      playing: true,
    },
    revision: nativeStatus.revision + 1,
  };
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();
  assert.equal(app.player.snapshot().currentId, nextId);
  assert.equal(syncs.length, 2);

  nativeStatus = {
    ...nativeStatus,
    report: {
      ...nativeStatus.report,
      order: ["three", nextId],
      sourceOrder: ["three", nextId],
      currentId: nextId,
      cursor: 1,
    },
    transition: { kind: "queue", previousTrackId: nextId, currentTrackId: nextId },
    revision: nativeStatus.revision + 1,
  };
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();
  assert.deepEqual(app.player.snapshot().order, ["three", nextId]);
  assert.deepEqual(app.player.snapshot().sourceOrder, ["three", nextId]);
  assert.equal(syncs.length, 2);

  const queueRevision = app.player.snapshot().queueRevision;
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();
  assert.equal(app.player.snapshot().queueRevision, queueRevision);
  assert.equal(syncs.length, 2);

  const commandCount = commands.length;
  app.player.pause();
  app.player.play();
  await tick();
  await tick();
  await tick();
  assert.deepEqual(commands.slice(commandCount).map((command) => command.action), ["pause", "play"]);

  nativeStatus = {
    ...nativeStatus,
    report: { ...nativeStatus.report, positionMs: 43210, playing: true },
    revision: nativeStatus.revision + 1,
  };
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();

  app.setEqEnabled(true);
  await tick();
  await tick();
  assert.equal(syncs.length, 3);
  assert.equal(syncs.at(-1).equaliserEnabled, true);
  assert.equal(app.usesNativePlayback(), false);
  assert.ok(Math.abs(app.player.snapshot().positionMs - 43210) < 100);

  holdNativeSync = true;
  app.setEqEnabled(false);
  await tick();
  assert.ok(releaseHeldSync);
  const fallbackElement = app.player.engine.element;
  app.player.pause();
  app.player.play();
  app.player.seek(60000);
  assert.equal(fallbackElement.paused, true);
  releaseHeldSync();
  await tick();
  await tick();
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), true);
  assert.equal(app.player.snapshot().currentId, "two");
  assert.deepEqual(app.player.snapshot().order, ["three", "two"]);
  assert.equal(app.player.snapshot().playing, true);
  assert.ok(commands.some((command) => command.action === "seek" && command.value === 60000));

  app.setEqEnabled(true);
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), false);
  assert.ok(Math.abs(app.player.snapshot().positionMs - 60000) < 100);

  holdNativeSync = true;
  app.setEqEnabled(false);
  await tick();
  assert.ok(releaseHeldSync);
  const queueFallbackElement = app.player.engine.element;
  app.player.pause();
  app.player.play();
  app.player.setQueue("queue", "Queue", ["one", "three"]);
  assert.equal(queueFallbackElement.paused, true);
  releaseHeldSync();
  await tick();
  await tick();
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), true);
  assert.equal(app.player.snapshot().currentId, "one");
  assert.deepEqual(app.player.snapshot().order, ["one", "three"]);
  assert.equal(app.player.snapshot().playing, true);
  assert.ok(app.player.snapshot().positionMs < 1000);
  assert.ok(syncs.some((sync) => sync.replace && sync.report.order.join(",") === "one,three"));
  nativeStatus.report.positionMs = 500;
  nativeStatus.revision += 1;
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  assert.ok(app.player.snapshot().positionMs >= 500);

  app.setEqEnabled(true);
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), false);
  failNextNativeSync = true;
  app.setEqEnabled(false);
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), false);
  assert.ok(app.player.snapshot().positionMs < 1000);
  assert.equal(app.getState().notice, "Native playback returned to WebKit: native activation failed");

  const failedSyncs = syncs.length;
  app.player.setQueue("queue", "Queue", ["three", "one"]);
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), true);
  assert.equal(app.player.snapshot().currentId, "three");
  assert.ok(syncs.length > failedSyncs);
});

test("native queue removal clears and can restore the visible queue", async () => {
  const syncCount = syncs.length;
  nativeStatus = {
    ...nativeStatus,
    report: {
      ...nativeStatus.report,
      currentId: null,
      order: [],
      sourceOrder: [],
      cursor: 0,
      positionMs: 0,
      durationMs: 0,
      playing: false,
    },
    transition: { kind: "queueRemove", previousTrackId: "three", currentTrackId: null },
    revision: nativeStatus.revision + 1,
  };
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();
  assert.deepEqual(app.player.snapshot().order, []);
  assert.equal(app.player.snapshot().currentId, null);
  assert.equal(app.player.snapshot().playing, false);
  assert.equal(syncs.length, syncCount);

  nativeStatus = {
    ...nativeStatus,
    report: {
      ...nativeStatus.report,
      currentId: "one",
      order: ["one"],
      sourceOrder: ["one"],
      durationMs: 120000,
      playing: true,
    },
    transition: { kind: "queue", previousTrackId: null, currentTrackId: "one" },
    revision: nativeStatus.revision + 1,
  };
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();
  assert.deepEqual(app.player.snapshot().order, ["one"]);
  assert.equal(app.player.snapshot().currentId, "one");
  assert.equal(app.player.snapshot().playing, true);
  assert.equal(syncs.length, syncCount);
});

test("native connection keeps a newer event when the initial state reply is stale", async () => {
  const { LinuxNativeAudioEngine } = await vite.ssrLoadModule("/src/lib/linux-native-audio.ts");
  const originalListener = listeners.get("linux-native-playback-state");
  const originalState = globalThis.__linuxNativeIpc.linuxNativePlaybackState;
  let reply;
  globalThis.__linuxNativeIpc.linuxNativePlaybackState = () => new Promise((resolve) => { reply = resolve; });
  try {
    const engine = new LinuxNativeAudioEngine();
    const connected = engine.connect();
    await tick();
    const newer = { ...clone(nativeStatus), revision: 100, active: true };
    listeners.get("linux-native-playback-state")({ payload: newer });
    reply({ ...clone(nativeStatus), revision: 99, active: false });
    assert.deepEqual(await connected, newer);
    assert.equal(engine.active, true);
  } finally {
    globalThis.__linuxNativeIpc.linuxNativePlaybackState = originalState;
    listeners.set("linux-native-playback-state", originalListener);
  }
});

test("an incomplete startup cache preserves the live native queue and transport controls", async () => {
  const oldStatus = clone(nativeStatus);
  const oldBackend = backend;
  const oldListeners = new Map(listeners);
  const oldCache = globalThis.__linuxNativeIpc.cachedLibrary;
  const oldScan = globalThis.__linuxNativeIpc.scanLibrary;
  let releaseScan;
  const scan = new Promise((resolve) => { releaseScan = resolve; });
  try {
    nativeStatus = {
      active: true, reason: null, revision: 1000,
      report: {
        command: null, currentId: "one", sourceId: "all", sourceName: "All songs",
        order: ["one", "two"], sourceOrder: ["one", "two"], cursor: 0,
        positionMs: 20000, durationMs: 120000, playing: true,
        shuffle: false, repeat: "off", volume: 70, muted: false,
      },
    };
    globalThis.__linuxNativeIpc.cachedLibrary = async () => ({
      changed: [clone(tracks[0])], removed: [], root: "", skipped: 0, errors: [],
    });
    globalThis.__linuxNativeIpc.scanLibrary = async () => scan;
    const fresh = await vite.ssrLoadModule("/src/lib/state.ts?startup-native-recovery");
    backend = {
      settings: { ...clone(fresh.getState().settings), autoUpdate: false },
      likes: [], playlists: [], windowSlots: [], recentImports: [], artworkColours: {},
    };
    const initialSyncs = syncs.length;
    await fresh.init();
    await tick();
    assert.equal(syncs.length, initialSyncs);
    assert.equal(nativeStatus.active, true);
    assert.deepEqual(nativeStatus.report.order, ["one", "two"]);
    assert.equal(fresh.player.currentId, "one");

    const scanning = fresh.reconcileAfterStartup();
    fresh.player.pause();
    await tick();
    await tick();
    assert.equal(nativeStatus.report.playing, false);
    fresh.setVolume(38);
    await tick();
    await tick();
    assert.equal(nativeStatus.report.volume, 38);
    assert.equal(syncs.length, initialSyncs);

    nativeStatus = {
      ...nativeStatus,
      report: { ...nativeStatus.report, currentId: "two", cursor: 1, positionMs: 12000, playing: true },
      revision: nativeStatus.revision + 1,
    };
    listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
    releaseScan({ changed: clone(tracks.slice(0, 2)), removed: [], root: "", skipped: 0, errors: [] });
    await scanning;
    assert.deepEqual(fresh.player.snapshot().order, ["one", "two"]);
    assert.equal(fresh.player.currentId, "two");
    assert.equal(fresh.player.snapshot().playing, true);
  } finally {
    nativeStatus = oldStatus;
    backend = oldBackend;
    globalThis.__linuxNativeIpc.cachedLibrary = oldCache;
    globalThis.__linuxNativeIpc.scanLibrary = oldScan;
    listeners.clear();
    for (const [name, callback] of oldListeners) listeners.set(name, callback);
  }
});

test("an unavailable cached current song does not stop live native playback", async () => {
  const oldStatus = clone(nativeStatus);
  const oldBackend = backend;
  const oldListeners = new Map(listeners);
  const oldCache = globalThis.__linuxNativeIpc.cachedLibrary;
  try {
    nativeStatus = {
      active: true, reason: null, revision: 1500,
      report: {
        command: null, currentId: "one", sourceId: "all", sourceName: "All songs",
        order: ["one", "two"], sourceOrder: ["one", "two"], cursor: 0,
        positionMs: 9000, durationMs: 120000, playing: true,
        shuffle: false, repeat: "off", volume: 70, muted: false,
      },
    };
    globalThis.__linuxNativeIpc.cachedLibrary = async () => ({
      changed: [], removed: [], root: "", skipped: 0, errors: [],
    });
    const fresh = await vite.ssrLoadModule("/src/lib/state.ts?startup-native-missing");
    backend = {
      settings: { ...clone(fresh.getState().settings), autoUpdate: false },
      likes: [], playlists: [], windowSlots: [], recentImports: [], artworkColours: {},
    };
    const initialSyncs = syncs.length;
    const initialCommands = commands.length;
    await fresh.init();
    await tick();
    assert.equal(fresh.player.currentId, null);
    assert.equal(nativeStatus.active, true);
    assert.deepEqual(nativeStatus.report.order, ["one", "two"]);
    assert.equal(syncs.length, initialSyncs);
    assert.equal(commands.length, initialCommands);
  } finally {
    nativeStatus = oldStatus;
    backend = oldBackend;
    globalThis.__linuxNativeIpc.cachedLibrary = oldCache;
    listeners.clear();
    for (const [name, callback] of oldListeners) listeners.set(name, callback);
  }
});

test("startup keeps native playback changes received while persisted state is loading", async () => {
  const oldStatus = clone(nativeStatus);
  const oldBackend = backend;
  const oldListeners = new Map(listeners);
  const oldCache = globalThis.__linuxNativeIpc.cachedLibrary;
  const oldLoad = globalThis.__linuxNativeIpc.loadState;
  let releaseState;
  const stateGate = new Promise((resolve) => { releaseState = resolve; });
  try {
    nativeStatus = {
      active: true, reason: null, revision: 2000,
      report: {
        command: null, currentId: "one", sourceId: "all", sourceName: "All songs",
        order: ["one", "two"], sourceOrder: ["one", "two"], cursor: 0,
        positionMs: 5000, durationMs: 120000, playing: true,
        shuffle: false, repeat: "off", volume: 70, muted: false,
      },
    };
    globalThis.__linuxNativeIpc.cachedLibrary = async () => ({
      changed: clone(tracks.slice(0, 2)), removed: [], root: "", skipped: 0, errors: [],
    });
    globalThis.__linuxNativeIpc.loadState = async () => {
      await stateGate;
      return clone(backend);
    };
    const fresh = await vite.ssrLoadModule("/src/lib/state.ts?startup-native-event");
    backend = {
      settings: { ...clone(fresh.getState().settings), autoUpdate: false },
      likes: [], playlists: [], windowSlots: [], recentImports: [], artworkColours: {},
    };
    const starting = fresh.init();
    await tick();
    await tick();
    nativeStatus = {
      ...nativeStatus,
      report: { ...nativeStatus.report, currentId: "two", cursor: 1, positionMs: 18000 },
      revision: nativeStatus.revision + 1,
    };
    listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
    releaseState();
    await starting;
    assert.equal(fresh.player.currentId, "two");
    assert.equal(fresh.player.snapshot().playing, true);
    assert.deepEqual(fresh.player.snapshot().order, ["one", "two"]);
  } finally {
    nativeStatus = oldStatus;
    backend = oldBackend;
    globalThis.__linuxNativeIpc.cachedLibrary = oldCache;
    globalThis.__linuxNativeIpc.loadState = oldLoad;
    listeners.clear();
    for (const [name, callback] of oldListeners) listeners.set(name, callback);
  }
});

test("changing cuts sends native playback the mapped edited position", async () => {
  nativeStatus = {
    ...nativeStatus,
    report: { ...nativeStatus.report, currentId: "one", positionMs: 12000, playing: false },
    revision: nativeStatus.revision + 1,
  };
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  await tick();
  const saved = {
    ...tracks[0], durationMs: 119000, sourceDurationMs: 120000,
    audioCuts: [{ startMs: 1000, endMs: 2000 }],
  };
  globalThis.__linuxNativeIpc.saveSongEdit = async () => clone(saved);
  await app.saveEditedSong("one", saved.path, null, null, null, saved.audioCuts, null);
  await tick();
  await tick();
  const update = syncs.at(-1);
  assert.deepEqual(update.tracks.find((track) => track.id === "one").audioCuts, saved.audioCuts);
  assert.equal(update.report.positionMs, 11000, JSON.stringify(syncs.slice(-3)));
  assert.equal(update.report.durationMs, 119000);
});

test("clearing the queue during native activation still stops the pending hand-off", async () => {
  app.setEqEnabled(true);
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), false);

  holdNativeSync = true;
  releaseHeldSync = null;
  app.setEqEnabled(false);
  await tick();
  assert.ok(releaseHeldSync);
  app.player.setQueue(null, "", []);
  releaseHeldSync();
  await tick();
  await tick();
  await tick();
  await tick();

  assert.equal(syncs.at(-1).report.currentId, null);
  assert.deepEqual(syncs.at(-1).report.order, []);
  assert.equal(app.player.snapshot().currentId, null);
  assert.equal(app.usesNativePlayback(), false);
});

test("selecting a collection track starts it in a single native sync", async () => {
  const count = syncs.length;
  app.playFromCollection("all", "two");
  await tick();
  await tick();
  await tick();

  assert.equal(app.player.snapshot().currentId, "two");
  assert.equal(app.player.snapshot().playing, true);
  assert.equal(syncs.length, count + 1);
  assert.equal(syncs.at(-1).report.currentId, "two");
  assert.equal(syncs.at(-1).report.playing, true);
});

test("selecting a collection track loads it once in the WebKit fallback", async () => {
  app.setEqEnabled(true);
  await tick();
  await tick();
  assert.equal(app.usesNativePlayback(), false);

  const engine = app.player.engine;
  const load = engine.load;
  const loads = [];
  engine.load = function (path, options) {
    loads.push({ path, ...options });
    return load.call(this, path, options);
  };
  try {
    app.playFromCollection("all", "three");
    assert.equal(app.player.snapshot().currentId, "three");
    assert.equal(app.player.snapshot().playing, true);
    assert.equal(loads.length, 1);
    assert.equal(loads[0].autoplay, true);
  } finally {
    engine.load = load;
  }
});

test("a newly imported song starts at the beginning after a paused native track", async () => {
  app.setEqEnabled(false);
  await tick();
  await tick();
  app.playFromCollection("all", "one");
  await tick();
  await tick();
  app.player.pause();
  app.player.finishTransitions();
  app.player.seek(90000);
  await tick();
  await tick();

  const imported = { ...tracks[0], id: "imported", path: "/music/imported.flac", title: "imported" };
  scannedTracks = [...tracks, imported];
  await app.rescan(true);
  await tick();
  await tick();
  assert.equal(app.player.snapshot().currentId, "one");
  assert.equal(app.player.snapshot().playing, false);
  assert.ok(app.player.snapshot().positionMs >= 90000);

  app.playFromCollection("all", "imported");
  await tick();
  await tick();
  assert.equal(syncs.at(-1).report.currentId, "imported");
  assert.equal(syncs.at(-1).report.positionMs, 0);
  assert.equal(app.player.snapshot().currentId, "imported");
  assert.ok(app.player.snapshot().positionMs < 1000);
});

test("a seek made during a native track change is kept", async () => {
  holdNativeSync = true;
  releaseHeldSync = null;
  app.playFromCollection("all", "two");
  await tick();
  assert.ok(releaseHeldSync);
  nativeStatus.revision += 1;
  listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
  assert.equal(app.player.snapshot().currentId, "two");
  assert.ok(app.player.snapshot().positionMs < 1000);
  app.player.seek(30000);
  assert.ok(Math.abs(app.player.snapshot().positionMs - 30000) < 100);

  releaseHeldSync();
  await tick();
  await tick();
  await tick();
  assert.equal(app.player.snapshot().currentId, "two");
  assert.ok(Math.abs(app.player.snapshot().positionMs - 30000) < 100);
});

test("normalisation changes update the playing song and native queue", async () => {
  globalThis.__linuxNativeIpc.patchSettings = async (patch) => {
    Object.assign(backend.settings, patch);
    return clone(backend);
  };
  try {
    for (const id of app.player.snapshot().order) {
      listeners.get("loudness-scan")({ payload: { id, lufs: -8, peak: 1, done: 1, total: 1 } });
    }
    app.syncNativeQueue();
    await tick();
    await tick();
    assert.equal(app.usesNativePlayback(), true);
    assert.equal(app.player.snapshot().playing, true);
    assert.equal(syncs.at(-1).tracks.length, app.player.snapshot().order.length);
    assert.ok(syncs.at(-1).tracks.every((track) => track.gain < 1));

    const count = syncs.length;
    assert.equal(await app.updateSettings({ normalizeVolume: false }), true);
    await tick();
    await tick();
    assert.equal(syncs.length, count + 1);
    assert.equal(syncs.at(-1).replace, true);
    assert.equal(syncs.at(-1).report.currentId, "two");
    assert.equal(syncs.at(-1).report.playing, true);
    assert.ok(syncs.at(-1).tracks.every((track) => track.gain === 1));

    assert.equal(await app.updateSettings({ normalizeVolume: true }), true);
    await tick();
    await tick();
    assert.equal(syncs.length, count + 2);
    assert.ok(syncs.at(-1).tracks.every((track) => track.gain < 1));

    const state = app.getState();
    state.tracksById = new Map(state.tracksById);
    state.tracksById.set("one", { ...state.tracksById.get("one"), genre: "Audiobook" });
    assert.equal(await app.updateSettings({
      audiobookIgnoreNormalisation: true, audiobookMatchMode: "any", audiobookIdentifyByGenre: true,
    }), true);
    await tick();
    await tick();
    assert.equal(syncs.at(-1).tracks.find((track) => track.id === "one").gain, 1);
    assert.ok(syncs.at(-1).tracks.find((track) => track.id === "two").gain < 1);

    assert.equal(await app.updateSettings({ audiobookIdentifyByGenre: false }), true);
    await tick();
    await tick();
    assert.ok(syncs.at(-1).tracks.find((track) => track.id === "one").gain < 1);

    assert.equal(await app.updateSettings({ audiobookIdentifyByGenre: true, audiobookIgnoreNormalisation: false }), true);
    await tick();
    await tick();
    assert.ok(syncs.at(-1).tracks.find((track) => track.id === "one").gain < 1);
  } finally {
    delete globalThis.__linuxNativeIpc.patchSettings;
  }
});

test("an audiobook keeps its position when native playback changes tracks in the background", async () => {
  const book = {
    ...tracks[0], id: "native-book", path: "/music/native-book.m4b",
    relativePath: "native-book.m4b", title: "Book", genre: "Audiobook", audioExtension: "m4b",
  };
  scannedTracks = [book, tracks[1]];
  await app.rescan(true);
  await tick();
  await tick();
  app.player.setQueue("mixed", "Mixed", [book.id, "two"], book.id, true);
  assert.deepEqual(app.player.snapshot().order, [book.id, "two"]);
  await tick();
  await tick();
  await tick();

  try {
    document.hidden = true;
    nativeStatus = {
      ...nativeStatus,
      report: { ...nativeStatus.report, currentId: book.id, positionMs: 45000, playing: false },
      revision: nativeStatus.revision + 1,
    };
    listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
    nativeStatus = {
      ...nativeStatus,
      report: { ...nativeStatus.report, currentId: "two", cursor: 1, positionMs: 0, playing: false },
      transition: { kind: "next", previousTrackId: book.id, currentTrackId: "two" },
      revision: nativeStatus.revision + 1,
    };
    listeners.get("linux-native-playback-state")({ payload: clone(nativeStatus) });
    assert.equal(app.player.currentId, "two");

    app.playCollection(`audiobook:${book.id}`);
    assert.equal(app.player.currentId, book.id);
    assert.ok(Math.abs(app.player.positionMs - 45000) < 100);
  } finally {
    document.hidden = false;
  }
});
