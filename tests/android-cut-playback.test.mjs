import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const visibilityListeners = [];
const intervals = new Map();
let intervalId = 0;
globalThis.document = {
  hidden: false,
  addEventListener(type, listener) {
    if (type === "visibilitychange") visibilityListeners.push(listener);
  },
};
globalThis.window = {
  setTimeout,
  clearTimeout,
  setInterval(callback) {
    intervals.set(++intervalId, callback);
    return intervalId;
  },
  clearInterval(id) { intervals.delete(id); },
  cancelAnimationFrame() {},
};
globalThis.requestAnimationFrame = () => 1;
globalThis.Audio = class {
  paused = true;
  ended = false;
  seeking = false;
  volume = 1;
  addEventListener() {}
  removeEventListener() {}
  removeAttribute() {}
  pause() { this.paused = true; }
  load() {}
};

const contexts = [];
globalThis.AudioContext = class {
  currentTime = 0;
  nodes = [];
  constructor() { contexts.push(this); }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  createBufferSource() {
    const node = {
      connect() {},
      disconnect() {},
      start(...args) { this.started = args; },
      stop() { this.stopped = true; },
      onended: null,
    };
    this.nodes.push(node);
    return node;
  }
  decodeAudioData() { return Promise.resolve({ duration: 10 }); }
  resume() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
};

const fetched = [];
globalThis.fetch = async (path) => {
  fetched.push(path);
  return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) };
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
const { AndroidAudioEngine, nextForegroundCut } = await vite.ssrLoadModule("/src/lib/android-audio.ts");

