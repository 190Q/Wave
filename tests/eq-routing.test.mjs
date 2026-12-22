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
const { EqChain } = await vite.ssrLoadModule("/src/lib/eq.ts");

class FakeNode {
  responseCalls = 0;
  connections = new Set();
  gain = { value: 1 };
  frequency = { value: 0 };
  Q = { value: 0 };
  threshold = { value: 0 };
  knee = { value: 0 };
  ratio = { value: 0 };
  attack = { value: 0 };
  release = { value: 0 };
  connect(node) { this.connections.add(node); return node; }
  disconnect() { this.connections.clear(); }
  getFrequencyResponse(_freqs, magnitudes) { this.responseCalls += 1; magnitudes.fill(2); }
}

class FakeContext {
  static instances = [];
  state = "suspended";
  sampleRate = 48000;
  destination = new FakeNode();
  sources = [];
  sourceNodes = [];
  gains = [];
  filters = [];
  limiters = [];
  analysers = [];
  onstatechange = null;

  constructor(options) {
    this.options = options;
    if (options?.sampleRate) this.sampleRate = options.sampleRate;
    FakeContext.instances.push(this);
  }
  createGain() { const gain = new FakeNode(); this.gains.push(gain); return gain; }
  createDynamicsCompressor() { const node = new FakeNode(); this.limiters.push(node); return node; }
  createAnalyser() { const node = new FakeNode(); this.analysers.push(node); return node; }
  createBiquadFilter() { const filter = new FakeNode(); this.filters.push(filter); return filter; }
  createMediaElementSource(element) {
    if (element.fail) throw new Error("cannot route");
    this.sources.push(element);
    const node = new FakeNode();
    this.sourceNodes.push(node);
    return node;
  }
  resume() {
    return new Promise((resolve, reject) => {
      this.finishResume = () => { this.state = "running"; this.onstatechange?.(); resolve(); };
      this.rejectResume = reject;
    });
  }
  suspend() {
    return Promise.resolve().then(() => { this.state = "suspended"; this.onstatechange?.(); });
  }
  close() { this.state = "closed"; return Promise.resolve(); }
}

globalThis.AudioContext = FakeContext;
globalThis.window = {};

const settings = (enabled = true) => ({
  eqEnabled: enabled,
  eqBands: [],
  eqLimiter: false,
  eqAutoPreamp: false,
  eqPreampDb: 0,
});

test("the equalizer uses the requested playback latency without starting for disabled EQ", () => {
  const before = FakeContext.instances.length;
  const eq = new EqChain({ latencyHint: "playback" });
  eq.apply(settings(false));
  assert.equal(FakeContext.instances.length, before);
  eq.apply(settings());
  const context = FakeContext.instances.at(-1);
  assert.deepEqual(context.options, { latencyHint: "playback" });
  assert.equal(context.analysers[0].fftSize, 2048);
  assert.equal(context.analysers[0].smoothingTimeConstant, 0.8);
  eq.apply(settings(false));
  assert.equal(context.state, "closed");
  eq.apply(settings());
  assert.notEqual(FakeContext.instances.at(-1), context);
});

test("the equalizer leaves the audio context defaults unchanged without options", () => {
  const eq = new EqChain();
  eq.apply(settings());
  assert.equal(FakeContext.instances.at(-1).options, undefined);
});

test("a fixed Automix sample rate routes desktop playback without enabling the equalizer", async () => {
  const eq = new EqChain({ latencyHint: "playback" });
  const first = { crossOrigin: "anonymous", paused: false };
  eq.attach(first);
  eq.apply({ ...settings(false), automix: { sampleRate: "96000" } });
  const context = FakeContext.instances.at(-1);
  assert.deepEqual(context.options, { latencyHint: "playback", sampleRate: 96000 });
  assert.equal(eq.canBypass, false);
  assert.equal(eq.live, false);
  context.finishResume();
  await Promise.resolve();
  assert.deepEqual(context.sources, [first]);

  eq.detach(first);
  eq.apply({ ...settings(false), automix: { sampleRate: "44100" } });
  const replacement = FakeContext.instances.at(-1);
  assert.notEqual(replacement, context);
  assert.equal(context.state, "closed");
  assert.deepEqual(replacement.options, { latencyHint: "playback", sampleRate: 44100 });

  const second = { crossOrigin: "anonymous", paused: false };
  eq.attach(second);
  replacement.finishResume();
  await Promise.resolve();
  assert.deepEqual(replacement.sources, [second]);
  assert.equal(eq.live, false);
});

test("Automatic and Not converted leave sample-rate routing to the system", () => {
  for (const sampleRate of ["automatic", "not-converted"]) {
    const before = FakeContext.instances.length;
    const eq = new EqChain();
    eq.apply({ ...settings(false), automix: { sampleRate } });
    assert.equal(eq.canBypass, true);
    assert.equal(FakeContext.instances.length, before);
  }
});

