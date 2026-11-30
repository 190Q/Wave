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

const { CutAudioPreview } = await vite.ssrLoadModule("/src/lib/audio.ts");

function environment(t) {
  const originalContext = globalThis.AudioContext;
  const originalFetch = globalThis.fetch;
  const contexts = [];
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
  t.after(() => {
    globalThis.AudioContext = originalContext;
    globalThis.fetch = originalFetch;
  });
  const element = {
    paused: true,
    srcObject: null,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    removeAttribute() {},
  };
  return { element, context: () => contexts[0] };
}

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
