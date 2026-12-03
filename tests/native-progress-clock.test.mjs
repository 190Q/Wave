import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { userAgent: "Android" },
});
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.HTMLMediaElement = { HAVE_METADATA: 1 };
globalThis.Audio = class {
  paused = true;
  ended = false;
  seeking = false;
  currentTime = 0;
  duration = 120;
  readyState = 1;
  src = "";
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() { this.src = ""; }
  load() {}
  pause() { this.paused = true; }
};

let now = 0;
let nextFrame = 0;
const frames = new Map();
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (callback) => {
  frames.set(++nextFrame, callback);
  return nextFrame;
};
globalThis.window = {
  setTimeout() { return 1; },
  clearTimeout() {},
  cancelAnimationFrame(id) { frames.delete(id); },
};

function step(time) {
  now = time;
  const pending = [...frames.values()];
  frames.clear();
  for (const callback of pending) callback(time);
}

const report = (patch = {}) => ({
  command: null, currentId: "one", sourceId: null, sourceName: "", order: ["one"],
  sourceOrder: ["one"], cursor: 0, positionMs: 10000, durationMs: 120000,
  playing: true, shuffle: false, repeat: "off", volume: 70, muted: false, ...patch,
});
let linuxStatus;
let linuxListener;
globalThis.__progressClock = {
  listen: async (_name, listener) => { linuxListener = listener; return () => {}; },
  state: async () => linuxStatus,
  command: async (command) => {
    linuxStatus = {
      ...linuxStatus,
      report: { ...linuxStatus.report, positionMs: command.value },
      revision: linuxStatus.revision + 1,
    };
    return linuxStatus;
  },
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
    name: "native-progress-clock-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "@tauri-apps/api/event") return "\0progress-events";
      if (source === "./ipc" && /[\\/]linux-native-audio\.ts$/.test(importer ?? "")) return "\0progress-ipc";
    },
    load(id) {
      if (id === "\0progress-events") return "export const listen = (...args) => globalThis.__progressClock.listen(...args);";
      if (id === "\0progress-ipc") {
        return "export const linuxNativePlaybackState = () => globalThis.__progressClock.state(); export const linuxNativePlaybackCommand = (command) => globalThis.__progressClock.command(command); export const linuxNativePlaybackSync = () => Promise.reject();";
      }
    },
  }],
});
after(() => vite.close());
const { AndroidAudioEngine } = await vite.ssrLoadModule("/src/lib/android-audio.ts");
const { LinuxNativeAudioEngine } = await vite.ssrLoadModule("/src/lib/linux-native-audio.ts");
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");
const activity = await vite.ssrLoadModule("/src/lib/activity.ts");

for (const platform of ["Android", "Linux"]) {
  test(`${platform} progress advances between native reports and stops when inactive`, async () => {
    now = 0;
    frames.clear();
    let engine;
    let update;
    let acknowledgeSeek;
    if (platform === "Android") {
      const messages = [];
      const snapshot = (patch = {}) => ({
        type: "state", available: true, live: true, currentId: "one", path: "/one",
        positionMs: 10000, durationMs: 120000, playing: true, ...patch,
      });
      const bridge = {
        onmessage: null,
        postMessage(data) {
          const message = JSON.parse(data);
          messages.push(message);
          if (message.type === "connect") this.emit(snapshot({ type: "snapshot" }));
        },
        emit(message) { this.onmessage({ data: JSON.stringify(message) }); },
      };
      window.waveNativePlayback = bridge;
      engine = new AndroidAudioEngine({}, () => {});
      await engine.connect();
      update = (patch) => bridge.emit(snapshot(patch));
      acknowledgeSeek = () => update({ positionMs: 45000, commandId: messages.at(-1).commandId });
    } else {
      linuxStatus = { active: true, reason: null, report: report(), revision: 1 };
      engine = new LinuxNativeAudioEngine();
      await engine.connect();
      update = (patch) => {
        linuxStatus = { ...linuxStatus, report: { ...linuxStatus.report, ...patch }, revision: linuxStatus.revision + 1 };
        linuxListener({ payload: linuxStatus });
      };
      acknowledgeSeek = async () => { await new Promise((resolve) => setImmediate(resolve)); };
    }

    const player = new Player(engine, () => ({ path: "/one", durationMs: 120000, gain: 1 }));
    engine.onState((state) => {
      const current = platform === "Android" ? state : state.report;
      player.followNative(current.currentId, current.playing);
    });
    const progress = [];
    const heard = [];
    let unsubscribe = player.onProgress((position) => progress.push(position));
    player.onListening((elapsed) => heard.push(elapsed));
    player.restore({
      sourceId: null, sourceName: "", sourceOrder: ["one"], order: ["one"], cursor: 0,
      positionMs: 10000, shuffle: false, repeat: "off", muted: false,
    }, { playing: true });

    const heardCount = heard.length;
    step(150);
    assert.equal(progress.at(-1), 10150);
    step(700);
    assert.equal(progress.at(-1), 10700);
    step(2500);
    assert.equal(progress.at(-1), 12500);
    assert.equal(heard.length, heardCount);

    update({ positionMs: 13000 });
    step(2600);
    assert.equal(progress.at(-1), 13100);
    activity.setBackground(true);
    assert.equal(frames.size, 0);
    now = 4200;
    activity.setBackground(false);
    assert.equal(progress.at(-1), 14700);
    assert.equal(frames.size, 1);

    unsubscribe();
    assert.equal(frames.size, 0);
    unsubscribe = player.onProgress((position) => progress.push(position));
    player.seek(45000);
    await acknowledgeSeek();
    step(4250);
    assert.equal(progress.at(-1), 45050);

    now = 4300;
    update({ positionMs: 45100, playing: false });
    assert.equal(player.snapshot().playing, false);
    assert.equal(progress.at(-1), 45100);
    assert.equal(frames.size, 0);
    update({ positionMs: 45100, playing: true });
    step(4400);
    assert.equal(progress.at(-1), 45200);
    unsubscribe();
    assert.equal(frames.size, 0);
  });
}
