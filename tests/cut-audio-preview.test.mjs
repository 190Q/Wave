import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());

const { AudioEngine, CutAudioPreview } = await vite.ssrLoadModule("/src/lib/audio.ts");

function environment(t) {
  const keys = ["AudioContext", "fetch", "window", "document", "Audio"];
  const saved = new Map(keys.map((key) => [key, globalThis[key]]));
  const contexts = [];
  const intervals = new Map();
  let intervalId = 0;
  globalThis.AudioContext = class {
    currentTime = 0;
    nodes = [];
    closed = false;
    constructor() { contexts.push(this); }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    createBufferSource() {
      const node = {
        playbackRate: { value: 1 },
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
    close() { this.closed = true; return Promise.resolve(); }
  };
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) });
  globalThis.window = {
    setInterval(callback) {
      intervals.set(++intervalId, callback);
      return intervalId;
    },
    clearInterval(id) { intervals.delete(id); },
  };
  globalThis.document = { hidden: false, addEventListener() {} };
  globalThis.Audio = class {
    listeners = new Map();
    paused = true;
    ended = false;
    seeking = false;
    volume = 0;
    muted = false;
    addEventListener(name, callback) { this.listeners.set(name, callback); }
    removeEventListener(name, callback) {
      if (this.listeners.get(name) === callback) this.listeners.delete(name);
    }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
  };
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  const element = {
    paused: true,
    srcObject: null,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    removeAttribute() {},
  };
  return {
    element,
    context: () => contexts[0],
    tickTimeUpdates() {
      for (const callback of intervals.values()) callback();
    },
    activeTimeUpdates: () => intervals.size,
  };
}

test("cut playback sends time updates through the audio engine clock", async (t) => {
  const env = environment(t);
  const engine = new AudioEngine();
  const updates = [];
  engine.onTimeUpdate(() => updates.push(engine.positionMs));
  engine.load("http://127.0.0.1:1234/song", {
    autoplay: true,
    audioCuts: [{ startMs: 2000, endMs: 4000 }],
  });
  await new Promise((resolve) => setImmediate(resolve));

  env.context().currentTime = 1;
  env.tickTimeUpdates();
  assert.deepEqual(updates, [1000]);

  engine.unload();
  assert.equal(env.activeTimeUpdates(), 0);
});

test("schedules every retained segment on the audio clock and maps seeks", async (t) => {
  const env = environment(t);
  let ended = 0;
  const preview = new CutAudioPreview(env.element, { onEnded: () => { ended += 1; } });
  await preview.load("http://127.0.0.1:1234/song", [
    { startMs: 2000, endMs: 4000 }, { startMs: 7000, endMs: 8000 },
  ]);
  assert.equal(preview.durationMs, 7000);
  await preview.play();
  const context = env.context();
  assert.deepEqual(context.nodes.map((node) => node.started), [[0, 0, 2], [2, 4, 3], [5, 8, 2]]);
  context.currentTime = 3;
  assert.equal(preview.positionMs, 3000);
  preview.seek(5000);
  assert.deepEqual(context.nodes.slice(3).map((node) => node.started), [[3, 8, 2]]);
  assert.ok(context.nodes.slice(0, 3).every((node) => node.stopped));
  context.nodes[3].onended();
  assert.equal(preview.positionMs, 7000);
  assert.equal(ended, 1);
  assert.equal(preview.playing, false);
  preview.dispose();
  assert.equal(context.closed, false);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(context.closed, true);
  assert.equal(env.element.srcObject, null);
});

test("live cuts preserve the source position and replace scheduled segments", async (t) => {
  const env = environment(t);
  const preview = new CutAudioPreview(env.element);
  await preview.load("http://127.0.0.1:1234/song", []);
  await preview.play();
  const context = env.context();
  context.currentTime = 4;
  preview.setCuts([{ startMs: 1000, endMs: 3000 }]);
  assert.equal(preview.positionMs, 2000);
  assert.equal(preview.durationMs, 8000);
  assert.deepEqual(context.nodes[1].started, [4, 4, 6]);
  context.currentTime = 5;
  preview.pause();
  assert.equal(preview.positionMs, 3000);
  assert.equal(env.element.paused, true);
  preview.dispose();
});

