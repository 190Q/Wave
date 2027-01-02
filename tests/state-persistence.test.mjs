import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Android" },
});
globalThis.HTMLMediaElement = { HAVE_METADATA: 1 };
globalThis.Audio = class {
  static instances = [];
  paused = true;
  readyState = 0;
  constructor() { globalThis.Audio.instances.push(this); }
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
  load() {}
  pause() { this.paused = true; }
  play() { this.paused = false; return Promise.resolve(); }
};
globalThis.document = { addEventListener() {}, hidden: false };
const timers = new Map();
let nextTimer = 0;
const intervals = new Map();
let nextInterval = 0;
globalThis.window = {
  setTimeout(callback, delay) {
    const id = ++nextTimer;
    timers.set(id, { callback, delay });
    return id;
  },
  clearTimeout(id) { timers.delete(id); },
  setInterval(callback, delay) {
    const id = ++nextInterval;
    intervals.set(id, { callback, delay });
    return id;
  },
  clearInterval(id) { intervals.delete(id); },
  addEventListener() {},
  cancelAnimationFrame() {},
};

function runTimer(delay) {
  const found = [...timers].find(([, timer]) => timer.delay === delay);
  assert.ok(found, `No timer for ${delay}ms`);
  timers.delete(found[0]);
  found[1].callback();
}