test("disabling or blocking EQ keeps a unity path without filters or limiter", async () => {
  for (const action of ["disable", "block"]) {
    const eq = new EqChain();
    const element = { crossOrigin: "anonymous", paused: false };
    const config = {
      ...settings(), eqLimiter: true, eqPreampDb: -6,
      eqBands: [{ id: "boost", kind: "peaking", freq: 1000, q: 1, gain: 6, enabled: true }],
    };
    eq.attach(element);
    eq.apply(config);
    const context = FakeContext.instances.at(-1);
    context.finishResume();
    await Promise.resolve();
    const [input, output, preamp] = context.gains;
    const [filter] = context.filters;
    const [limiter] = context.limiters;
    const [source] = context.sourceNodes;
    assert.deepEqual([...source.connections], [input]);
    assert.deepEqual([...input.connections], [filter]);
    assert.deepEqual([...filter.connections], [preamp]);
    assert.deepEqual([...preamp.connections], [limiter]);
    assert.ok(preamp.gain.value < 1);

    if (action === "disable") eq.apply({ ...config, eqEnabled: false });
    else eq.block("cors");
    assert.deepEqual([...source.connections], [input]);
    assert.deepEqual([...input.connections], [preamp]);
    assert.deepEqual([...preamp.connections], [output]);
    assert.deepEqual([...filter.connections], []);
    assert.deepEqual([...output.connections], [context.destination, context.analysers[0]]);
    assert.equal(preamp.gain.value, 1);
    assert.equal(eq.preampDb, 0);
    assert.equal(eq.live, false);

    if (action === "disable") {
      eq.apply(config);
      assert.deepEqual([...input.connections], [filter]);
      assert.deepEqual([...preamp.connections], [limiter]);
      assert.equal(context.sourceNodes.length, 1);
      assert.equal(eq.live, true);
    }
  }
});

test("the response is cached until the equalizer settings or availability change", () => {
  const eq = new EqChain();
  const band = { id: "boost", kind: "peaking", freq: 1000, q: 1, gain: 6, enabled: true };
  eq.apply({ ...settings(), eqBands: [band] });
  const context = FakeContext.instances.at(-1);
  const filter = context.filters[0];
  assert.equal(filter.responseCalls, 0);
  const response = eq.curve();
  assert.equal(filter.responseCalls, 1);
  assert.ok(response[0] > 0);
  assert.equal(eq.bandCurve("boost")[0], response[0]);
  assert.equal(eq.bandCurve("missing").length, 0);
  assert.equal(eq.curve(), response);
  assert.equal(filter.responseCalls, 1);

  eq.apply({ ...settings(), eqBands: [{ ...band, gain: 3 }] });
  eq.curve();
  assert.equal(filter.responseCalls, 2);
  eq.apply({ ...settings(), eqBands: [{ ...band, enabled: false }] });
  assert.equal(eq.bandCurve("boost").length, 0);
  eq.apply(settings(false));
  assert.equal(eq.curve().length, 0);
  assert.equal(filter.responseCalls, 2);
  eq.apply({ ...settings(), eqBands: [band] });
  const replacementFilter = FakeContext.instances.at(-1).filters[0];
  assert.ok(eq.curve()[0] > 0);
  assert.equal(replacementFilter.responseCalls, 1);
  eq.block("cors");
  assert.equal(eq.curve().length, 0);
  assert.equal(replacementFilter.responseCalls, 1);
});

test("a boosted suspended graph applies its automatic preamp before audio is routed", async () => {
  const eq = new EqChain();
  eq.attach({ crossOrigin: "anonymous" });
  eq.apply({
    ...settings(),
    eqAutoPreamp: true,
    eqBands: [{ id: "boost", kind: "peaking", freq: 1000, q: 1, gain: 6, enabled: true }],
  });
  const context = FakeContext.instances.at(-1);
  const expectedDb = -20 * Math.log10(2) - 0.5;
  assert.equal(eq.live, false);
  assert.ok(Math.abs(eq.preampDb - expectedDb) < 0.001);
  assert.ok(Math.abs(context.gains[2].gain.value - 10 ** (expectedDb / 20)) < 0.001);
  assert.equal(typeof context.finishResume, "function");
  context.finishResume();
  await Promise.resolve();
  assert.equal(eq.live, true);
  assert.ok(Math.abs(eq.preampDb - expectedDb) < 0.001);
});

test("a suspended graph routes existing elements once it actually resumes", async () => {
  const eq = new EqChain();
  const element = { crossOrigin: "anonymous" };
  const changes = [];
  eq.onStatusChange(() => changes.push(eq.live));
  eq.attach(element);
  eq.apply(settings());
  const context = FakeContext.instances.at(-1);
  assert.equal(eq.live, false);
  assert.deepEqual(context.sources, []);
  eq.resume();
  context.finishResume();
  await Promise.resolve();
  assert.deepEqual(context.sources, [element]);
  assert.equal(eq.live, true);
  eq.resume();
  assert.deepEqual(context.sources, [element]);
  context.state = "suspended";
  context.onstatechange();
  assert.equal(eq.live, false);
  assert.deepEqual(changes, [true, false]);
});

