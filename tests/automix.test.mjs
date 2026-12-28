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

const {
  DEFAULT_AUTOMIX_SETTINGS,
  automixCurve,
  automixFadeOutCurve,
  effectiveAutomixSampleRate,
  resolveAutomixOptions,
  transitionFor,
} = await vite.ssrLoadModule("/src/lib/automix.ts");
globalThis.navigator ??= { userAgent: "" };
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");

function track(id, overrides = {}) {
  return {
    id,
    title: id,
    artist: "North",
    albumArtist: "North",
    album: id,
    genre: "Electronic",
    durationMs: 180_000,
    ...overrides,
  };
}

function settings(overrides = {}) {
  return {
    ...DEFAULT_AUTOMIX_SETTINGS,
    fadeMode: "advanced",
    enabled: true,
    profiles: [],
    contextRules: [],
    trackOverrides: {},
    ...overrides,
  };
}

test("fade modes choose no fade, fixed 300 ms fades, or advanced transition rules", () => {
  const outgoing = { track: track("outgoing") };
  const incoming = { track: track("incoming") };
  const none = transitionFor(settings({ fadeMode: "none", enabled: false }), outgoing, incoming, "manual", false);
  assert.equal(none.mode, "none");
  assert.equal(none.enabled, false);
  assert.equal(none.fadeInMs, 0);
  assert.equal(none.fadeOutMs, 0);

  const fixed = transitionFor(settings({
    fadeMode: "default",
    enabled: false,
    manualSkip: false,
    transitionType: "fade-then-cut",
    durationMs: 9000,
  }), outgoing, incoming, "manual", false);
  assert.equal(fixed.mode, "default");
  assert.equal(fixed.enabled, true);
  assert.equal(fixed.type, "crossfade");
  assert.equal(fixed.fadeInMs, 300);
  assert.equal(fixed.fadeOutMs, 300);

  const advanced = transitionFor(settings({
    transitionType: "fade-then-cut",
    linkFades: false,
    fadeInMs: 900,
    fadeOutMs: 1200,
    shortTrackLimitMs: 0,
  }), outgoing, incoming, "manual", false);
  assert.equal(advanced.mode, "advanced");
  assert.equal(advanced.enabled, true);
  assert.equal(advanced.type, "fade-then-cut");
  assert.equal(advanced.fadeInMs, 900);
  assert.equal(advanced.fadeOutMs, 1200);
});