test("cut tracks use scheduled foreground audio and restore the native queue", async () => {
  const messages = [];
  let paused = 0;
  let states = 0;
  let updates = 0;
  const bridge = {
    onmessage: null,
    postMessage(data) {
      const message = JSON.parse(data);
      messages.push(message);
      if (message.type === "connect") this.emit({ type: "snapshot", available: false });
    },
    emit(message) { this.onmessage({ data: JSON.stringify(message) }); },
  };
  window.waveNativePlayback = bridge;
  const engine = new AndroidAudioEngine({ onPause: () => { paused += 1; } }, () => {}, () => "http://127.0.0.1:1234/source");
  await engine.connect();
  engine.onState(() => { states += 1; });
  engine.onTimeUpdate(() => { updates += 1; });
  const queue = {
    type: "queue",
    tracks: [{ id: "edited", path: "/edited" }, { id: "native", path: "/native" }],
    playback: { order: ["edited", "native"], cursor: 0 },
  };
  engine.send(queue);
  engine.load("/edited", {
    autoplay: true, positionMs: 1000, sourceDurationMs: 10000,
    audioCuts: [{ startMs: 2000, endMs: 4000 }, { startMs: 7000, endMs: 8000 }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  const context = contexts.at(-1);
  assert.equal(messages.at(-1).type, "clear");
  assert.equal(context.nodes.length, 0);
  bridge.emit({ type: "state", commandId: messages.at(-1).commandId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetched.at(-1), "http://127.0.0.1:1234/source");
  assert.equal(engine.durationMs, 7000);
  assert.equal(engine.positionMs, 1000);
  assert.deepEqual(context.nodes.map((node) => node.started), [[0, 1, 1], [1, 4, 3], [4, 8, 2]]);
  context.currentTime = 1;
  for (const callback of intervals.values()) callback();
  assert.equal(engine.positionMs, 2000);
  assert.equal(updates, 1);
  bridge.emit({ type: "state", currentId: "old", path: "/old", playing: true });
  assert.equal(states, 0);

  engine.seek(5000);
  assert.equal(engine.positionMs, 5000);
  assert.deepEqual(context.nodes.at(-1).started, [1, 8, 2]);
  document.hidden = true;
  for (const listener of visibilityListeners) listener();
  assert.equal(engine.isPlaying, false);
  assert.equal(paused, 1);
  assert.ok(context.nodes.every((node) => node.stopped));
  assert.equal(intervals.size, 0);
  document.hidden = false;

  const updated = { ...queue, playback: { ...queue.playback, cursor: 0 } };
  engine.send(updated);
  assert.equal(messages.at(-1).type, "clear");
  engine.load("/native", { positionMs: 500, mediaType: "audiobook" });
  assert.deepEqual(messages.slice(-2), [
    { ...updated, playback: { ...updated.playback, cursor: 1, positionMs: 500 } },
    { type: "load", path: "/native", positionMs: 500, autoplay: false, audioCuts: [], mediaType: "audiobook", commandId: 2 },
  ]);
});

test("a missing foreground stream never plays the original", () => {
  const messages = [];
  let errors = 0;
  window.waveNativePlayback = { postMessage: (data) => messages.push(JSON.parse(data)), onmessage: null };
  const engine = new AndroidAudioEngine({ onError: () => { errors += 1; } }, () => {}, () => null);
  engine.load("/unavailable", { autoplay: true, audioCuts: [{ startMs: 1, endMs: 2 }] });
  assert.equal(errors, 1);
  assert.equal(messages.at(-1).type, "clear");
  assert.equal(messages.some((message) => message.type === "load"), false);
});

test("a native end hands the next cut to the foreground and ignores the native guard error", async () => {
  const cuts = [{ startMs: 2000, endMs: 4000 }];
  const tracks = new Map([["cut", { audioCuts: cuts }]]);
  const playback = { order: ["native", "cut"], cursor: 0, repeat: "off" };
  const messages = [];
  let errors = 0;
  const bridge = {
    onmessage: null,
    postMessage(data) {
      const message = JSON.parse(data);
      messages.push(message);
      if (message.type === "connect") this.emit({ type: "snapshot", available: false });
    },
    emit(message) { this.onmessage({ data: JSON.stringify(message) }); },
  };
  window.waveNativePlayback = bridge;
  const engine = new AndroidAudioEngine({ onError: () => { errors += 1; } }, () => {
    if (nextForegroundCut(playback, (id) => tracks.get(id))) {
      engine.load("/cut", { autoplay: true, audioCuts: cuts });
    }
  }, () => "http://127.0.0.1:1234/source");
  await engine.connect();
  bridge.emit({ type: "ended" });
  bridge.emit({ type: "error" });
  bridge.emit({ type: "state", commandId: messages.at(-1).commandId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors, 0);
  assert.equal(engine.isPlaying, true);
  assert.equal(messages.at(-1).type, "clear");
  assert.equal(nextForegroundCut({ ...playback, cursor: 1 }, (id) => tracks.get(id)), false);
  assert.equal(nextForegroundCut(playback, () => ({ audioCuts: cuts, audioCutError: "invalid" })), false);
  engine.unload();
});

test("switching away before clear acknowledgement cannot start the cut", async () => {
  const messages = [];
  const bridge = {
    onmessage: null,
    postMessage(data) {
      const message = JSON.parse(data);
      messages.push(message);
      if (message.type === "connect") this.emit({ type: "snapshot", available: false });
    },
    emit(message) { this.onmessage({ data: JSON.stringify(message) }); },
  };
  window.waveNativePlayback = bridge;
  const engine = new AndroidAudioEngine({}, () => {}, () => "http://127.0.0.1:1234/source");
  await engine.connect();
  engine.load("/cut", { autoplay: true, audioCuts: [{ startMs: 2000, endMs: 4000 }] });
  const clear = messages.at(-1);
  await new Promise((resolve) => setImmediate(resolve));
  const context = contexts.at(-1);
  assert.equal(context.nodes.length, 0);
  engine.load("/native");
  bridge.emit({ type: "state", commandId: clear.commandId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.nodes.length, 0);
  assert.equal(messages.at(-1).path, "/native");
});

test("a missing clear acknowledgement fails without starting cut playback", async () => {
  const messages = [];
  let errors = 0;
  let timeout;
  const previousSetTimeout = window.setTimeout;
  const previousClearTimeout = window.clearTimeout;
  window.waveNativePlayback = { postMessage: (data) => messages.push(JSON.parse(data)), onmessage: null };
  const engine = new AndroidAudioEngine({ onError: () => { errors += 1; } }, () => {}, () => "http://127.0.0.1:1234/source");
  window.setTimeout = (callback) => { timeout = callback; return 1; };
  window.clearTimeout = () => {};
  try {
    engine.load("/cut", { autoplay: true, audioCuts: [{ startMs: 2000, endMs: 4000 }] });
    await new Promise((resolve) => setImmediate(resolve));
    const context = contexts.at(-1);
    assert.equal(context.nodes.length, 0);
    timeout();
    assert.equal(errors, 1);
    assert.equal(engine.isPlaying, false);
    assert.equal(context.nodes.length, 0);
    assert.equal(messages.at(-1).type, "clear");
  } finally {
    window.setTimeout = previousSetTimeout;
    window.clearTimeout = previousClearTimeout;
  }
});