test("disabling the equalizer or retiring an element while resume is pending never routes it", async () => {
  for (const action of ["disable", "detach"]) {
    const eq = new EqChain();
    const element = { crossOrigin: "anonymous" };
    eq.attach(element);
    eq.apply(settings());
    const context = FakeContext.instances.at(-1);
    eq.resume();
    if (action === "disable") eq.apply(settings(false));
    else eq.detach(element);
    context.finishResume();
    await Promise.resolve();
    assert.deepEqual(context.sources, []);
    assert.equal(eq.live, false);
  }
});

test("unreadable or failed sources do not claim the equalizer is live", async () => {
  const eq = new EqChain();
  const plain = { crossOrigin: null };
  eq.attach(plain);
  eq.apply(settings());
  const context = FakeContext.instances.at(-1);
  eq.resume();
  context.finishResume();
  await Promise.resolve();
  assert.equal(eq.live, false);
  const failed = { crossOrigin: "anonymous", fail: true };
  eq.attach(failed);
  eq.detach(plain);
  assert.equal(eq.live, false);
  const readable = { crossOrigin: "anonymous" };
  eq.attach(readable);
  assert.equal(eq.live, false);
  if (context.state !== "running") {
    context.finishResume();
    await Promise.resolve();
  }
  eq.detach(failed);
  assert.equal(eq.live, true);
});

test("reenabling routes elements that arrived while the equalizer was off", async () => {
  const eq = new EqChain();
  const first = { crossOrigin: "anonymous" };
  eq.attach(first);
  eq.apply(settings());
  const context = FakeContext.instances.at(-1);
  eq.resume();
  context.finishResume();
  await Promise.resolve();
  eq.apply(settings(false));
  eq.detach(first);
  const next = { crossOrigin: "anonymous" };
  eq.attach(next);
  assert.equal(eq.live, false);
  eq.apply(settings());
  const replacement = FakeContext.instances.at(-1);
  replacement.finishResume();
  await Promise.resolve();
  assert.equal(eq.live, true);
  assert.equal(context.state, "closed");
  assert.deepEqual(replacement.sources, [next]);
});

test("new elements bypass the graph while the equalizer is off on the default output", async () => {
  const eq = new EqChain();
  const main = { crossOrigin: "anonymous" };
  const preview = { crossOrigin: "anonymous" };
  eq.attach(main);
  eq.apply(settings());
  const context = FakeContext.instances.at(-1);
  context.finishResume();
  await Promise.resolve();
  eq.apply(settings(false));
  eq.attach(preview);
  assert.deepEqual(context.sources, [main]);
  assert.equal(eq.live, false);
});

test("the audio graph drains paused audio and stays awake if playback resumes", async (t) => {
  const setTimer = globalThis.setTimeout;
  const clearTimer = globalThis.clearTimeout;
  const timers = new Map();
  let nextTimer = 0;
  globalThis.setTimeout = (callback, delay) => {
    assert.equal(delay, 300);
    timers.set(++nextTimer, callback);
    return nextTimer;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  t.after(() => {
    globalThis.setTimeout = setTimer;
    globalThis.clearTimeout = clearTimer;
  });
  const drain = async () => {
    const callbacks = [...timers.values()];
    timers.clear();
    callbacks.forEach((callback) => callback());
    await new Promise((resolve) => setImmediate(resolve));
  };
  class Element extends EventTarget {
    paused = true;
    crossOrigin = "anonymous";
    play() { this.paused = false; this.dispatchEvent(new Event("play")); }
    pause() { this.paused = true; this.dispatchEvent(new Event("pause")); }
  }
  const eq = new EqChain();
  const main = new Element();
  const preview = new Element();
  eq.attach(main);
  eq.attach(preview);
  eq.apply(settings());
  const context = FakeContext.instances.at(-1);
  context.finishResume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.state, "running");
  await drain();
  assert.equal(context.state, "suspended");

  main.play();
  context.finishResume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.state, "running");
  assert.deepEqual(context.sources, [main, preview]);

  preview.play();
  main.pause();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.state, "running");
  preview.pause();
  eq.detach(preview);
  assert.equal(context.state, "running");
  main.play();
  await drain();
  assert.equal(context.state, "running");

  main.pause();
  assert.equal(context.state, "running");
  await drain();
  assert.equal(context.state, "suspended");
  main.play();
  context.finishResume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.state, "running");

  main.pause();
  await drain();
  assert.equal(context.state, "suspended");

  main.play();
  context.finishResume();
  await new Promise((resolve) => setImmediate(resolve));
  main.pause();
  const suspend = [...timers.values()];
  timers.clear();
  suspend.forEach((callback) => callback());
  main.play();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.state, "suspended");
  context.finishResume();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.state, "running");
});