test("player applies Automix transitions only during active track changes", () => {
  const frames = new Map();
  let frameId = 0;
  globalThis.document = { hidden: false, addEventListener() {} };
  globalThis.window = {
    setTimeout,
    clearTimeout,
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };

  class FakeEngine {
    durationMs = 180_000;
    positionMs = 0;
    isPlaying = false;
    volume = 0;
    element = { ended: false, seeking: false };
    loads = [];
    retimedFadeDurations = [];

    onTimeUpdate() {}
    load(path, options) {
      this.loads.push({ path, options });
      this.positionMs = options.positionMs ?? 0;
      this.isPlaying = options.autoplay ?? false;
      this.element = { ended: false, seeking: false };
    }
    reload() {}
    unload() { this.isPlaying = false; }
    play() { this.isPlaying = true; return Promise.resolve(); }
    pause() { this.isPlaying = false; }
    seek(positionMs) { this.positionMs = positionMs; }
    setVolume(volume) { this.volume = volume; }
    retimeRetiringFades(durationMs) { this.retimedFadeDurations.push(durationMs); }
    finishTransitions() {}
  }

  for (const [config, expectedFadeOutMs, expectedOverlap] of [
    [settings({ fadeMode: "none", enabled: false }), 0, false],
    [settings({ fadeMode: "default", enabled: false }), 300, true],
    [settings({ linkFades: false, fadeInMs: 900, fadeOutMs: 1200, shortTrackLimitMs: 0 }), 1200, true],
  ]) {
    const engine = new FakeEngine();
    const player = new Player(
      engine,
      (id) => ({ path: id, durationMs: engine.durationMs, gain: 1 }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (id) => track(id),
      (fromId, toId, trigger) => transitionFor(config, { track: track(fromId) }, { track: track(toId) }, trigger, false),
    );
    player.setQueue("queue", "Queue", ["outgoing", "incoming"], "outgoing", true);
    player.next();
    assert.equal(player.currentId, "incoming");
    assert.equal(engine.loads.at(-1).options.fadeOutMs, expectedFadeOutMs);
    assert.equal(engine.loads.at(-1).options.overlap, expectedOverlap);
    if (config.fadeMode === "advanced") {
      const [fadeFrameId, fadeFrame] = [...frames.entries()][0];
      frames.delete(fadeFrameId);
      fadeFrame(performance.now() + 150);
      assert.ok(engine.volume > 0.1);
      assert.ok(engine.volume < 0.15);

      player.pause();
      assert.deepEqual(engine.retimedFadeDurations, [300]);
      const [pauseFrameId, pauseFrame] = [...frames.entries()][0];
      frames.delete(pauseFrameId);
      pauseFrame(performance.now() + 300);
      assert.equal(engine.isPlaying, false);

      player.play();
      assert.deepEqual(engine.retimedFadeDurations, [300, 300]);
      const [playFrameId, playFrame] = [...frames.entries()][0];
      frames.delete(playFrameId);
      playFrame(performance.now() + 300);
      assert.ok(Math.abs(engine.volume - 0.49) < 0.001);
    }
    frames.clear();
  }

  frames.clear();
  const config = settings({
    linkFades: false,
    fadeInMs: 900,
    fadeOutMs: 1200,
    shortTrackLimitMs: 0,
  });
  const engine = new FakeEngine();
  const player = new Player(
    engine,
    (id) => ({ path: id, durationMs: engine.durationMs, gain: 1 }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => track(id),
    (fromId, toId, trigger) => transitionFor(
      config,
      { track: track(fromId) },
      { track: track(toId) },
      trigger,
      false,
    ),
  );
  player.setQueue("queue", "Queue", ["outgoing", "incoming"], "outgoing", false);
  player.playTrack("incoming");
  const [fadeFrameId, fadeFrame] = [...frames.entries()][0];
  frames.delete(fadeFrameId);
  fadeFrame(performance.now() + 150);
  assert.ok(engine.volume > 0.2);
  assert.ok(engine.volume < 0.28);
});

test("track overrides take precedence over matching profiles and global settings", () => {
  const incoming = track("incoming", { album: "Night Drive" });
  const config = settings({
    linkFades: false,
    transitionType: "remove-silence-crossfade",
    fadeInMs: 6000,
    fadeOutMs: 6000,
    profiles: [{
      id: "artist-profile",
      name: "North",
      options: { transitionType: "crossfade", fadeInMs: 2200, fadeOutMs: 3400, curve: "linear" },
    }],
    contextRules: [{ kind: "artist", value: "north", profileId: "artist-profile" }],
    trackOverrides: {
      incoming: {
        options: { transitionType: "fade-then-cut", fadeOutMs: 900, curve: "smoothstep" },
      },
    },
  });

  const options = resolveAutomixOptions(config, { track: incoming });
  assert.equal(options.transitionType, "fade-then-cut");
  assert.equal(options.fadeInMs, 2200);
  assert.equal(options.fadeOutMs, 900);
  assert.equal(options.curve, "smoothstep");

  const transition = transitionFor(config, { track: track("outgoing") }, { track: incoming }, "automatic", false);
  assert.equal(transition.enabled, true);
  assert.equal(transition.fadeInMs, 2200);
  assert.equal(transition.fadeOutMs, 900);
});

test("linked fades, triggers, short tracks and sequence exceptions are respected", () => {
  const outgoing = track("outgoing", { durationMs: 100_000 });
  const incoming = track("incoming");
  const config = settings({
    linkFades: true,
    durationMs: 1700,
    preserveSameAlbum: false,
    preserveSameArtist: false,
    automaticNext: true,
    manualSkip: false,
    queueJump: true,
    shortTrackLimitMs: 30_000,
  });

  const linked = transitionFor(config, { track: outgoing }, { track: incoming }, "automatic", false);
  assert.equal(linked.fadeInMs, 1700);
  assert.equal(linked.fadeOutMs, 1700);
  assert.equal(transitionFor(config, { track: outgoing }, { track: incoming }, "manual", false).enabled, false);
  assert.equal(transitionFor(config, { track: outgoing }, { track: incoming }, "queue", false).enabled, true);
  assert.equal(transitionFor(config, { track: { ...outgoing, durationMs: 20_000 } }, { track: incoming }, "automatic", false).enabled, false);

  const sameAlbum = track("same", { album: outgoing.album });
  assert.equal(transitionFor(
    settings({ ...config, preserveShuffledAlbum: true }),
    { track: outgoing },
    { track: sameAlbum },
    "automatic",
    true,
  ).enabled, false);
});

test("mobile sample rate always resolves to Automatic", () => {
  const config = settings({ sampleRate: "192000" });
  assert.equal(effectiveAutomixSampleRate(config, true), "automatic");
  assert.equal(effectiveAutomixSampleRate(config, false), "192000");
});

test("fade curves clamp progress and reach their expected endpoints", () => {
  assert.equal(automixCurve(-1, "linear"), 0);
  assert.equal(automixCurve(0.5, "smoothstep"), 0.5);
  assert.equal(automixCurve(1, "equal-power"), 1);
  assert.equal(automixFadeOutCurve(0, "equal-power"), 1);
  assert.equal(automixFadeOutCurve(1, "linear"), 0);
});

test("fade-then-cut waits for manual and queue transitions, and cancels safely", () => {
  const timers = new Map();
  const frames = new Map();
  const visibilityListeners = [];
  let timerId = 0;
  let frameId = 0;
  globalThis.document = {
    hidden: false,
    addEventListener: (type, callback) => {
      if (type === "visibilitychange") visibilityListeners.push(callback);
    },
  };
  globalThis.window = {
    setTimeout: (callback, delay) => {
      timers.set(++timerId, { callback, delay });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };

  class FakeEngine {
    durationMs = 100_000;
    positionMs = 0;
    isPlaying = false;
    volume = 0;
    element = { ended: false, seeking: false };
    loads = [];
    update = () => {};

    onTimeUpdate(callback) { this.update = callback; }
    load(path, options) {
      this.loads.push({ path, options });
      this.positionMs = options.positionMs ?? 0;
      this.isPlaying = options.autoplay ?? false;
      this.element = { ended: false, seeking: false };
    }
    reload(autoplay, positionMs) {
      this.isPlaying = autoplay;
      this.positionMs = positionMs;
    }
    unload() { this.isPlaying = false; }
    play() { this.isPlaying = true; return Promise.resolve(); }
    pause() { this.isPlaying = false; }
    seek(positionMs) { this.positionMs = positionMs; }
    setVolume(volume) { this.volume = volume; }
    finishTransitions() {}
  }

  const engine = new FakeEngine();
  const triggers = [];
  const transition = {
    enabled: true,
    type: "fade-then-cut",
    fadeInMs: 800,
    fadeOutMs: 800,
    leadMs: 0,
    curve: "equal-power",
    analysisFallback: false,
  };
  const player = new Player(
    engine,
    (id) => ({ path: id, durationMs: engine.durationMs, gain: 1 }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (id) => track(id, { durationMs: engine.durationMs }),
    (_fromId, _toId, trigger) => {
      triggers.push(trigger);
      return transition;
    },
  );
  player.setQueue("queue", "Queue", ["a", "b", "c"], "a", true);

  const flushFrames = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach((callback) => callback(performance.now() + 1000));
  };
  const finishTransition = (expectedDelay = transition.fadeOutMs) => {
    flushFrames();
    const [id, timer] = [...timers.entries()][0];
    assert.ok(Math.abs(timer.delay - expectedDelay) < 1);
    timers.delete(id);
    timer.callback();
  };

  flushFrames();
  player.next();
  assert.equal(player.currentId, "a");
  assert.equal(timers.size, 1);
  assert.equal(triggers.at(-1), "manual");
  const [fadeFrameId, fadeFrame] = [...frames.entries()][0];
  frames.delete(fadeFrameId);
  fadeFrame(performance.now() + 200);
  assert.ok(Math.abs(engine.volume - 0.49 * Math.cos(Math.PI / 8)) < 0.001);

  document.hidden = true;
  visibilityListeners.forEach((listener) => listener());
  assert.equal(timers.size, 0);
  assert.equal(player.currentId, "a");
  assert.ok(engine.volume > 0);
  document.hidden = false;

  player.next();
  player.seek(20_000);
  assert.equal(timers.size, 0);
  assert.equal(player.currentId, "a");
  player.next();
  finishTransition();
  assert.equal(player.currentId, "b");
  assert.equal(engine.loads.at(-1).path, "b");
  assert.equal(engine.loads.at(-1).options.fadeOutMs, transition.fadeOutMs);

  flushFrames();
  engine.positionMs = 99_500;
  player.playTrack("c");
  assert.equal(player.currentId, "b");
  assert.equal(triggers.at(-1), "queue");
  finishTransition(500);
  assert.equal(player.currentId, "c");

  flushFrames();
  player.appendToQueue("d");
  engine.positionMs = 99_500;
  engine.update();
  assert.equal(player.currentId, "c");
  assert.equal(triggers.at(-1), "automatic");
  finishTransition(500);
  assert.equal(player.currentId, "d");
  assert.equal(engine.loads.at(-1).path, "d");
});