function runInterval(delay) {
  const found = [...intervals].find(([, interval]) => interval.delay === delay);
  assert.ok(found, `No interval for ${delay}ms`);
  found[1].callback();
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const clone = (value) => structuredClone(value);
const listeners = new Map();
const remembered = [];
globalThis.__testRemembered = remembered;
globalThis.__testListen = (name, callback) => {
  listeners.set(name, callback);
  return Promise.resolve(() => listeners.delete(name));
};
const ipcFile = await readFile(new URL("../src/lib/ipc.ts", import.meta.url), "utf8");
const ipcNames = [...ipcFile.matchAll(/export (?:async )?function (\w+)\(/g)].map((match) => match[1]);
const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  cacheDir: fileURLToPath(new URL("../node_modules/.vite-state-persistence", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  ssr: { noExternal: ["@tauri-apps/api"] },
  plugins: [{
    name: "state-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "@tauri-apps/api/event") return "\0test-events";
      if (source === "@tauri-apps/api/app") return "\0test-app";
      if (source === "./ipc" && /[\\/]src[\\/]lib[\\/]/.test(importer ?? "")) return "\0test-ipc";
      if (source === "./analytics" && /[\\/]state\.ts$/.test(importer ?? "")) return "\0test-analytics";
      if (source === "./audio-watchdog" && /[\\/]state\.ts$/.test(importer ?? "")) return "\0test-watchdog";
    },
    load(id) {
      if (id === "\0test-events") return "export const listen = (...args) => globalThis.__testListen(...args);";
      if (id === "\0test-app") return "export const getVersion = async () => 'test';";
      if (id === "\0test-ipc") {
        return ipcNames.map((name) => `export const ${name} = (...args) => globalThis.__testIpc.${name}(...args);`).join("\n");
      }
      if (id === "\0test-analytics") {
        return "export const flushAnalytics = async () => {}; export const mountAnalytics = () => {}; export const notePlaybackError = () => {}; export const noteTrackEnded = () => {}; export const recordEvent = () => {}; export const rememberTracks = (tracks) => globalThis.__testRemembered.push(tracks.map((track) => track.id));";
      }
      if (id === "\0test-watchdog") return "export const mountAudioWatchdog = () => {};";
    },
  }],
});
after(() => vite.close());

let backend;
let scanTracks = [];
let scanErrors = [];
const scans = [];
const backgroundScans = [];
const writes = [];
const likes = [];
const playlists = [];
const sessions = [];
const linkCalls = [];
const audioPickerCalls = [];
const playlistDownloads = [];
const waveImports = [];
let geometrySaves = 0;
let holdReads = null;
let deleteError = null;
let importErrors = ["Cannot copy this file"];
let waveWaiting = 0;
const outcome = () => ({
  songs: 0, duplicates: 0, similar: 0, images: 0, lyrics: 0,
  playlist: null, skipped: 0, trackIds: [], errors: [...importErrors], state: clone(backend),
});
globalThis.__testIpc = new Proxy({
  getProfiles: async () => ({ activeId: "default", profiles: [{ id: "default", name: "Default" }], restoreOnSwitch: false }),
  loadState() {
    if (holdReads) {
      const held = holdReads;
      holdReads = null;
      return held.promise;
    }
    return Promise.resolve(clone(backend));
  },
  patchSettings(patch) {
    const request = deferred();
    writes.push({ patch: clone(patch), ...request });
    return request.promise;
  },
  saveWindowGeometry() {
    geometrySaves += 1;
    return Promise.resolve();
  },
  toggleLike(id) {
    const request = deferred();
    likes.push({ id, ...request });
    return request.promise;
  },
  renamePlaylist(id, name) {
    const request = deferred();
    playlists.push({ id, name, ...request });
    return request.promise;
  },
  saveSession(session) {
    const request = deferred();
    sessions.push({ session: clone(session), ...request });
    return request.promise;
  },
  scanLibrary(full, background = false) {
    scans.push(full);
    backgroundScans.push(background);
    return Promise.resolve({ changed: clone(scanTracks), removed: [], root: "", skipped: 0, errors: [...scanErrors] });
  },
  libraryInfo: async () => ({ tracks: scanTracks.length }),
  audioStreamBase: async () => "http://127.0.0.1:1234",
  pickFolder: async () => "folder",
  pickAudioFiles: async () => { audioPickerCalls.push("desktop"); return ["song"]; },
  pickPhoneAudioFiles: async () => { audioPickerCalls.push("android"); return ["song"]; },
  importFolder: async () => outcome(),
  importPickedFiles: async () => outcome(),
  importPhoneFolder: async () => outcome(),
  scanPhoneMusic: async () => outcome(),
  pickWaveList: async () => "playlist.wavelist",
  importWaveList: async (path, createPlaylist) => {
    waveImports.push([path, createPlaylist]);
    return { ...outcome(), playlist: createPlaylist ? "Test" : null, playlistId: createPlaylist ? "wave-list" : null, skipped: waveWaiting, errors: [] };
  },
  downloadPlaylist: async (id, entries) => { playlistDownloads.push([id, entries]); return { ...outcome(), errors: [] }; },
  youtubePlan: async (url) => { linkCalls.push(["youtubePlan", url]); return { name: "video", total: 1, duplicates: 0, examples: [] }; },
  spotifyPlan: async (url) => { linkCalls.push(["spotifyPlan", url]); return null; },
  tidalPlan: async (url) => { linkCalls.push(["tidalPlan", url]); return null; },
  deezerPlan: async (url) => { linkCalls.push(["deezerPlan", url]); return null; },
  importYoutube: async (url, duplicates) => { linkCalls.push(["importYoutube", url, duplicates]); return outcome(); },
  importSpotify: async (url) => { linkCalls.push(["importSpotify", url]); return outcome(); },
  importTidal: async (url) => { linkCalls.push(["importTidal", url]); return outcome(); },
  importDeezer: async (url) => { linkCalls.push(["importDeezer", url]); return outcome(); },
  deleteTracks: async () => { throw new Error(deleteError); },
  analyticsPlayCounts: async () => ({}),
}, {
  get(target, name) {
    return target[name] ?? (async () => null);
  },
});

const app = await vite.ssrLoadModule("/src/lib/state.ts");
test("Tidal links are recognised as their own import service", () => {
  assert.equal(app.serviceOf("https://tidal.com/browse/track/123"), "tidal");
  assert.equal(app.serviceOf("tidal:playlist:abc"), "tidal");
  assert.equal(app.serviceOf("https://open.spotify.com/track/123"), "spotify");
});
backend = {
  settings: { ...clone(app.getState().settings), autoUpdate: false },
  likes: [], playlists: [], windowSlots: [], recentImports: [], artworkColours: {},
};
await app.init();
await tick();

test("Android settings include the local API but not Discord presence", () => {
  assert.equal("discordPresence" in app.getState().settings, false);
  assert.equal(app.getState().settings.localApiEnabled, false);
});

test("background library refreshes request the quiet scan path", async () => {
  await app.rescan(false, false, true);
  assert.equal(backgroundScans.at(-1), true);
  await app.rescan();
  assert.equal(backgroundScans.at(-1), false);
});

test("audiobook genre identification is disabled by default", () => {
  assert.equal(app.getState().settings.audiobookIdentifyByGenre, false);
});

test("library updates cancel before startup and resume without retrying completed checks", async () => {
  const first = deferred();
  const calls = [];
  let cancellations = 0;
  globalThis.__testIpc.updateLibrary = (retry) => {
    calls.push(retry);
    return first.promise;
  };
  globalThis.__testIpc.cancelLibraryUpdate = async () => ++cancellations > 1;
  app.getState().libraryUpdateStatus = { version: 1, latestVersion: 2, linked: 2, eligible: 2, pending: 2 };
  const running = app.updateLibrary();
  await app.cancelLibraryUpdate();
  assert.equal(cancellations, 1);
  assert.equal(app.getState().libraryUpdateCancelling, true);
  listeners.get("library-update-progress")({ payload: { done: 0, total: 2, found: 0, title: "", startedAt: Date.now() } });
  await tick();
  assert.equal(cancellations, 2);
  const remaining = { version: 1, latestVersion: 2, linked: 2, eligible: 2, pending: 1 };
  first.resolve({ found: 0, unresolved: 1, failed: 0, errors: [], cancelled: true, status: remaining });
  await running;
  assert.equal(app.getState().libraryUpdateProgress, null);
  assert.equal(app.getState().libraryUpdateCancelling, false);
  assert.equal(app.getState().libraryUpdateResult.cancelled, true);
  assert.deepEqual(app.getState().libraryUpdateStatus, remaining);

  const complete = { version: 2, latestVersion: 2, linked: 2, eligible: 2, pending: 0 };
  globalThis.__testIpc.updateLibrary = async (retry) => {
    calls.push(retry);
    return { found: 0, unresolved: 1, failed: 0, errors: [], cancelled: false, status: complete };
  };
  await app.updateLibrary();
  await app.updateLibrary();
  assert.deepEqual(calls, [false, false, true]);
  delete globalThis.__testIpc.updateLibrary;
  delete globalThis.__testIpc.cancelLibraryUpdate;
  app.getState().libraryUpdateStatus = null;
  app.getState().libraryUpdateResult = null;
});

test("Android applies library changes made through the local API", async () => {
  const track = { id: "api-track", title: "API track", path: "api-track", durationMs: 1000, artist: null, album: null, genre: null };
  listeners.get("library-changed")({ payload: { changed: [track], removed: [], root: "", skipped: 0, errors: [] } });
  await tick();
  await tick();
  assert.equal(app.getState().tracksById.get(track.id)?.title, track.title);

  listeners.get("library-changed")({ payload: { changed: [], removed: [track.id], root: "", skipped: 0, errors: [] } });
  await tick();
  await tick();
  assert.equal(app.getState().tracksById.has(track.id), false);
});

test("analytics merged through the local API refreshes the listening views", async () => {
  const revision = app.getState().analyticsRevision;
  const originalCounts = globalThis.__testIpc.analyticsPlayCounts;
  globalThis.__testIpc.analyticsPlayCounts = async () => ({ song: 3 });
  try {
    listeners.get("analytics-changed")({ payload: null });
    await tick();
    await tick();
    assert.equal(app.getState().analyticsRevision, revision + 1);
    assert.equal(app.getState().playCounts.get("song"), 3);
  } finally {
    globalThis.__testIpc.analyticsPlayCounts = originalCounts;
  }
});

test("idle autosave leaves already-settled state and window geometry alone", async () => {
  const startSessions = sessions.length;
  const startWrites = writes.length;
  const startGeometrySaves = geometrySaves;
  assert.equal([...intervals.values()].some((interval) => interval.delay === 15_000), false);
  await tick();
  assert.equal(sessions.length, startSessions);
  assert.equal(writes.length, startWrites);
  assert.equal(geometrySaves, startGeometrySaves);
});

test("paused autosave retries a failed session write without a geometry save", async () => {
  const startSessions = sessions.length;
  const startGeometrySaves = geometrySaves;
  app.toggleQueue(true);
  runTimer(350);
  await tick();
  assert.equal(sessions.length, startSessions + 1);
  sessions[startSessions].reject(new Error("Session unavailable"));
  await tick();
  await tick();

  runInterval(15_000);
  await tick();
  await tick();
  assert.equal(sessions.length, startSessions + 2);
  assert.equal(sessions.at(-1).session.queueOpen, true);
  assert.equal(geometrySaves, startGeometrySaves);
  sessions.at(-1).resolve(clone(backend));
  await tick();
  app.getState().queueOpen = false;
});

test("Android update installation clears progress after handoff and remains retryable", async () => {
  const first = deferred();
  const oldOffer = { version: "0.3.0" };
  const latestOffer = { version: "0.4.0" };
  app.getState().update = oldOffer;
  globalThis.__testIpc.installUpdate = () => first.promise;
  const install = app.installUpdate();
  assert.deepEqual(app.getState().updateProgress, { received: 0, total: 0 });
  assert.equal(app.getState().updateChecking, true);
  listeners.get("update-offer")({ payload: latestOffer });
  assert.deepEqual(app.getState().update, latestOffer);
  assert.equal(app.getState().updateChecking, false);
  listeners.get("update-progress")({ payload: { received: 50, total: 100, installing: false } });
  assert.equal(app.getState().updateProgress.received, 50);
  first.resolve(true);
  await install;
  assert.equal(app.getState().updateProgress, null);
  listeners.get("update-progress")({ payload: { received: 100, total: 100, installing: true } });
  assert.equal(app.getState().updateProgress, null);

  const denied = deferred();
  globalThis.__testIpc.installUpdate = () => denied.promise;
  const retry = app.installUpdate();
  denied.reject(new Error("Allow Wave to install updates, then try again."));
  await retry;
  assert.equal(app.getState().updateProgress, null);
  assert.match(app.getState().updateError, /Allow Wave/);

  globalThis.__testIpc.installUpdate = async () => true;
  await app.installUpdate();
  assert.equal(app.getState().updateProgress, null);
  assert.equal(app.getState().updateError, null);
  app.getState().update = null;
});

test("an update check failure keeps the previous offer and allows a retry", async () => {
  const oldOffer = { version: "0.3.0" };
  app.getState().update = oldOffer;
  globalThis.__testIpc.installUpdate = async () => { throw new Error("Release check failed"); };
  await app.installUpdate();
  assert.equal(app.getState().updateChecking, false);
  assert.equal(app.getState().updateProgress, null);
  assert.deepEqual(app.getState().update, oldOffer);
  assert.match(app.getState().updateError, /Release check failed/);

  globalThis.__testIpc.installUpdate = async () => {
    listeners.get("update-offer")({ payload: null });
    throw new Error("Wave is already up to date");
  };
  await app.installUpdate();
  assert.equal(app.getState().update, null);
  assert.equal(app.getState().updateProgress, null);
  assert.match(app.getState().updateError, /already up to date/);
});

test("an installer that restarts Wave keeps its progress visible", async () => {
  globalThis.__testIpc.installUpdate = async () => false;
  await app.installUpdate();
  assert.notEqual(app.getState().updateProgress, null);
  app.getState().updateProgress = null;
});

test("Android routes link previews and imports to the matching service", async () => {
  linkCalls.length = 0;
  for (const [url, plan, run] of [
    ["https://open.spotify.com/track/example", "spotifyPlan", "importSpotify"],
    ["https://tidal.com/track/example", "tidalPlan", "importTidal"],
    ["https://youtube.com/watch?v=abcdefghijk", "youtubePlan", "importYoutube"],
  ]) {
    await app.planLink(url);
    await app.importLink(url, false);
    assert.equal(linkCalls.at(-2)[0], plan);
    assert.equal(linkCalls.at(-2)[1], url);
    assert.equal(linkCalls.at(-1)[0], run);
    assert.equal(linkCalls.at(-1)[1], url);
  }
});

test("older credential checks cannot overwrite newer setup status", async () => {
  for (const [method, refresh, key] of [
    ["spotifyStatus", "refreshSpotifyStatus", "spotify"],
    ["tidalStatus", "refreshTidalStatus", "tidal"],
  ]) {
    const old = deferred();
    const current = deferred();
    let calls = 0;
    globalThis.__testIpc[method] = () => (calls++ === 0 ? old.promise : current.promise);
    const first = app[refresh]();
    const second = app[refresh]();
    current.resolve({ message: "new credentials" });
    await second;
    old.resolve({ message: "old credentials" });
    await first;
    assert.equal(app.getState()[key].message, "new credentials");
    delete globalThis.__testIpc[method];
  }
});

test("saving import credentials checks the matching service after the write", async () => {
  for (const [service, method] of [["spotify", "spotifyStatus"], ["tidal", "tidalStatus"]]) {
    const write = deferred();
    const calls = [];
    globalThis.__testIpc.saveImportCredentials = (...args) => {
      calls.push(["save", ...args]);
      return write.promise;
    };
    globalThis.__testIpc[method] = async () => {
      calls.push(["check"]);
      return { message: "Checked" };
    };
    const saving = app.saveImportCredentials(service, "id", "secret", null);
    assert.deepEqual(calls, [["save", service, "id", "secret", null]]);
    write.resolve();
    await saving;
    assert.deepEqual(calls, [["save", service, "id", "secret", null], ["check"]]);
    await tick();
    assert.equal(app.getState()[service].message, "Checked");

    globalThis.__testIpc.saveImportCredentials = async () => { throw new Error("Save failed"); };
    await assert.rejects(app.saveImportCredentials(service, "id", "secret", null), /Save failed/);
    assert.equal(calls.length, 2);
    delete globalThis.__testIpc[method];
  }
  delete globalThis.__testIpc.saveImportCredentials;
});

function completeWrite(index) {
  const request = writes[index];
  assert.ok(request, `No settings request ${index}`);
  Object.assign(backend.settings, request.patch);
  request.resolve(clone(backend));
}

test("update installation waits for a pending Automix settings write", async () => {
  const start = writes.length;
  const automix = { ...app.getState().settings.automix, fadeMode: "advanced", enabled: true };
  const saving = app.updateSettings({ automix });
  await tick();
  assert.equal(writes.length, start + 1);

  const handoff = deferred();
  let installerStarted = false;
  globalThis.__testIpc.installUpdate = () => {
    installerStarted = true;
    return handoff.promise;
  };
  const installing = app.installUpdate();
  await tick();
  assert.equal(installerStarted, false);

  completeWrite(start);
  assert.equal(await saving, true);
  await tick();
  assert.equal(installerStarted, true);
  assert.equal(backend.settings.automix.fadeMode, "advanced");
  handoff.resolve(false);
  await installing;
  app.getState().updateProgress = null;
  app.getState().update = null;
  delete globalThis.__testIpc.installUpdate;
});

test("serializes partial settings writes and preserves independently changed fields", async () => {
  const start = writes.length;
  const first = app.updateSettings({ normalizeVolume: false });
  const second = app.setTheme("#123456");
  assert.equal(app.getState().settings.theme, "#123456");
  assert.deepEqual(app.getState().settings.recentColours, ["#123456"]);
  await tick();
  assert.deepEqual(writes.slice(start).map((entry) => entry.patch), [{ normalizeVolume: false }]);
  backend.settings.analyticsEnabled = false;
  completeWrite(start);
  await first;
  await tick();
  assert.deepEqual(writes[start + 1].patch, { theme: "#123456", recentColours: ["#123456"] });
  completeWrite(start + 1);
  await second;
  assert.equal(backend.settings.analyticsEnabled, false);
  assert.equal(backend.settings.normalizeVolume, false);
  assert.equal(app.getState().settings.theme, "#123456");
});

test("rapid theme choices stay responsive and restore the latest saved theme on failure", async () => {
  const start = writes.length;
  const first = app.setTheme("#234567");
  const second = app.setTheme("#345678");
  assert.equal(app.getState().settings.theme, "#345678");
  assert.deepEqual(app.getState().settings.recentColours, ["#345678", "#234567", "#123456"]);

  await tick();
  completeWrite(start);
  await first;
  assert.equal(app.getState().settings.theme, "#345678");
  await tick();
  writes[start + 1].reject(new Error("Theme save failed"));
  await second;
  assert.equal(app.getState().settings.theme, "#234567");
  assert.deepEqual(app.getState().settings.recentColours, ["#234567", "#123456"]);
  assert.match(app.getState().notice, /Theme save failed/);
});

test("new volume and EQ edits survive older acknowledgements and are flushed", async () => {
  let start = writes.length;
  app.setVolume(20);
  runTimer(400);
  await tick();
  app.setVolume(35);
  completeWrite(start);
  await tick();
  assert.equal(app.player.snapshot().volume, 35);
  const flush = app.flushSession();
  await tick();
  assert.deepEqual(writes[start + 1].patch, { volume: 35 });
  completeWrite(start + 1);
  await tick();
  sessions.at(-1).resolve(clone(backend));
  await flush;
  assert.equal(backend.settings.volume, 35);

  start = writes.length;
  app.setEqPreampDb(2);
  runTimer(400);
  await tick();
  app.setEqPreampDb(5);
  completeWrite(start);
  await tick();
  assert.equal(app.getState().settings.eqPreampDb, 5);
  const eqFlush = app.flushSession();
  await tick();
  assert.deepEqual(writes[start + 1].patch, { eqPreampDb: 5 });
  completeWrite(start + 1);
  await eqFlush;
  assert.equal(backend.settings.eqPreampDb, 5);
});

test("a failed settings write reports the error and does not block the next write", async () => {
  const start = writes.length;
  const first = app.updateSettings({ miniPlayer: true });
  const second = app.updateSettings({ rememberWindow: false });
  await tick();
  writes[start].reject(new Error("Settings unavailable"));
  assert.equal(await first, false);
  assert.match(app.getState().notice, /Settings unavailable/);
  await tick();
  completeWrite(start + 1);
  assert.equal(await second, true);
  assert.equal(app.getState().settings.rememberWindow, false);
});

test("a failed newer setting restores the last successful value", async () => {
  const start = writes.length;
  const first = app.updateSettings({ miniPlayer: true });
  const second = app.updateSettings({ miniPlayer: false });
  await tick();
  completeWrite(start);
  assert.equal(await first, true);
  await tick();
  writes[start + 1].reject(new Error("Second update failed"));
  assert.equal(await second, false);
  assert.equal(app.getState().settings.miniPlayer, true);
  assert.equal(backend.settings.miniPlayer, true);
});

test("an unavailable mini player leaves the normal view open and explains why", async () => {
  let start = writes.length;
  const reset = app.updateSettings({ miniPlayer: false });
  await tick();
  completeWrite(start);
  await reset;

  start = writes.length;
  const toggle = app.toggleMiniPlayer();
  await tick();
  assert.equal(writes[start].patch.miniPlayer, true);
  writes[start].reject("the mini player is unavailable on Hyprland");
  await toggle;
  assert.equal(app.getState().settings.miniPlayer, false);
  assert.match(app.getState().notice, /mini player is unavailable on Hyprland/);
});

test("a failed old EQ save cannot overwrite a newer in-flight edit", async () => {
  const start = writes.length;
  app.setEqPreampDb(7);
  runTimer(400);
  await tick();
  app.setEqPreampDb(9);
  runTimer(400);
  await tick();
  writes[start].reject(new Error("Old EQ save failed"));
  await tick();
  assert.deepEqual(writes[start + 1].patch, { eqPreampDb: 9 });
  completeWrite(start + 1);
  await tick();
  await app.flushSession();
  assert.equal(writes.length, start + 2);
  assert.equal(app.getState().settings.eqPreampDb, 9);
  assert.equal(backend.settings.eqPreampDb, 9);
});

test("a failed EQ edit stays retryable while other settings refresh", async () => {
  const start = writes.length;
  app.setEqPreampDb(11);
  runTimer(400);
  await tick();
  backend.settings.analyticsEnabled = true;
  holdReads = deferred();
  const read = holdReads;
  listeners.get("settings-changed")({ payload: backend.settings });
  writes[start].reject(new Error("EQ save failed"));
  await tick();
  read.resolve(clone(backend));
  await tick();
  await tick();
  assert.equal(app.getState().settings.eqPreampDb, 11);
  assert.equal(app.getState().settings.analyticsEnabled, true);
  const flush = app.flushSession();
  await tick();
  assert.deepEqual(writes[start + 1].patch, { eqPreampDb: 11 });
  completeWrite(start + 1);
  await flush;
});

test("stale reads and unrelated replies cannot revert ordered likes or playlists", async () => {
  const stale = clone(backend);
  holdReads = deferred();
  const read = holdReads;
  listeners.get("state-changed")({ payload: stale });
  const startLikes = likes.length;
  const first = app.toggleLikeTrack("a");
  const second = app.toggleLikeTrack("b");
  await tick();
  assert.equal(likes.length, startLikes + 1);
  backend.likes = ["a"];
  likes[startLikes].resolve(clone(backend));
  await first;
  await tick();
  backend.likes = ["a", "b"];
  likes[startLikes + 1].resolve(clone(backend));
  await second;
  read.resolve(stale);
  await tick();
  await tick();
  assert.deepEqual([...app.getState().likes], ["a", "b"]);

  backend.playlists = [{ id: "p", name: "old", kind: "custom", entries: [], trackIds: [], pending: [], createdAt: 0 }];
  listeners.get("state-changed")({ payload: stale });
  await tick();
  const start = playlists.length;
  const rename1 = app.renamePlaylist("p", "one");
  const rename2 = app.renamePlaylist("p", "two");
  await tick();
  assert.equal(playlists.length, start + 1);
  backend.playlists[0].name = "one";
  playlists[start].resolve(clone(backend));
  await rename1;
  await tick();
  backend.playlists[0].name = "two";
  playlists[start + 1].resolve(clone(backend));
  await rename2;
  assert.equal(app.getState().playlists[0].name, "two");
  assert.deepEqual([...app.getState().likes], ["a", "b"]);
});

test("a stale settings read cannot undo a newer save", async () => {
  const stale = clone(backend);
  holdReads = deferred();
  const read = holdReads;
  listeners.get("settings-changed")({ payload: stale.settings });
  const start = writes.length;
  const change = app.updateSettings({ alwaysOnTop: true });
  await tick();
  completeWrite(start);
  await change;
  read.resolve(stale);
  await tick();
  await tick();
  assert.equal(app.getState().settings.alwaysOnTop, true);
});

test("overlapping session saves remain ordered and flush the latest snapshot", async () => {
  const start = sessions.length;
  app.setSort("size");
  runTimer(350);
  await tick();
  app.setSort("recent");
  const flush = app.flushSession();
  await tick();
  assert.equal(sessions.length, start + 1);
  assert.equal(sessions[start].session.sort, "size");
  sessions[start].resolve(clone(backend));
  await tick();
  assert.equal(sessions[start + 1].session.sort, "recent");
  sessions[start + 1].resolve(clone(backend));
  await flush;
});

test("folder, file, and phone music imports show the first detailed error", async () => {
  audioPickerCalls.length = 0;
  const actions = [
    () => app.importFolder(async () => false),
    () => app.importPickedFiles(),
    () => app.importPhoneFolder(),
    () => app.importPhoneMusic(),
  ];
  for (const action of actions) {
    await action();
    assert.match(app.getState().notice, /1 problem encountered.*Cannot copy this file/);
  }
  assert.deepEqual(audioPickerCalls, ["android"]);
  importErrors = ["Cannot copy this file", "Import finished, but the playlists could not be refreshed: unavailable"];
  for (const action of actions) {
    await action();
    assert.match(app.getState().notice, /2 problems encountered.*playlists could not be refreshed: unavailable/);
  }
  importErrors = ["Cannot copy this file"];
});

test("folder import refreshes all imported tracks without a landed event", async () => {
  const track = (id) => ({ id, title: id, path: id, durationMs: 1000, artist: null, album: null, genre: null });
  scanTracks = [track("existing")];
  scanErrors = [];
  await app.rescan(true);
  scanTracks = [track("existing"), track("imported")];
  const originalScan = globalThis.__testIpc.scanLibrary;
  globalThis.__testIpc.scanLibrary = async (full) => {
    scans.push(full);
    return { changed: full ? clone(scanTracks) : [], removed: [], root: "", skipped: 0, errors: [] };
  };
  try {
    await app.importFolder(async () => false);
    assert.equal(scans.at(-1), true);
    assert.deepEqual(app.getState().tracks.map((item) => item.id), ["existing", "imported"]);
  } finally {
    globalThis.__testIpc.scanLibrary = originalScan;
    scanTracks = [];
  }
});

test("playlist errors identify the action while keeping the underlying detail", async () => {
  const originalCreate = globalThis.__testIpc.createPlaylist;
  globalThis.__testIpc.createPlaylist = async () => { throw new Error("Disk full"); };
  try {
    await app.createPlaylist("Mix");
    assert.equal(app.getState().notice, "Could not finish creating the playlist: Disk full");
  } finally {
    globalThis.__testIpc.createPlaylist = originalCreate;
  }
});

test("folder import keeps progress and landed songs visible until it finishes", async () => {
  const pending = deferred();
  const originalImport = globalThis.__testIpc.importFolder;
  let calls = 0;
  globalThis.__testIpc.importFolder = () => { calls += 1; return pending.promise; };
  const track = { id: "book", title: "Book", path: "book", durationMs: 1000, artist: null, album: null, genre: null };
  try {
    const importing = app.importFolder(async () => false);
    await tick();
    assert.equal(calls, 1);
    assert.equal(app.getState().folderImport, "Reading the selected folder...");
    await app.importFolder(async () => { throw new Error("another picker opened"); });
    assert.equal(calls, 1);

    listeners.get("folder-import-progress")({ payload: "Importing 1 of 50: Book.m4b (50%)" });
    listeners.get("library-landed")({ payload: [track] });
    assert.equal(app.getState().folderImport, "Importing 1 of 50: Book.m4b (50%)");
    assert.ok(app.getState().tracksById.has("book"));

    scanTracks = [track];
    pending.resolve(outcome());
    await importing;
    assert.equal(app.getState().folderImport, null);
    assert.ok(app.getState().tracksById.has("book"));
    listeners.get("folder-import-progress")({ payload: "stale update" });
    assert.equal(app.getState().folderImport, null);
  } finally {
    globalThis.__testIpc.importFolder = originalImport;
    scanTracks = [];
  }
});

test("a full scan preserves tracks that land while its snapshot is in flight", async () => {
  const pending = deferred();
  const originalScan = globalThis.__testIpc.scanLibrary;
  const old = { id: "book", title: "Old", path: "book", durationMs: 1000, artist: null, album: null, genre: null };
  const arrived = { ...old, title: "Updated" };
  globalThis.__testIpc.scanLibrary = () => pending.promise;
  try {
    const scan = app.rescan(true);
    listeners.get("library-landed")({ payload: [arrived] });
    pending.resolve({ changed: [old], removed: ["book"], root: "", skipped: 0, errors: [] });
    await scan;
    assert.equal(app.getState().tracksById.get("book")?.title, "Updated");
  } finally {
    globalThis.__testIpc.scanLibrary = originalScan;
    scanTracks = [];
  }
});

test("folder import clears its status when cancelled or rejected", async () => {
  await app.importFolder(async () => null);
  assert.equal(app.getState().folderImport, null);
  assert.equal(app.getState().localImportResult, null);
  const originalImport = globalThis.__testIpc.importFolder;
  globalThis.__testIpc.importFolder = async () => { throw new Error("Disk full"); };
  try {
    await app.importFolder(async () => false);
    assert.equal(app.getState().folderImport, null);
    assert.match(app.getState().notice, /Disk full/);
    assert.match(app.getState().localImportResult, /Disk full/);
  } finally {
    globalThis.__testIpc.importFolder = originalImport;
  }
});

test("selected files and phone music follow progress and retain the outcome", async () => {
  for (const [method, command] of [["importPickedFiles", "importPickedFiles"], ["importPhoneMusic", "scanPhoneMusic"]]) {
    const pending = deferred();
    const originalImport = globalThis.__testIpc[command];
    globalThis.__testIpc[command] = () => pending.promise;
    try {
      const importing = app[method]();
      await tick();
      assert.notEqual(app.getState().folderImport, null);
      listeners.get("folder-import-progress")({ payload: "Importing song 2 of 5: Track.mp3" });
      assert.equal(app.getState().folderImport, "Importing song 2 of 5: Track.mp3");
      await app.importFolder(async () => { throw new Error("another picker opened"); });
      pending.resolve({ ...outcome(), songs: 5, errors: [] });
      await importing;
      assert.equal(app.getState().folderImport, null);
      assert.match(app.getState().localImportResult, /5 songs imported/);
      listeners.get("folder-import-progress")({ payload: "stale update" });
      assert.equal(app.getState().localImportResult, "5 songs imported.");
    } finally {
      globalThis.__testIpc[command] = originalImport;
    }
  }
});

test("phone folder and file picker cancellation or failure clear progress", async () => {
  const originalFolder = globalThis.__testIpc.importPhoneFolder;
  const originalPicker = globalThis.__testIpc.pickPhoneAudioFiles;
  const originalScan = globalThis.__testIpc.scanPhoneMusic;
  try {
    globalThis.__testIpc.importPhoneFolder = async () => null;
    await app.importPhoneFolder();
    assert.equal(app.getState().folderImport, null);
    assert.equal(app.getState().localImportResult, null);

    globalThis.__testIpc.pickPhoneAudioFiles = async () => null;
    await app.importPickedFiles();
    assert.equal(app.getState().folderImport, null);
    assert.equal(app.getState().localImportResult, null);

    globalThis.__testIpc.scanPhoneMusic = async () => { throw new Error("Permission denied"); };
    await app.importPhoneMusic();
    assert.equal(app.getState().folderImport, null);
    assert.match(app.getState().localImportResult, /Could not finish importing music from your phone: Permission denied/);
  } finally {
    globalThis.__testIpc.importPhoneFolder = originalFolder;
    globalThis.__testIpc.pickPhoneAudioFiles = originalPicker;
    globalThis.__testIpc.scanPhoneMusic = originalScan;
  }
});

test("successful link imports retain their completion message", async () => {
  const originalImport = globalThis.__testIpc.importYoutube;
  globalThis.__testIpc.importYoutube = async () => ({ ...outcome(), songs: 2, errors: [] });
  try {
    await app.importLink("https://youtu.be/example", false);
    assert.equal(app.getState().importing.phase, "done");
    assert.match(app.getState().importing.message, /2 songs imported/);
  } finally {
    globalThis.__testIpc.importYoutube = originalImport;
  }
});

test("Android playlist import starts downloads only for waiting songs", async () => {
  playlistDownloads.length = 0;
  waveWaiting = 5;
  await app.importWaveList(async () => true);
  await tick();
  assert.deepEqual(playlistDownloads, [["wave-list", []]]);
  waveWaiting = 0;
  await app.importWaveList(async () => true);
  await tick();
  assert.equal(playlistDownloads.length, 1);
});

test("Wave playlist import forwards songs-only choice and ignores dismissal", async () => {
  waveImports.length = 0;
  playlistDownloads.length = 0;
  waveWaiting = 0;
  await app.importWaveList(async () => null);
  assert.deepEqual(waveImports, []);
  await app.importWaveList(async () => false);
  assert.deepEqual(waveImports, [["playlist.wavelist", false]]);
  assert.deepEqual(playlistDownloads, []);
});

test("delete failures force a full rescan and reconcile confirmed deletions with scan warnings", async () => {
  const track = (id) => ({ id, title: id, path: id, durationMs: 1000, artist: null, album: null, genre: null });
  scanTracks = [track("a"), track("b"), track("c")];
  scanErrors = [];
  await app.rescan(true);
  assert.deepEqual(app.player.snapshot().order, ["a", "b", "c"]);

  scanTracks = [track("b"), track("c")];
  deleteError = "The changes were saved, but the playlists could not be refreshed: unavailable";
  scanErrors = ["Playlist refresh failed"];
  await app.deleteTracks(["a"]);
  assert.equal(scans.at(-1), true);
  assert.deepEqual(app.getState().tracks.map((item) => item.id), ["b", "c"]);
  assert.deepEqual(app.player.snapshot().order, ["b", "c"]);
  assert.match(app.getState().notice, /changes were saved.*Playlist refresh failed/);

  scanErrors = [];
  deleteError = "Deletion interrupted";
  scanTracks = [track("b")];
  await app.deleteTracks(["c"]);
  assert.equal(scans.at(-1), true);
  assert.deepEqual(app.getState().tracks.map((item) => item.id), ["b"]);
  assert.deepEqual(app.player.snapshot().order, ["b"]);
  assert.match(app.getState().notice, /Deletion interrupted/);

  scanTracks = [];
  await app.deleteTracks(["b"]);
  assert.equal(scans.at(-1), true);
  assert.deepEqual(app.getState().tracks, []);
  assert.match(app.getState().notice, /Deletion interrupted/);
});

test("Android requests playback latency when starting the equalizer", () => {
  let options;
  globalThis.AudioContext = class {
    constructor(value) {
      options = value;
      throw new Error("AudioContext unavailable");
    }
  };
  try {
    app.eqChain.apply({ ...app.getState().settings, eqEnabled: true });
    assert.deepEqual(options, { latencyHint: "playback" });
    assert.equal(app.eqChain.blockedReason, "unsupported");
  } finally {
    delete globalThis.AudioContext;
  }
});

test("refreshing restored analytics snapshots the destination library", async () => {
  scanTracks = [{ id: "destination-song", title: "Song", path: "song", durationMs: 1000, artist: null, album: null, genre: null }];
  await app.rescan(true);
  remembered.length = 0;
  await app.refreshAnalytics();
  assert.deepEqual(remembered, [["destination-song"]]);
});

test("library lookup notices explain results, missing information and unfinished work", async () => {
  const originalCovers = globalThis.__testIpc.fetchCovers;
  const originalGenres = globalThis.__testIpc.fetchGenres;
  const originalLyrics = globalThis.__testIpc.fetchLyrics;
  scanTracks = Array.from({ length: 6 }, (_, index) => ({
    id: `lookup-${index}`, title: `Song ${index}`, path: `song-${index}`,
    durationMs: 1000, artist: null, album: null, genre: null,
  }));
  scanErrors = [];
  await app.rescan(true);
  globalThis.__testIpc.fetchCovers = async () => ({
    restored: 1, tagged: 1, embedded: 1, online: 0, skipped: 1, untagged: 1, missing: 1, errors: ["cover failed"],
  });
  globalThis.__testIpc.fetchGenres = async () => ({
    tagged: 1, skipped: 1, untagged: 1, missing: 1, paused: 1, gaveUp: true, remaining: 1, errors: ["genre failed"],
  });
  globalThis.__testIpc.fetchLyrics = async () => ({
    fetched: 1, synced: 1, skipped: 1, untagged: 1, missing: 1, errors: ["lyrics failed"],
  });
  try {
    await app.fetchCovers("all");
    const covers = app.getState().coversProgress;
    assert.match(covers.message, /Cover art added for 1 song\./);
    assert.match(covers.message, /1 song had no artist\. Add an artist and try again\./);
    assert.match(covers.message, /No cover art found for 1 song\./);
    assert.match(covers.message, /1 problem while looking for cover art\./);
    assert.deepEqual(covers.failures, ["cover failed"]);

    await app.fetchGenres("all");
    const genres = app.getState().genresProgress;
    assert.match(genres.message, /Genres added for 1 song\./);
    assert.match(genres.message, /No genre found for 1 song\./);
    assert.match(genres.message, /1 song left to check\. Try again to continue\./);
    assert.deepEqual(genres.failures, ["genre failed"]);

    await app.fetchLyrics("all");
    const lyrics = app.getState().lyricsProgress;
    assert.match(lyrics.message, /Lyrics added for 1 song\./);
    assert.match(lyrics.message, /1 song has lyrics that follow the music\./);
    assert.match(lyrics.message, /No lyrics found for 1 song\./);
    assert.match(lyrics.message, /1 problem while looking for lyrics\./);
    assert.deepEqual(lyrics.failures, ["lyrics failed"]);
  } finally {
    globalThis.__testIpc.fetchCovers = originalCovers;
    globalThis.__testIpc.fetchGenres = originalGenres;
    globalThis.__testIpc.fetchLyrics = originalLyrics;
    scanTracks = [];
  }
});

test("import results retain lookup failures without tagging linked originals", async () => {
  const originalImport = globalThis.__testIpc.importPickedFiles;
  const originalCovers = globalThis.__testIpc.fetchCovers;
  const originalGenres = globalThis.__testIpc.fetchGenres;
  scanTracks = [{
    id: "new", title: "Song", path: "song.wav", relativePath: "songs/new/audio.wave-link",
    durationMs: 1000, artist: null, album: null, genre: null,
  }];
  globalThis.__testIpc.importPickedFiles = async () => ({
    ...outcome(), songs: 1, duplicates: 2, images: 1, lyrics: 1, trackIds: ["new"], errors: [],
  });
  globalThis.__testIpc.fetchCovers = async () => { throw new Error("Connection unavailable"); };
  let genresCalled = false;
  globalThis.__testIpc.fetchGenres = async () => { genresCalled = true; };
  try {
    await app.importPickedFiles();
    const message = app.getState().localImportResult;
    assert.match(message, /1 song imported\. 2 songs already in your library\./);
    assert.match(message, /Cover art added for 1 song\. Lyrics added for 1 song\./);
    assert.match(message, /Could not finish looking for cover art: Connection unavailable/);
    assert.equal(genresCalled, false);
    assert.equal(app.getState().coversProgress.phase, "failed");
  } finally {
    globalThis.__testIpc.importPickedFiles = originalImport;
    globalThis.__testIpc.fetchCovers = originalCovers;
    globalThis.__testIpc.fetchGenres = originalGenres;
    scanTracks = [];
  }
});

test("partial playlist downloads retain the results and error details", async () => {
  const originalDownload = globalThis.__testIpc.downloadPlaylist;
  globalThis.__testIpc.downloadPlaylist = async () => ({
    ...outcome(), songs: 1, duplicates: 2, errors: ["Song could not be downloaded"],
  });
  try {
    await app.downloadPending("playlist", []);
    const progress = app.getState().downloadProgress;
    assert.equal(progress.phase, "failed");
    assert.equal(progress.message, "1 song downloaded. 2 songs already in your library. 1 problem encountered. Check the download details.");
    assert.deepEqual(progress.failures, ["Song could not be downloaded"]);
  } finally {
    globalThis.__testIpc.downloadPlaylist = originalDownload;
  }
});

test("playlist downloads immediately replace pending rows with resolved songs", async () => {
  const originalDownload = globalThis.__testIpc.downloadPlaylist;
  const originalScan = globalThis.__testIpc.scanLibrary;
  const pending = {
    id: "waiting-song", title: "Waiting", artists: ["Artist"], album: "Album",
    albumArtist: "Artist", genres: [], isrc: "", coverUrl: null, coverPath: null,
    releaseDate: "", trackNumber: null, discNumber: null, durationMs: 1000,
  };
  const unresolved = {
    id: "download-playlist", name: "Generated", kind: "generated",
    entries: [pending.id], trackIds: [], pending: [pending], createdAt: 0,
  };
  const resolved = {
    ...unresolved, entries: ["downloaded-song"], trackIds: ["downloaded-song"], pending: [],
  };
  const track = {
    id: "downloaded-song", title: "Waiting", path: "song", durationMs: 1000,
    artist: "Artist", album: "Album", genre: null,
  };
  backend.playlists = [unresolved];
  listeners.get("state-changed")({ payload: null });
  await tick();
  assert.equal(app.getState().pendingById.has(pending.id), true);

  const scan = deferred();
  globalThis.__testIpc.scanLibrary = () => scan.promise;
  globalThis.__testIpc.downloadPlaylist = async () => {
    listeners.get("library-landed")({ payload: [track] });
    backend.playlists = [resolved];
    return { ...outcome(), songs: 1, errors: [], state: clone(backend) };
  };

  try {
    const downloading = app.downloadPending(unresolved.id, []);
    await tick();
    assert.deepEqual(app.getState().playlists[0].entries, [track.id]);
    assert.equal(app.getState().pendingById.has(pending.id), false);
    assert.deepEqual(app.getState().collections.find(({ id }) => id === unresolved.id).entries, [track.id]);

    scan.resolve({ changed: [track], removed: [], root: "", skipped: 0, errors: [] });
    await downloading;
  } finally {
    globalThis.__testIpc.downloadPlaylist = originalDownload;
    globalThis.__testIpc.scanLibrary = originalScan;
    backend.playlists = [];
    listeners.get("state-changed")({ payload: null });
    await tick();
  }
});

test("repair results retain song-information refresh errors", async () => {
  const originalRead = globalThis.__testIpc.rereadTags;
  const originalCovers = globalThis.__testIpc.fetchCovers;
  const originalGenres = globalThis.__testIpc.fetchGenres;
  scanTracks = [{ id: "repair", title: "Song", path: "song", durationMs: 1000, artist: null, album: null, genre: null }];
  await app.rescan(true);
  globalThis.__testIpc.rereadTags = async () => { throw new Error("Read failed"); };
  globalThis.__testIpc.fetchCovers = async () => ({
    restored: 0, tagged: 0, embedded: 0, online: 0, skipped: 1, untagged: 0, missing: 0, errors: [],
  });
  globalThis.__testIpc.fetchGenres = async () => ({
    tagged: 0, skipped: 1, untagged: 0, missing: 0, paused: 0, gaveUp: false, remaining: 0, errors: [],
  });
  try {
    await app.fixTagsAndCovers();
    assert.match(app.getState().notice, /Could not refresh song information: Read failed\./);
    assert.match(app.getState().notice, /1 song already had cover art\./);
    assert.match(app.getState().notice, /1 song already had a genre\./);
  } finally {
    globalThis.__testIpc.rereadTags = originalRead;
    globalThis.__testIpc.fetchCovers = originalCovers;
    globalThis.__testIpc.fetchGenres = originalGenres;
    scanTracks = [];
  }
});

test("audiobook normalisation responds to settings and identification changes during playback", async () => {
  const save = async (patch) => {
    const index = writes.length;
    const pending = app.updateSettings(patch);
    await tick();
    completeWrite(index);
    await pending;
  };
  await save({
    normalizeVolume: true,
    audiobookIgnoreNormalisation: false,
    audiobookExtensions: ["m4b"],
    audiobookMatchMode: "all",
    audiobookIdentifyByGenre: true,
    audiobookIdentifyByLength: false,
  });
  const track = {
    id: "book-processing", title: "Book", path: "book.m4b",
    relativePath: "songs/book-processing/audio.wave-link", audioExtension: "m4b",
    durationMs: 120000, artist: null, album: null, genre: null, lufs: -8, peak: null,
  };
  app.getState().tracksById.set(track.id, track);
  document.hidden = true;
  app.player.setQueue(null, "", [track.id], track.id, true);
  const audio = globalThis.Audio.instances.at(-1);
  assert.ok(Math.abs(audio.volume - 10 ** (-6 / 20)) < 0.001);

  await save({ audiobookIgnoreNormalisation: true });
  assert.ok(Math.abs(audio.volume - 10 ** (-6 / 20)) < 0.001);
  await save({ audiobookMatchMode: "any" });
  assert.equal(audio.volume, 1);
  await save({ audiobookMatchMode: "all" });
  assert.ok(Math.abs(audio.volume - 10 ** (-6 / 20)) < 0.001);
  await save({ audiobookMatchMode: "any" });
  assert.equal(audio.volume, 1);
  await save({ audiobookExtensions: [] });
  assert.ok(Math.abs(audio.volume - 10 ** (-6 / 20)) < 0.001);
  await save({ audiobookExtensions: ["m4b"], normalizeVolume: false });
  assert.equal(audio.volume, 1);
  document.hidden = false;
});

test("audiobook collections seek chapters and resume from other playback contexts", async () => {
  const save = async (patch) => {
    const index = writes.length;
    const pending = app.updateSettings(patch);
    await tick();
    completeWrite(index);
    await pending;
  };
  const originalChapters = globalThis.__testIpc.audiobookChapters;
  globalThis.__testIpc.audiobookChapters = async () => [
    { startMs: 0, title: "Opening" },
    { startMs: 30000, title: "Second" },
  ];
  scanTracks = [
    { id: "resume-book", title: "The Book", path: "book.m4b", audioExtension: "m4b", durationMs: 120000, artist: null, album: null, genre: "Audiobook" },
    { id: "resume-song", title: "Song", path: "song.mp3", audioExtension: "mp3", durationMs: 120000, artist: null, album: null, genre: null },
  ];
  document.hidden = true;
  try {
    await save({
      audiobookChapters: true, audiobookChaptersEnabled: true, audiobookMatchMode: "all",
      audiobookIdentifyByGenre: true, audiobookIdentifyByLength: false, audiobookExtensions: ["m4b"],
      resumeCollections: false,
    });
    await app.rescan(true);
    const id = "audiobook:resume-book";
    assert.equal(app.collectionById(id)?.name, "The Book");
    assert.deepEqual(app.collectionById("artist:")?.trackIds, ["resume-song"]);
    await save({ audiobooksInAutomaticCollections: true });
    assert.deepEqual(app.collectionById("artist:")?.trackIds, ["resume-song", "resume-book"]);
    await save({ audiobooksInAutomaticCollections: false });
    assert.deepEqual(app.collectionById("artist:")?.trackIds, ["resume-song"]);
    await save({ audiobookMatchMode: "off" });
    assert.deepEqual(app.collectionById("artist:")?.trackIds, ["resume-song", "resume-book"]);
    await save({ audiobookMatchMode: "all" });
    assert.deepEqual(app.collectionById("artist:")?.trackIds, ["resume-song"]);
    await app.loadAudiobookChapters(app.trackById("resume-book"));
    app.playAudiobookChapter(id, 1);
    assert.deepEqual([...app.player.snapshot().order], ["resume-book"]);
    assert.ok(Math.abs(app.player.positionMs - 30000) < 100);

    app.player.seek(47000);
    app.playFromCollection("all", "resume-song");
    app.playCollection(id);
    assert.deepEqual([...app.player.snapshot().order], ["resume-book"]);
    assert.ok(Math.abs(app.player.positionMs - 47000) < 100);

    app.playFromCollection("all", "resume-book");
    app.player.seek(65000);
    app.player.playTrack("resume-song");
    app.playCollection(id);
    assert.ok(Math.abs(app.player.positionMs - 65000) < 100);

    await save({ audiobookChapters: false });
    assert.equal(app.collectionById(id), undefined);
    await save({ audiobookChapters: true });
    assert.equal(app.collectionById(id)?.name, "The Book");
  } finally {
    globalThis.__testIpc.audiobookChapters = originalChapters;
    scanTracks = [];
    document.hidden = false;
  }
});