test("rate changes preserve position and schedule retained segments at the correct speed", async (t) => {
  const env = environment(t);
  let ended = 0;
  const preview = new CutAudioPreview(env.element, { onEnded: () => { ended += 1; } });
  await preview.load("http://127.0.0.1:1234/song", [
    { startMs: 2000, endMs: 4000 }, { startMs: 7000, endMs: 8000 },
  ]);
  await preview.play();
  const context = env.context();
  assert.ok(context.nodes.every((node) => node.playbackRate.value === 1));
  const staleEnded = context.nodes.at(-1).onended;
  context.currentTime = 1;
  for (const rate of [0, -1, NaN, Infinity, -Infinity, 1]) preview.setPlaybackRate(rate);
  assert.equal(context.nodes.length, 3);
  assert.equal(preview.positionMs, 1000);

  preview.setPlaybackRate(2);
  assert.equal(preview.positionMs, 1000);
  assert.ok(context.nodes.slice(0, 3).every((node) => node.stopped));
  assert.deepEqual(context.nodes.slice(3).map((node) => node.started), [
    [1, 1, 1], [1.5, 4, 3], [3, 8, 2],
  ]);
  assert.ok(context.nodes.slice(3).every((node) => node.playbackRate.value === 2));
  staleEnded();
  assert.equal(preview.playing, true);
  assert.equal(ended, 0);

  context.currentTime = 2.25;
  assert.equal(preview.positionMs, 3500);
  preview.setPlaybackRate(0.5);
  assert.equal(preview.positionMs, 3500);
  assert.deepEqual(context.nodes.slice(6).map((node) => node.started), [
    [2.25, 5.5, 1.5], [5.25, 8, 2],
  ]);
  assert.ok(context.nodes.slice(6).every((node) => node.playbackRate.value === 0.5));

  context.currentTime = 3.25;
  assert.equal(preview.positionMs, 4000);
  preview.seek(5000);
  assert.deepEqual(context.nodes.at(-1).started, [3.25, 8, 2]);
  context.currentTime = 4.25;
  preview.pause();
  assert.equal(preview.positionMs, 5500);
  const count = context.nodes.length;
  context.currentTime = 6;
  preview.setPlaybackRate(2);
  assert.equal(preview.positionMs, 5500);
  assert.equal(context.nodes.length, count);
  await preview.play();
  assert.deepEqual(context.nodes.at(-1).started, [6, 8.5, 1.5]);
  assert.equal(context.nodes.at(-1).playbackRate.value, 2);
  context.currentTime = 6.5;
  assert.equal(preview.positionMs, 6500);
  assert.equal(preview.playing, true);
  context.currentTime = 6.75;
  context.nodes.at(-1).onended();
  assert.equal(preview.positionMs, 7000);
  assert.equal(preview.playing, false);
  assert.equal(ended, 1);
  await preview.play();
  preview.seek(preview.durationMs);
  preview.setPlaybackRate(0.5);
  await Promise.resolve();
  assert.equal(preview.positionMs, 7000);
  assert.equal(preview.playing, false);
  assert.equal(ended, 2);
  preview.dispose();
});

test("live cut changes preserve source position at a non-default rate", async (t) => {
  const env = environment(t);
  const preview = new CutAudioPreview(env.element);
  await preview.load("http://127.0.0.1:1234/song", []);
  preview.setPlaybackRate(2);
  await preview.play();
  const context = env.context();
  context.currentTime = 2;
  preview.setCuts([{ startMs: 1000, endMs: 3000 }]);
  assert.equal(preview.positionMs, 2000);
  assert.deepEqual(context.nodes[1].started, [2, 4, 6]);
  assert.equal(context.nodes[1].playbackRate.value, 2);
  context.currentTime = 2.5;
  preview.pause();
  assert.equal(preview.positionMs, 3000);
  preview.dispose();
});

test("rate and seek changes made while loading apply when playback starts", async (t) => {
  const env = environment(t);
  let finishFetch;
  globalThis.fetch = () => new Promise((resolve) => { finishFetch = resolve; });
  const preview = new CutAudioPreview(env.element);
  const loading = preview.load("http://127.0.0.1:1234/song", [
    { startMs: 2000, endMs: 4000 }, { startMs: 7000, endMs: 8000 },
  ]);
  const playing = preview.play();
  preview.seek(500);
  preview.setPlaybackRate(0.5);
  finishFetch({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) });
  await Promise.all([loading, playing]);
  const context = env.context();
  assert.equal(preview.positionMs, 500);
  assert.deepEqual(context.nodes.map((node) => node.started), [
    [0, 0.5, 1.5], [3, 4, 3], [9, 8, 2],
  ]);
  assert.ok(context.nodes.every((node) => node.playbackRate.value === 0.5));
  preview.dispose();
});

test("failed decoding never falls back to uncut audio", async (t) => {
  const env = environment(t);
  let error;
  const preview = new CutAudioPreview(env.element, { onError: (value) => { error = value; } });
  env.context().decodeAudioData = () => Promise.reject(new Error("unsupported codec"));
  await assert.rejects(preview.load("http://127.0.0.1:1234/song", [{ startMs: 1000, endMs: 2000 }]), /unsupported codec/);
  await assert.rejects(preview.play(), /unsupported codec/);
  assert.equal(error.message, "unsupported codec");
  assert.equal(env.element.paused, true);
  assert.equal(env.context().nodes.length, 0);
  preview.dispose();
});
