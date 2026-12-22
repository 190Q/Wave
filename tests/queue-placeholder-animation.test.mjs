import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { parse } = createRequire(import.meta.resolve("vite"))("postcss");

const context = {
  kind: "android",
  ready: true,
  readyIds: null,
  missing: new Set(),
  reducedMotion: false,
  state: { queueOpen: true, collections: [] },
  snapshot: null,
  swaps: [],
  player: {
    snapshot: () => context.snapshot,
    get currentId() { return context.snapshot.currentId; },
    onChange: (callback) => { context.change = callback; },
    onProgress: (callback) => { context.progress = callback; },
    moveToIndex: (index) => {
      const id = context.snapshot.order[index];
      context.moves.push(id);
      context.snapshot.cursor = index;
      context.snapshot.currentId = id;
      context.change();
    },
    play: () => {
      context.resumes.push(context.snapshot.currentId);
      context.snapshot.playing = true;
    },
    toggle: () => {
      context.toggles.push(context.snapshot.currentId);
      context.snapshot.playing = !context.snapshot.playing;
    },
    playAt: (index) => {
      context.playIndexes.push(index);
      context.plays.push(context.snapshot.order[index]);
    },
  },
};
globalThis.__queueAnimationTest = context;

const mocks = {
  "../lib/device": "export const device = () => globalThis.__queueAnimationTest.kind; export const isWebKitGtk = false;",
  "../lib/format": "export const escapeHtml = (value) => value;",
  "../lib/motion": `
    export const reduceMotionActive = () => globalThis.__queueAnimationTest.reducedMotion;
    export const subscribeMotion = (callback) => { globalThis.__queueAnimationTest.motionChanged = callback; };
  `,
  "../lib/steps": "export const stepLater = () => {};",
  "../lib/state": `
    const context = globalThis.__queueAnimationTest;
    export const player = context.player;
    export const getState = () => context.state;
    export const subscribe = (callback) => { context.render = callback; };
    export const trackById = (id) => id ? {
      id, title: id, artist: "artist", artworkPath: context.missing.has(id) ? null : id,
    } : undefined;
    export const currentTrack = () => trackById(context.snapshot.currentId);
    export const chaptersFor = (track) => track?.id === context.bookId ? context.chapters : [];
    export const audiobookModesAllowed = () => true;
    export const seekToChapter = (index) => {
      context.chapterSeeks.push(index);
      context.snapshot.positionMs = context.chapters[index].startMs;
      context.progress(context.snapshot.positionMs);
    };
    export const artworkUrlFor = (track, tier) =>
      track.artworkPath && !(tier === "idle" && context.idleUnloaded.has(track.id)) &&
      (context.readyIds ? context.readyIds.has(track.id) : context.ready)
        ? "url-" + track.id : null;
    export const artworkReady = (track) => {
      context.requestedArtwork.add(track.id);
      return !track.artworkPath || (context.readyIds ? context.readyIds.has(track.id) : context.ready);
    };
    export const colourFor = () => "#123456";
    export const mayRevealArtwork = () => context.kind === "desktop" || context.ready;
    export const ensureColour = () => {};
    export const prefetchArtwork = (ids) => context.prefetches.push(ids);
    export const prioritizeNearbyArtwork = (order, cursor, looping) => {
      context.priority = { order, cursor, looping };
      context.priorityRuns += 1;
    };
    export const pruneArtworkQueue = (window, queue) => {
      context.pruned = { window, queue };
      context.pruneRuns += 1;
    };
    export const stepTrack = () => {};
  `,
  "./artwork": `
    export const coverStyle = (track, tier, reveal = true) =>
      reveal && track.artworkPath &&
      !(tier === "idle" && globalThis.__queueAnimationTest.idleUnloaded.has(track.id)) &&
      (globalThis.__queueAnimationTest.readyIds
        ? globalThis.__queueAnimationTest.readyIds.has(track.id)
        : globalThis.__queueAnimationTest.ready) ? "url-" + track.id : "colour-" + track.id;
  `,
  "./library": "export const openTrackMenu = () => {};",
  "./wipe": `
    export const coverWipe = (swaps) => globalThis.__queueAnimationTest.swaps.push(swaps);
    export const finishCoverWipe = (body) => globalThis.__queueAnimationTest.finishedWipes.push(body);
    export const setCoverStyle = (body, style) => body.setAttribute("style", style);
  `,
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "queue-placeholder-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]ui[\\/]queue\.ts$/.test(importer) && source in mocks) {
        return `\0queue-placeholder-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0queue-placeholder-test:")) return mocks[id.slice("\0queue-placeholder-test:".length)];
    },
  }],
});
after(() => vite.close());

class FakeElement {
  constructor() {
    this.dataset = {};
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.children = [];
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      contains: (name) => this.classes.has(name),
      toggle: (name, force) => {
        const enabled = force ?? !this.classes.has(name);
        if (enabled) this.classes.add(name);
        else this.classes.delete(name);
        return enabled;
      },
    };
    this.parts = new Map();
    this.offsetWidth = 100;
    this.offsetHeight = 100;
    this.clientWidth = 400;
    this.clientHeight = 800;
    this.listeners = new Map();
    this.capturedPointers = new Set();
    this.animations = [];
  }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(callback);
  }
  dispatch(type, properties = {}) {
    const event = { type, target: this, button: 0, pointerId: 1, clientX: 0, ...properties };
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  closest(selector) { return selector === ".card" && this.className === "card" ? this : null; }
  setPointerCapture(id) { this.capturedPointers.add(id); }
  hasPointerCapture(id) { return this.capturedPointers.has(id); }
  releasePointerCapture(id) { this.capturedPointers.delete(id); }
  append(...elements) { elements.forEach((element) => this.appendChild(element)); }
  appendChild(element) {
    element.remove();
    element.parent = this;
    this.children.push(element);
    return element;
  }
  remove() {
    if (this.parent) {
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    }
  }
  replaceChildren(...elements) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...elements);
  }
  querySelector(selector) {
    const child = this.children.find((element) => element.className === selector.slice(1));
    if (child) return child;
    if (!this.parts.has(selector)) this.parts.set(selector, new FakeElement());
    return this.parts.get(selector);
  }
  set innerHTML(value) {
    this.html = value;
    const style = value.match(/class="card-body" style="([^"]*)"/)?.[1];
    if (style !== undefined) this.querySelector(".card-body").setAttribute("style", style);
  }
  setAttribute(name, value) { this[name] = value; }
  getAttribute(name) { return this[name] ?? null; }
  getBoundingClientRect() { return { left: 0, top: 0, right: 400, bottom: 800 }; }
  animate(keyframes, options) {
    const startedAt = performance.now();
    const progress = () => Math.min(Math.max(((context.animationNow ?? startedAt) - startedAt) / options.duration, 0), 1);
    const animation = {
      keyframes,
      options,
      startedAt,
      effect: { getComputedTiming: () => ({ progress: 1 - (1 - progress()) ** 3 }) },
      get playState() { return progress() === 1 ? "finished" : "running"; },
      cancel() { this.cancelled = true; },
      finish() { this.onfinish?.(); },
    };
    this.animations.push(animation);
    return animation;
  }
}

function snapshot(sourceId, count, cursor = 0) {
  const order = Array.from({ length: count }, (_, index) => `${sourceId}-${index}`);
  return { sourceId, order, cursor, currentId: order[cursor], shuffle: false, repeat: "off", travel: 0,
    get queueRevision() { return this.order.join("|"); } };
}

function setup(kind = "android", observeSize = false, visibility, idleUnloaded = new Set()) {
  context.kind = kind;
  context.state = { queueOpen: true, collections: [] };
  context.ready = true;
  context.readyIds = null;
  context.idleUnloaded = idleUnloaded;
  context.missing = new Set();
  context.reducedMotion = false;
  context.swaps = [];
  context.finishedWipes = [];
  context.requestedArtwork = new Set();
  context.prefetches = [];
  context.pruned = null;
  context.priority = null;
  context.priorityRuns = 0;
  context.pruneRuns = 0;
  context.moves = [];
  context.plays = [];
  context.playIndexes = [];
  context.resumes = [];
  context.toggles = [];
  context.bookId = null;
  context.chapters = [];
  context.chapterSeeks = [];
  context.animationNow = null;
  context.snapshot = snapshot("first", 30);
  const carousel = new FakeElement();
  const stage = new FakeElement();
  const root = new FakeElement();
  const dock = new FakeElement();
  const titlebar = new FakeElement();
  let resizeObserver;
  const frames = new Map();
  const timers = new Map();
  let nextFrame = 0;
  let nextTimer = 0;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  };
  globalThis.window = {
    innerWidth: 400,
    innerHeight: 800,
    setTimeout: (callback, delay) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  globalThis.document = {
    documentElement: root,
    getElementById: (id) => id === "carousel" ? carousel
      : observeSize && id === "dock" ? dock
      : observeSize && id === "titlebar" ? titlebar
      : null,
    querySelector: (selector) => selector === ".stage" ? stage : null,
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
  };
  globalThis.getComputedStyle = () => ({
    fontSize: "16px",
    marginTop: "0px",
    marginBottom: "0px",
    transform: "none",
    getPropertyValue: (name) => name === "--card-spacing" ? "9" : "14",
  });
  globalThis.ResizeObserver = observeSize ? class {
    constructor(callback) {
      this.callback = callback;
      this.observed = new Set();
      resizeObserver = this;
    }
    observe(element) { this.observed.add(element); }
    resize(element) {
      if (this.observed.has(element)) this.callback();
    }
  } : undefined;
  mountQueue(visibility);
  return { carousel, live: carousel.children[0], wash: carousel.children[1], frames, timers, root, stage, dock, titlebar, resizeObserver };
}

const { mountQueue } = await vite.ssrLoadModule("/src/ui/queue.ts");
const { createSheetVisibility } = await vite.ssrLoadModule("/src/ui/sheet-visibility.ts");

function runFrame(frames, time = performance.now()) {
  const [id, callback] = frames.entries().next().value;
  frames.delete(id);
  context.animationNow = time;
  callback(time);
}

test("the queue skeleton mirrors all visible slots with one shared wash", () => {
  const { carousel } = setup("desktop");
  const skeleton = carousel.children[2];
  const cards = skeleton.children[0].children;

  assert.equal(cards.length, 11);
  assert.deepEqual(Array.from(cards, (card) => card.dataset.slot),
    ["-5", "-4", "-3", "-2", "-1", "0", "1", "2", "3", "4", "5"]);
  assert.match(cards[0].style.transform, /translateY\(13\.750rem\)/);
  assert.ok(Array.from(cards).every((card) => card.children[0]?.className === "queue-skeleton-glow"));
});

test("loading queue covers use the shared shimmer with screen-aligned endpoints", () => {
  const { carousel } = setup("desktop");
  context.snapshot = snapshot("loading", 0);
  context.change();

  const glows = Array.from(carousel.children[2].children[0].children, (card) => card.children[0]);
  assert.ok(glows.every((glow) => glow.style["--wash-angle"] === "0rad"));
  assert.ok(glows.every((glow) => glow.style["--wash-from-x"] === "-300px"));
  assert.ok(glows.every((glow) => glow.style["--wash-to-x"] === "300px"));
});

test("transparent queue cards mask the portions hidden by higher cards", () => {
  const { carousel } = setup("desktop");
  context.snapshot = snapshot("loading", 0);
  context.change();

  const cards = Array.from(carousel.children[2].children[0].children);
  const current = cards.find((card) => card.dataset.slot === "0");
  const rear = cards.find((card) => card.dataset.slot === "-1");
  assert.equal(current.style["mask-image"], "");
  assert.match(rear.style["mask-image"], /^url\("data:image\/svg\+xml,/);
});

test("all skeleton glows share the shimmer and one loading gate", async () => {
  const shared = parse(await readFile(new URL("../src/styles/shared.css", import.meta.url), "utf8"));
  const queue = parse(await readFile(new URL("../src/styles/queue.css", import.meta.url), "utf8"));
  const shape = shared.nodes.find((node) => node.type === "rule" && node.selectors.includes(".skeleton-shape::after"));
  const glow = queue.nodes.find((node) => node.type === "rule" && node.selectors.includes(".queue-skeleton-glow::after"));
  const lifecycle = shared.nodes.find((node) => node.type === "rule" &&
    node.selectors.includes(":root:not(.is-skeleton-loading) .skeleton-shape::after") &&
    node.selectors.includes(":root:not(.is-skeleton-loading) .queue-skeleton-glow::after"));
  const value = (rule, property) => rule.nodes.find((node) => node.prop === property)?.value;

  assert.equal(value(shape, "background"), value(glow, "background"));
  assert.equal(value(shape, "animation"), value(glow, "animation"));
  assert.equal(value(lifecycle, "animation-play-state"), "paused");
  assert.equal(value(lifecycle, "visibility"), "hidden");
});

test("queue covers are transparent while placeholder lines stay legible", async () => {
  const css = parse(await readFile(new URL("../src/styles/queue.css", import.meta.url), "utf8"));
  const surface = css.nodes.find((node) => node.type === "rule" && node.selectors.includes(".queue-skeleton-cover"));
  const title = css.nodes.find((node) => node.type === "rule" &&
    node.selectors.includes(".queue-skeleton-title") && node.selectors.includes(".queue-skeleton-artist"));
  const value = (rule, property) => rule.nodes.find((node) => node.prop === property)?.value;

  assert.equal(value(surface, "background"), "transparent");
  assert.equal(value(title, "background"), "rgb(255 255 255 / 0.42)");
});

test("desktop queue cards stay anchored to the carousel instead of shifting up", async () => {
  const css = parse(await readFile(new URL("../src/styles/queue.css", import.meta.url), "utf8"));
  const live = css.nodes.find((node) => node.type === "rule" && node.selectors.includes(".carousel-live"));
  const value = (property) => live.nodes.find((node) => node.prop === property)?.value;

  assert.equal(value("width"), "0");
  assert.equal(value("height"), "0");
  assert.equal(value("margin-top"), undefined);
});

test("loading lyrics do not show a grab cursor", async () => {
  const css = parse(await readFile(new URL("../src/styles/queue.css", import.meta.url), "utf8"));
  const rule = css.nodes.find((node) => node.type === "rule" && node.selectors.includes(".lyrics.is-loading"));
  assert.equal(rule.nodes.find((node) => node.prop === "cursor")?.value, "default");
});

test("the current audiobook has one queue card regardless of its chapters", () => {
  const { carousel, live } = setup("desktop");
  context.reducedMotion = true;
  context.bookId = "first-0";
  context.chapters = [
    { startMs: 0, title: "Opening" },
    { startMs: 30000, title: "Chapter 2" },
    { startMs: 60000, title: "Finale" },
  ];
  context.snapshot.positionMs = 35000;
  context.change();
  assert.equal(live.children.find((card) => card.dataset.slot === "0").querySelector(".card-title").textContent, "first-0");
  assert.equal(live.children.find((card) => card.dataset.slot === "1").querySelector(".card-title").textContent, "first-1");
  carousel.dispatch("click", { target: live.children.find((card) => card.dataset.slot === "0") });
  assert.deepEqual(context.chapterSeeks, []);
  assert.deepEqual(context.toggles, ["first-0"]);
  assert.equal(context.snapshot.currentId, "first-0");
  assert.equal(context.snapshot.positionMs, 35000);
});

test("clicking a duplicate queue card selects its own occurrence", () => {
  const { carousel, live } = setup("desktop");
  context.reducedMotion = true;
  context.snapshot.order[1] = context.snapshot.order[0];
  context.change();
  carousel.dispatch("click", { target: live.children.find((card) => card.dataset.slot === "1") });
  assert.deepEqual(context.playIndexes, [1]);
  assert.deepEqual(context.toggles, []);
});

test("Linux phone drag frames update positions without repeating artwork work", () => {
  const { carousel, live, frames } = setup("linuxPhone");
  const priorityRuns = context.priorityRuns;
  const pruneRuns = context.pruneRuns;
  const swaps = context.swaps.length;
  const first = live.children.find((card) => card.dataset.slot === "0");
  const second = live.children.find((card) => card.dataset.slot === "1");

  carousel.dispatch("pointerdown", { clientX: 200 });
  carousel.dispatch("pointermove", { clientX: 150 });
  carousel.dispatch("pointermove", { clientX: 104 });
  assert.equal(frames.size, 1);
  runFrame(frames);

  assert.equal(context.priorityRuns, priorityRuns);
  assert.equal(context.pruneRuns, pruneRuns);
  assert.equal(context.swaps.length, swaps);
  assert.equal(first.dataset.offset, String(-2 / 3));
  assert.equal(first.style.transition, "none");
  assert.ok(Number(second.style.zIndex) > Number(first.style.zIndex));
  assert.match(second.style.zIndex, /^-?\d+$/);

  carousel.dispatch("pointerup", { clientX: 104 });
  assert.deepEqual(context.moves, ["first-1"]);
  assert.equal(carousel.classList.contains("is-dragging"), false);
  assert.equal(carousel.hasPointerCapture(1), false);
});

test("Linux phone drag loads artwork when a card enters the visible range", () => {
  const { carousel, live, frames } = setup("linuxPhone", false, undefined, new Set(["first-6"]));
  const sixth = live.children.find((card) => card.dataset.slot === "6");
  assert.equal(sixth.dataset.artwork, "");

  carousel.dispatch("pointerdown", { clientX: 300 });
  carousel.dispatch("pointermove", { clientX: 170 });
  const priorityRuns = context.priorityRuns;
  runFrame(frames);
  assert.equal(context.priorityRuns, priorityRuns);
  assert.equal(sixth.dataset.artwork, "");

  carousel.dispatch("pointermove", { clientX: 140 });
  runFrame(frames);
  assert.ok(context.priorityRuns > priorityRuns);
  assert.equal(sixth.dataset.artwork, "url-first-6");
  assert.ok(context.swaps.at(-1).some(({ style }) => style === "url-first-6"));
});

test("Linux phone drag rebuilds its card window and retains normal artwork updates", () => {
  const { carousel, live, frames } = setup("linuxPhone");
  const priorityRuns = context.priorityRuns;
  carousel.dispatch("pointerdown", { clientX: 900 });
  carousel.dispatch("pointermove", { clientX: 468 });
  runFrame(frames);

  assert.ok(context.priorityRuns > priorityRuns);
  assert.ok(live.children.some((card) => card.dataset.slot === "11"));
  assert.equal(live.children.find((card) => card.dataset.slot === "3").dataset.offset, "0");
  assert.ok(live.children.every((card) => !card.classList.contains("is-entering")));
  assert.equal(frames.size, 0);

  carousel.dispatch("pointermove", { clientX: -396 });
  runFrame(frames);
  assert.equal(live.children.some((card) => card.dataset.slot === "0"), false);
  assert.ok(live.children.every((card) => !card.classList.contains("is-leaving")));
  assert.equal(frames.size, 0);
  carousel.dispatch("pointerup", { clientX: -396 });
  assert.deepEqual(context.moves, ["first-9"]);

  context.ready = false;
  context.snapshot = snapshot("second", 30, 3);
  context.change();
  assert.ok(live.children.some((card) => card.dataset.trackId === "second-3"));
  context.ready = true;
  context.change();
  assert.ok(context.swaps.at(-1).some(({ style }) => style === "url-second-3"));
});

test("a Linux phone drag ignores other pointers and cancellation uses the last position", () => {
  const { carousel, frames } = setup("linuxPhone");
  carousel.dispatch("pointerdown", { clientX: 200 });
  carousel.dispatch("pointerdown", { pointerId: 2, clientX: 500, isPrimary: false });
  carousel.dispatch("pointermove", { pointerId: 2, clientX: -500 });
  carousel.dispatch("pointerup", { pointerId: 2, clientX: -500 });
  assert.equal(frames.size, 0);
  assert.equal(carousel.classList.contains("is-dragging"), true);
  assert.equal(carousel.hasPointerCapture(1), true);

  carousel.dispatch("pointermove", { clientX: 100 });
  carousel.dispatch("pointercancel", { clientX: 0 });
  assert.deepEqual(context.moves, ["first-1"]);
  assert.equal(frames.size, 0);
  assert.equal(carousel.hasPointerCapture(1), false);
});

test("phone dragging wraps a looping queue without turning the swipe into a tap", () => {
  for (const kind of ["linuxPhone", "android"]) {
    const { carousel, live, frames } = setup(kind);
    context.snapshot.repeat = "all";
    context.change();
    while (frames.size > 0) runFrame(frames);

    const previous = live.children.find((card) => card.dataset.slot === "-1");
    carousel.dispatch("pointerdown", { target: previous, clientX: 100 });
    carousel.dispatch("pointermove", { clientX: 244 });
    runFrame(frames);
    assert.equal(previous.dataset.offset, "0");
    carousel.dispatch("pointerup", { clientX: 244 });
    carousel.dispatch("click", { target: previous });
    assert.deepEqual(context.moves, ["first-29"]);
    assert.deepEqual(context.plays, []);
    assert.deepEqual(context.resumes, []);
    assert.deepEqual(context.toggles, []);

    carousel.dispatch("pointerdown", { target: previous, clientX: 100 });
    carousel.dispatch("pointerup", { clientX: 100 });
    carousel.dispatch("click", { target: previous });
    assert.deepEqual(context.plays, []);
    assert.deepEqual(context.toggles, ["first-29"]);
    assert.equal(context.snapshot.playing, true);
  }
});

test("clicking the current cover toggles playback without restarting, while another cover plays its track", () => {
  for (const kind of ["desktop", "linuxPhone", "android"]) {
    for (const playing of [false, true]) {
      const { carousel, live } = setup(kind);
      context.snapshot.playing = playing;
      context.snapshot.positionMs = 42000;
      const current = live.children.find((card) => card.dataset.slot === "0");
      const next = live.children.find((card) => card.dataset.slot === "1");

      carousel.dispatch("click", { target: current });
      assert.deepEqual(context.toggles, ["first-0"]);
      assert.deepEqual(context.plays, []);
      assert.equal(context.snapshot.positionMs, 42000);
      assert.equal(context.snapshot.playing, !playing);

      carousel.dispatch("click", { target: current });
      assert.deepEqual(context.toggles, ["first-0", "first-0"]);
      assert.equal(context.snapshot.positionMs, 42000);
      assert.equal(context.snapshot.playing, playing);

      carousel.dispatch("click", { target: next });
      assert.deepEqual(context.plays, ["first-1"]);
    }
  }
});

test("Android and desktop drag frames reuse positioning until artwork enters view", () => {
  for (const kind of ["android", "desktop"]) {
    const { carousel, live, frames } = setup(kind, false, undefined, new Set(["first-6"]));
    const pruneRuns = context.pruneRuns;
    const sixth = live.children.find((card) => card.dataset.slot === "6");
    assert.equal(sixth.dataset.artwork, "");
    carousel.dispatch("pointerdown", { clientX: 300 });
    carousel.dispatch("pointermove", { clientX: 170 });
    runFrame(frames);
    assert.equal(context.pruneRuns, pruneRuns);
    assert.equal(sixth.dataset.artwork, "");
    carousel.dispatch("pointermove", { clientX: 140 });
    runFrame(frames);
    assert.ok(context.pruneRuns > pruneRuns);
    assert.equal(sixth.dataset.artwork, "url-first-6");
  }
});

test("desktop drag previews the cover selected on release in both directions", () => {
  for (const [distance, target] of [[-36, 2], [-72, 3], [-108, 3], [36, 2], [72, 2], [108, 1]]) {
    const { carousel, live, frames } = setup("desktop");
    context.reducedMotion = true;
    context.snapshot.cursor = 2;
    context.snapshot.currentId = "first-2";
    context.change();

    carousel.dispatch("pointerdown", { clientX: 200 });
    carousel.dispatch("pointermove", { clientX: 200 + distance });
    runFrame(frames);

    const selected = live.children.find((card) => Number(card.dataset.slot) === target);
    assert.ok(selected);
    for (const card of live.children) {
      const slot = Number(card.dataset.slot);
      assert.equal(card.classList.contains("is-current"), slot === target);
      assert.equal(card.classList.contains("is-past"), slot < target);
      if (card !== selected) assert.ok(Number(selected.style.zIndex) > Number(card.style.zIndex));
    }

    carousel.dispatch("pointerup", { clientX: 200 + distance });
    assert.equal(context.snapshot.cursor, target);
  }
});

test("desktop drag previews the correct cover at queue edges and across a loop", () => {
  for (const { start, repeat, distance, slot, target } of [
    { start: 0, repeat: "off", distance: 1000, slot: 0, target: 0 },
    { start: 29, repeat: "off", distance: -1000, slot: 29, target: 29 },
    { start: 0, repeat: "all", distance: 108, slot: -1, target: 29 },
  ]) {
    const { carousel, live, frames } = setup("desktop");
    context.reducedMotion = true;
    context.snapshot.cursor = start;
    context.snapshot.currentId = `first-${start}`;
    context.snapshot.repeat = repeat;
    context.change();

    carousel.dispatch("pointerdown", { clientX: 200 });
    carousel.dispatch("pointermove", { clientX: 200 + distance });
    runFrame(frames);

    const selected = live.children.find((card) => Number(card.dataset.slot) === slot);
    assert.ok(selected);
    assert.equal(selected.classList.contains("is-current"), true);
    assert.equal(selected.classList.contains("is-past"), false);
    for (const card of live.children) {
      if (card !== selected) assert.ok(Number(selected.style.zIndex) > Number(card.style.zIndex));
    }

    carousel.dispatch("pointerup", { clientX: 200 + distance });
    assert.equal(context.snapshot.cursor, target);
  }
});

test("Android swipes keep card shading and position continuous when interrupted", () => {
  const { carousel, live, frames } = setup("android");
  const first = live.children.find((card) => card.dataset.slot === "0");
  const second = live.children.find((card) => card.dataset.slot === "1");

  carousel.dispatch("pointerdown", { clientX: 200 });
  carousel.dispatch("pointermove", { clientX: 170 });
  runFrame(frames);
  assert.match(first.style.filter, /^brightness\(0\.88/);

  carousel.dispatch("pointermove", { clientX: 118 });
  runFrame(frames);
  const released = Number(second.dataset.offset);
  carousel.dispatch("pointerup", { clientX: 118 });
  assert.deepEqual(context.moves, ["first-1"]);
  assert.equal(Number(second.dataset.offset), released);
  assert.equal(carousel.classList.contains("is-positioning"), true);
  const animation = second.animations.at(-1);
  const trackedAnimation = first.animations.at(-1);
  const initialTransform = second.style.transform;
  assert.equal(animation.keyframes.length, 9);
  assert.equal(animation.keyframes[0].transform, initialTransform);
  assert.match(trackedAnimation.keyframes[0].filter, /^brightness/);

  assert.equal(frames.size, 0);
  context.animationNow = performance.now() + 100;
  const settling = released * (1 - trackedAnimation.effect.getComputedTiming().progress);
  assert.ok(settling < released && settling > 0);
  assert.equal(Number(second.dataset.offset), released);
  assert.equal(second.style.transform, initialTransform);

  carousel.dispatch("pointerdown", { clientX: 118 });
  assert.equal(carousel.classList.contains("is-positioning"), false);
  assert.equal(animation.cancelled, true);
  assert.ok(Math.abs(Number(second.dataset.offset) - settling) < 0.0001);
  carousel.dispatch("pointermove", { clientX: 108 });
  runFrame(frames);
  assert.ok(Math.abs(Number(second.dataset.offset) - (settling - 10 / 144)) < 0.0001);
  const dragged = second.dataset.offset;
  context.render();
  assert.equal(second.dataset.offset, dragged);
  carousel.dispatch("pointerup", { clientX: 108 });
  const nextAnimation = first.animations.at(-1);
  assert.notEqual(nextAnimation, trackedAnimation);
  trackedAnimation.finish();
  assert.equal(nextAnimation.cancelled, undefined);
  assert.equal(carousel.classList.contains("is-positioning"), true);
});

test("Android settling needs no animation frames between release and completion", () => {
  const { carousel, live, frames } = setup("android");
  carousel.dispatch("pointerdown", { clientX: 200 });
  carousel.dispatch("pointermove", { clientX: 155 });
  runFrame(frames);
  carousel.dispatch("pointerup", { clientX: 155 });
  const offsets = live.children.map((card) => card.dataset.offset);
  const animation = live.children[0].animations.at(-1);
  assert.equal(frames.size, 0);

  for (const elapsed of [80, 160, 250]) {
    context.animationNow = performance.now() + elapsed;
    assert.deepEqual(live.children.map((card) => card.dataset.offset), offsets);
  }

  const settling = Number(offsets[0]) * (1 - animation.effect.getComputedTiming().progress);
  context.render();
  assert.ok(Math.abs(Number(live.children[0].dataset.offset) - settling) < 0.0001);
  assert.equal(animation.cancelled, undefined);
  assert.equal(frames.size, 0);

  animation.finish();
  assert.equal(live.children[0].dataset.offset, "0");
});

test("Android only animates visible cards and changing filters during a short settle", () => {
  const { carousel, live, frames } = setup("android");
  context.reducedMotion = true;
  context.snapshot.cursor = 10;
  context.snapshot.currentId = "first-10";
  context.change();
  context.reducedMotion = false;

  const current = live.children.find((card) => card.dataset.slot === "10");
  const next = live.children.find((card) => card.dataset.slot === "11");
  const entering = live.children.find((card) => card.dataset.slot === "5");
  carousel.dispatch("pointerdown", { clientX: 200 });
  carousel.dispatch("pointermove", { clientX: 155 });
  runFrame(frames);
  carousel.dispatch("pointerup", { clientX: 155 });

  assert.ok(current.animations.at(-1).keyframes.every((frame) => frame.filter));
  assert.ok(next.animations.at(-1).keyframes.every((frame) => !("filter" in frame)));
  assert.equal(entering.animations.length, 0);
  assert.equal(entering.classList.contains("is-out-of-range"), true);
  assert.equal(entering.style.opacity, "0");

  const firstAnimated = live.children.find((card) => card.animations.length > 0);
  firstAnimated.animations.at(-1).finish();
  assert.equal(entering.classList.contains("is-out-of-range"), false);
  assert.equal(entering.style.opacity, "1");
  assert.equal(entering.dataset.offset, "-5");
});

test("Android finishes a callback-free settle when motion is reduced or the queue is hidden", () => {
  for (const hide of [false, true]) {
    const visibility = createSheetVisibility();
    const { carousel, live, frames } = setup("android", false, visibility);
    carousel.dispatch("pointerdown", { clientX: 200 });
    carousel.dispatch("pointermove", { clientX: 155 });
    runFrame(frames);
    carousel.dispatch("pointerup", { clientX: 155 });
    const animation = live.children[0].animations.at(-1);
    assert.equal(frames.size, 0);

    if (hide) {
      visibility.update(600, 600);
    } else {
      context.reducedMotion = true;
      context.motionChanged();
    }
    assert.equal(animation.cancelled, true);
    assert.equal(carousel.classList.contains("is-positioning"), false);
    assert.equal(live.children[0].dataset.offset, "0");
  }
});

test("Android does not animate cards entering or leaving during a long swipe", () => {
  const { carousel, live, frames } = setup("android");
  carousel.dispatch("pointerdown", { clientX: 900 });
  carousel.dispatch("pointermove", { clientX: 468 });
  runFrame(frames);
  assert.ok(live.children.some((card) => card.dataset.slot === "11"));
  assert.ok(live.children.every((card) => !card.classList.contains("is-entering")));
  assert.equal(frames.size, 0);

  carousel.dispatch("pointermove", { clientX: -396 });
  runFrame(frames);
  assert.equal(live.children.some((card) => card.dataset.slot === "0"), false);
  assert.ok(live.children.every((card) => !card.classList.contains("is-leaving")));
  assert.equal(frames.size, 0);
});

test("Android interruption uses the browser's current position between frames", () => {
  const { carousel, live, frames } = setup("android");
  const second = live.children.find((card) => card.dataset.slot === "1");
  carousel.dispatch("pointerdown", { clientX: 200 });
  carousel.dispatch("pointermove", { clientX: 118 });
  runFrame(frames);
  const released = Number(second.dataset.offset);
  carousel.dispatch("pointerup", { clientX: 118 });

  context.animationNow = performance.now() + 150;
  carousel.dispatch("pointerdown", { clientX: 118 });
  const interrupted = Number(second.dataset.offset);
  assert.ok(interrupted < released && interrupted > 0);
  carousel.dispatch("pointermove", { clientX: 108 });
  runFrame(frames);
  assert.ok(Math.abs(Number(second.dataset.offset) - (interrupted - 10 / 144)) < 0.0001);
});

test("Android stacking follows the visible position during track changes", () => {
  const { live, frames } = setup("android");
  const first = live.children.find((card) => card.dataset.slot === "0");
  const second = live.children.find((card) => card.dataset.slot === "1");
  context.snapshot.cursor = 1;
  context.snapshot.currentId = "first-1";
  context.change();
  const animation = first.animations.at(-1);
  assert.ok(Number(first.style.zIndex) > Number(second.style.zIndex));

  runFrame(frames, animation.startedAt + animation.options.duration * 0.1);
  assert.ok(Number(first.style.zIndex) > Number(second.style.zIndex));
  runFrame(frames, animation.startedAt + animation.options.duration * 0.3);
  assert.ok(Number(second.style.zIndex) > Number(first.style.zIndex));

  context.reducedMotion = true;
  context.motionChanged();
  assert.equal(frames.size, 0);
  assert.equal(second.dataset.offset, "0");
});

test("Android clears the current card highlight when settling backwards", () => {
  const { live, frames } = setup("android");
  const first = live.children.find((card) => card.dataset.slot === "0");
  const second = live.children.find((card) => card.dataset.slot === "1");
  context.reducedMotion = true;
  context.snapshot.cursor = 1;
  context.snapshot.currentId = "first-1";
  context.change();
  context.reducedMotion = false;
  context.snapshot.cursor = 0;
  context.snapshot.currentId = "first-0";
  context.change();
  assert.equal(second.classList.contains("is-current"), true);

  runFrame(frames, performance.now() + 40);
  assert.equal(second.classList.contains("is-current"), false);
  runFrame(frames, performance.now() + 500);
  assert.equal(first.classList.contains("is-current"), true);
});

test("an Android swipe past the queue edge does not restart the current track", () => {
  const { carousel, live, frames } = setup("android");
  carousel.dispatch("pointerdown", { clientX: 100 });
  carousel.dispatch("pointermove", { clientX: 300 });
  runFrame(frames);
  assert.ok(Number(live.children[0].dataset.offset) > 0);
  carousel.dispatch("pointerup", { clientX: 300 });
  assert.deepEqual(context.moves, []);
  assert.ok(live.children[0].animations.at(-1).keyframes.every((frame) => frame.filter));
  runFrame(frames, performance.now() + 500);
  assert.equal(live.children[0].dataset.offset, "0");
});

test("an unchanged hidden queue stops transitions without rendering again on reveal", () => {
  const visibility = createSheetVisibility();
  const { carousel, live } = setup("android", false, visibility);
  const original = [...live.children];
  const renders = context.swaps.length;
  visibility.update(600, 600);
  assert.equal(carousel.classList.contains("is-catching-up"), true);
  visibility.update(599, 600);
  assert.equal(carousel.classList.contains("is-catching-up"), false);
  assert.deepEqual(live.children, original);
  assert.equal(context.swaps.length, renders);
});

test("hidden queue keeps artwork prioritised and catches up without a sweep or card animation", () => {
  for (const kind of ["android", "linuxPhone"]) {
    const visibility = createSheetVisibility();
    const { live, wash, frames } = setup(kind, false, visibility);
    const original = [...live.children];
    visibility.update(600, 600);
    context.snapshot = snapshot("second", 30, 20);
    context.ready = false;
    context.change();
    assert.deepEqual(live.children, original);
    assert.equal(context.priority.cursor, 20);
    assert.equal(context.priority.order, context.snapshot.order);

    context.ready = true;
    context.change();
    assert.deepEqual(live.children, original);
    visibility.update(599, 600);
    const current = live.children.find((card) => card.dataset.trackId === "second-20");
    assert.ok(current);
    assert.equal(current.querySelector(".card-body").style, "url-second-20");
    assert.equal(current.style.transition, "");
    assert.ok(live.children.every((card) => !card.classList.contains("is-entering")));
    assert.equal(wash.children.length, 0);
    assert.equal(frames.size, 0);
    assert.deepEqual(context.swaps.at(-1), []);
  }
});

test("artwork still loading at reveal appears later without an old wipe", () => {
  const visibility = createSheetVisibility();
  const { live } = setup("linuxPhone", false, visibility);
  visibility.update(600, 600);
  context.snapshot = snapshot("second", 30, 20);
  context.ready = false;
  context.change();
  visibility.update(599, 600);
  context.ready = true;
  context.change();
  const current = live.children.find((card) => card.dataset.trackId === "second-20");
  assert.equal(current?.querySelector(".card-body").style, "url-second-20");
  assert.deepEqual(context.swaps.at(-1), []);
});

test("desktop requests visible artwork without prefetching the entire queue", () => {
  const { live } = setup("desktop");
  context.snapshot = snapshot("large", 5000);
  context.change();
  assert.equal(context.prefetches.length, 0);
  assert.ok(live.children.length > 0);
  assert.ok(context.pruned.window.has("large-0"));
  assert.equal(context.pruned.queue.size, 5000);
});

test("unchanged large queues avoid full scans on repeated renders", () => {
  const { live } = setup("linuxPhone");
  context.reducedMotion = true;
  const order = Array.from({ length: 5000 }, (_, index) => `large-${index}`);
  let joins = 0;
  let iterations = 0;
  order.join = function (...args) {
    joins += 1;
    return Array.prototype.join.apply(this, args);
  };
  order[Symbol.iterator] = function () {
    iterations += 1;
    return Array.prototype[Symbol.iterator].call(this);
  };
  context.snapshot = {
    sourceId: "large", order, cursor: 0, currentId: order[0],
    repeat: "off", travel: 0, queueRevision: 100,
  };
  context.change();
  const firstJoins = joins;
  const firstIterations = iterations;
  assert.equal(firstJoins, 1);
  assert.ok(firstIterations > 0);

  for (let index = 0; index < 25; index += 1) context.change();
  assert.equal(joins, firstJoins);
  assert.equal(iterations, firstIterations);

  [order[0], order[1]] = [order[1], order[0]];
  context.snapshot.queueRevision += 1;
  context.snapshot.currentId = order[0];
  context.change();
  assert.equal(joins, firstJoins + 1);
  assert.ok(iterations > firstIterations);
  assert.equal(live.children.find((card) => card.dataset.slot === "0")?.dataset.trackId, "large-1");
  assert.ok(context.pruned.queue.has("large-1"));
});

test("the queue follows dock size changes when leaving mini mode", () => {
  for (const open of [true, false]) {
    const { root, stage, dock, titlebar, resizeObserver } = setup("desktop", true);
    context.state.queueOpen = open;
    context.render();

    stage.clientHeight = 92;
    dock.offsetHeight = 92;
    titlebar.offsetHeight = 0;
    resizeObserver.resize(stage);
    assert.equal(root.classList.contains("is-cramped"), true);
    assert.equal(context.state.queueOpen, open);

    stage.clientHeight = 800;
    dock.offsetHeight = 800;
    resizeObserver.resize(stage);
    assert.equal(root.classList.contains("is-cramped"), true);

    dock.offsetHeight = 100;
    titlebar.offsetHeight = 36;
    resizeObserver.resize(dock);
    assert.equal(root.classList.contains("is-cramped"), false);
    assert.equal(stage.classList.contains("queue-open"), open);

    context.state.queueOpen = !open;
    context.render();
    assert.equal(stage.classList.contains("queue-open"), !open);
  }
});

test("the queue is refitted when the titlebar changes without a window resize", () => {
  const { root, stage, titlebar, resizeObserver } = setup("desktop", true);
  stage.clientHeight = 500;
  titlebar.offsetHeight = 100;
  resizeObserver.resize(stage);
  assert.equal(root.classList.contains("is-cramped"), true);

  titlebar.offsetHeight = 0;
  resizeObserver.resize(titlebar);
  assert.equal(root.classList.contains("is-cramped"), false);
  assert.equal(stage.classList.contains("queue-open"), true);
});

test("phone cards do not enter with an animation while the app starts", () => {
  const { live, root } = setup();
  root.classList.add("is-starting");
  context.snapshot = snapshot("first", 30, 20);
  context.change();
  assert.ok(live.children.every((card) => !card.classList.contains("is-entering")));
});

test("unloaded phone cards appear without the entry animation after a search jump", () => {
  for (const kind of ["android", "linuxPhone"]) {
    const { live } = setup(kind);
    context.snapshot = snapshot("first", 30, 20);
    context.ready = false;
    context.change();
    const cards = live.children.filter((card) => card.dataset.slot !== undefined && !card.classList.contains("is-leaving"));
    assert.ok(cards.length > 0);
    assert.ok(cards.every((card) => !card.dataset.artwork && !card.classList.contains("is-entering")));

    context.ready = true;
    context.change();
    assert.ok(context.swaps.at(-1).some(({ style }) => style === "url-first-20"));
  }
});

test("a Linux phone collection change does not sweep unloaded placeholder colours", () => {
  const { live, wash, frames } = setup("linuxPhone");
  context.snapshot = snapshot("second", 30, 20);
  context.ready = false;
  context.change();
  assert.equal(wash.children.length, 0);
  assert.ok(!live.style.clipPath);
  assert.equal(frames.size, 0);
  assert.ok(live.children.every((card) => !card.dataset.artwork));

  context.ready = true;
  context.change();
  assert.ok(context.swaps.at(-1).some(({ style }) => style === "url-second-20"));
});

test("loaded phone cards retain their entry animation after a search jump", () => {
  const { live } = setup();
  context.snapshot = snapshot("first", 30, 20);
  context.change();
  const current = live.children.find((card) => card.dataset.slot === "20");
  assert.ok(current?.dataset.artwork);
  assert.equal(current.classList.contains("is-entering"), true);
});

test("Android waits for nearby artwork and sweeps both strips together", () => {
  const { carousel, live, wash, frames, timers } = setup();
  context.state.queueOpen = false;
  const old = [...live.children];
  context.snapshot = snapshot("second", 30);
  context.ready = false;
  context.readyIds = new Set(["second-0", "second-2"]);
  context.change();

  assert.deepEqual(live.children, old);
  assert.equal(wash.children.length, 0);
  assert.equal(frames.size, 0);
  assert.ok([...timers.values()].some((timer) => timer.delay === 2000));
  carousel.dispatch("pointerdown", { target: old[0], clientX: 200 });
  carousel.dispatch("click", { target: old[0] });
  assert.equal(carousel.hasPointerCapture(1), false);
  assert.deepEqual(context.plays, []);
  assert.deepEqual(context.resumes, []);
  assert.deepEqual(context.toggles, []);

  context.change();
  assert.deepEqual(live.children, old);
  context.readyIds.add("second-1");
  context.ready = true;
  context.change();
  assert.deepEqual(wash.children, old);
  assert.equal(live.children[0].querySelector(".card-body").style, "url-second-0");
  assert.equal(live.children[1].querySelector(".card-body").style, "url-second-1");
  assert.equal(live.children[2].querySelector(".card-body").style, "url-second-2");
  assert.deepEqual(context.swaps.at(-1), []);
  assert.equal(frames.size, 0);
  assert.equal(live.animations.length, 1);
  assert.equal(wash.animations.length, 1);
  assert.deepEqual(live.animations[0].options, { duration: 700, easing: "linear", fill: "forwards" });
  assert.deepEqual(wash.animations[0].options, live.animations[0].options);
  assert.equal(live.style.clipPath, live.animations[0].keyframes.clipPath[0]);
  assert.equal(wash.style.clipPath, wash.animations[0].keyframes.clipPath[0]);
  assert.ok(![...timers.values()].some((timer) => timer.delay === 2000));
  carousel.dispatch("click", { target: old[0] });
  assert.deepEqual(context.plays, []);
  assert.deepEqual(context.toggles, []);
  carousel.dispatch("click", { target: live.children[0] });
  assert.deepEqual(context.plays, []);
  assert.deepEqual(context.toggles, ["second-0"]);

  wash.animations[0].finish();
  assert.equal(wash.children.length, 0);
  assert.equal(live.style.clipPath, "");
  assert.equal(wash.style.clipPath, "");
});

test("Android eventually sweeps in placeholders if artwork is too slow", () => {
  const { live, wash, timers } = setup();
  const old = [...live.children];
  context.snapshot = snapshot("second", 30);
  context.ready = false;
  context.readyIds = new Set(["second-0"]);
  context.change();
  const [id, timeout] = [...timers].find(([, timer]) => timer.delay === 2000);
  assert.ok(timeout);
  assert.deepEqual(live.children, old);

  timers.delete(id);
  timeout.callback();
  assert.deepEqual(wash.children, old);
  assert.equal(live.children[0].querySelector(".card-body").style, "url-second-0");
  assert.equal(live.children[1].querySelector(".card-body").style, "colour-second-1");
  assert.equal(wash.animations.length, 1);
  context.ready = true;
  context.readyIds.add("second-1");
  context.change();
  assert.ok(context.swaps.at(-1).some(({ style }) => style === "url-second-1"));
});

test("Android settles entering cards before sweeping the old strip", () => {
  const { live, wash } = setup();
  context.snapshot = snapshot("first", 30, 20);
  context.change();
  const current = live.children.find((card) => card.dataset.slot === "20");
  assert.equal(current.classList.contains("is-entering"), true);

  context.snapshot = snapshot("second", 30, 20);
  context.change();
  assert.ok(wash.children.includes(current));
  assert.equal(current.classList.contains("is-entering"), false);
  assert.equal(current.classList.contains("is-settling"), false);
});

test("Android replaces a pending shuffle with the latest collection", () => {
  const { live, wash, timers } = setup();
  const old = [...live.children];
  const shuffled = snapshot("first", 30);
  [shuffled.order[1], shuffled.order[2]] = [shuffled.order[2], shuffled.order[1]];
  context.snapshot = shuffled;
  context.ready = false;
  context.change();
  const stale = [...timers.values()].find((timer) => timer.delay === 2000);
  assert.ok(stale);
  assert.deepEqual(live.children, old);
  assert.equal(wash.children.length, 0);

  context.snapshot = snapshot("third", 30);
  context.change();
  stale.callback();
  assert.deepEqual(live.children, old);
  context.ready = true;
  context.change();
  assert.deepEqual(wash.children, old);
  assert.equal(live.children[1].dataset.trackId, "third-1");
  assert.equal(live.children[1].querySelector(".card-body").style, "url-third-1");
});

test("Android sweeps a loaded shuffle in one transition", () => {
  const { live, wash } = setup();
  const old = [...live.children];
  const shuffled = snapshot("first", 30);
  [shuffled.order[1], shuffled.order[2]] = [shuffled.order[2], shuffled.order[1]];
  context.snapshot = shuffled;
  context.change();
  assert.deepEqual(wash.children, old);
  assert.equal(live.children[1].dataset.trackId, "first-2");
  assert.equal(live.children[1].querySelector(".card-body").style, "url-first-2");
  assert.equal(wash.animations.length, 1);
  assert.deepEqual(context.swaps.at(-1), []);
});

test("shuffle toggles sweep queues with repeated or omitted tracks", () => {
  for (const kind of ["desktop", "android", "linuxPhone"]) {
    for (const longer of [false, true]) {
      const { live, wash } = setup(kind);
      const original = snapshot("first", 30);
      const shuffled = snapshot("first", 30);
      shuffled.shuffle = true;
      if (longer) {
        shuffled.order.push(shuffled.order[1], shuffled.order[2]);
      } else {
        shuffled.order[1] = shuffled.order[2];
      }

      const beforeShuffle = [...live.children];
      context.snapshot = shuffled;
      context.change();
      assert.equal(wash.children.length, beforeShuffle.length);
      assert.deepEqual(wash.children, beforeShuffle);

      const beforeUnshuffle = [...live.children];
      context.snapshot = original;
      context.change();
      assert.equal(wash.children.length, beforeUnshuffle.length);
      assert.deepEqual(wash.children, beforeUnshuffle);
    }
  }
});

test("shuffle toggles sweep even when the queue order stays the same", () => {
  for (const kind of ["desktop", "android", "linuxPhone"]) {
    const { live, wash } = setup(kind);
    for (const shuffle of [true, false]) {
      const old = [...live.children];
      context.snapshot = { ...snapshot("first", 30), shuffle };
      context.change();
      assert.equal(wash.children.length, old.length);
      assert.deepEqual(wash.children, old);
      assert.ok(live.children.every((card) => !card.classList.contains("is-entering")));
    }
  }
});

test("shuffle waits for artwork when the shuffled queue has repeated tracks", () => {
  for (const kind of ["desktop", "android"]) {
    const { live, wash, timers } = setup(kind);
    const old = [...live.children];
    const shuffled = snapshot("first", 30);
    shuffled.shuffle = true;
    shuffled.order[1] = shuffled.order[10];
    shuffled.order.push(shuffled.order[10]);
    context.snapshot = shuffled;
    context.ready = false;
    context.change();

    assert.deepEqual(live.children, old);
    assert.equal(wash.children.length, 0);
    assert.ok([...timers.values()].some((timer) => timer.delay === 2000));

    context.ready = true;
    context.change();
    assert.deepEqual(wash.children, old);
  }
});

test("shuffle still sweeps after switching to a collection with the same order", () => {
  const { live, wash } = setup("desktop");
  context.snapshot = { ...snapshot("first", 30), sourceId: "second" };
  context.change();
  const old = [...live.children];

  context.snapshot.shuffle = true;
  context.change();
  assert.equal(wash.children.length, old.length);
  assert.deepEqual(wash.children, old);
});

test("desktop waits for all visible shuffled covers before sweeping them together", () => {
  const { carousel, live, wash, frames, timers } = setup("desktop");
  const old = [...live.children];
  old[1].classList.add("is-entering");
  const shuffled = snapshot("first", 30);
  [shuffled.order[1], shuffled.order[10]] = [shuffled.order[10], shuffled.order[1]];
  context.snapshot = shuffled;
  context.readyIds = new Set(["first-0", "first-2", "first-3", "first-4", "first-5"]);
  context.change();

  assert.deepEqual(live.children, old);
  assert.equal(wash.children.length, 0);
  assert.ok(context.requestedArtwork.has("first-10"));
  assert.ok(context.requestedArtwork.has("first-5"));
  assert.equal(context.requestedArtwork.has("first-6"), false);
  assert.ok([...timers.values()].some((timer) => timer.delay === 2000));
  carousel.dispatch("click", { target: old[1] });
  assert.deepEqual(context.plays, []);

  context.readyIds.add("first-10");
  context.change();
  assert.deepEqual(wash.children, old);
  assert.equal(old[1].classList.contains("is-entering"), false);
  assert.ok(context.finishedWipes.includes(old[1].querySelector(".card-body")));
  assert.equal(live.children[1].dataset.trackId, "first-10");
  assert.equal(live.children[1].querySelector(".card-body").style, "url-first-10");
  assert.deepEqual(context.swaps.at(-1), []);
  assert.equal(frames.size, 1);
  assert.ok(![...timers.values()].some((timer) => timer.delay === 2000));
});

test("desktop shuffle falls back after a timeout and cancels a superseded sweep", () => {
  const { live, wash, timers } = setup("desktop");
  const old = [...live.children];
  const shuffled = snapshot("first", 30);
  [shuffled.order[1], shuffled.order[10]] = [shuffled.order[10], shuffled.order[1]];
  context.snapshot = shuffled;
  context.ready = false;
  context.change();
  const stale = [...timers.values()].find((timer) => timer.delay === 2000);
  assert.ok(stale);

  context.snapshot = snapshot("first", 30);
  context.change();
  stale.callback();
  assert.deepEqual(live.children, old);
  assert.equal(wash.children.length, 0);

  context.snapshot = shuffled;
  context.change();
  const [id, timeout] = [...timers].find(([, timer]) => timer.delay === 2000);
  timers.delete(id);
  timeout.callback();
  assert.deepEqual(wash.children, old);
  assert.equal(live.children[1].querySelector(".card-body").style, "colour-first-10");
});

test("desktop shuffle removes cards already leaving before the sweep", () => {
  const { live, wash } = setup("desktop");
  context.snapshot.cursor = 15;
  context.snapshot.currentId = context.snapshot.order[15];
  context.change();
  const leaving = live.children.filter((card) => card.classList.contains("is-leaving"));
  assert.ok(leaving.length > 0);

  const order = [...context.snapshot.order];
  [order[14], order[16]] = [order[16], order[14]];
  context.snapshot = { ...context.snapshot, order, queueRevision: order.join("|") };
  context.change();
  assert.ok(wash.children.length > 0);
  assert.ok(leaving.every((card) => !live.children.includes(card) && !wash.children.includes(card)));
});

test("a cancelled Android sweep cannot remove a newer sweep", () => {
  const { live, wash } = setup();
  context.snapshot = snapshot("second", 30);
  context.change();
  const previous = wash.animations[0];

  context.snapshot = snapshot("third", 30);
  context.change();
  const current = [...wash.children];
  assert.equal(previous.cancelled, true);
  assert.equal(wash.animations.length, 2);
  previous.finish();
  assert.deepEqual(wash.children, current);
  assert.equal(live.children[0].dataset.trackId, "third-0");
});

test("a hidden Android queue catches up without an old pending sweep", () => {
  const visibility = createSheetVisibility();
  const { live, wash, timers } = setup("android", false, visibility);
  context.snapshot = snapshot("second", 30);
  context.ready = false;
  context.change();
  assert.ok([...timers.values()].some((timer) => timer.delay === 2000));

  visibility.update(600, 600);
  assert.equal(timers.size, 0);
  visibility.update(599, 600);
  assert.equal(live.children[0].dataset.trackId, "second-0");
  assert.equal(wash.animations.length, 0);

  context.ready = true;
  context.change();
  assert.equal(live.children[0].querySelector(".card-body").style, "url-second-0");
  assert.deepEqual(context.swaps.at(-1), []);
});

test("Android applies missing covers and backgrounded fallbacks immediately", () => {
  const { live, timers } = setup();
  context.snapshot = snapshot("second", 30);
  context.ready = false;
  context.readyIds = new Set();
  context.missing.add("second-0");
  context.change();
  assert.equal(live.children[0].querySelector(".card-body").style, "url-first-0");
  assert.ok(timers.size > 0);

  context.reducedMotion = true;
  context.motionChanged();
  assert.equal(live.children[0].querySelector(".card-body").style, "colour-second-0");
  assert.equal(live.children[1].querySelector(".card-body").style, "colour-second-1");
  assert.equal(timers.size, 0);

  context.reducedMotion = false;
  context.readyIds.add("second-1");
  context.change();
  assert.equal(live.children[1].querySelector(".card-body").style, "url-second-1");
  assert.deepEqual(context.swaps.at(-1), []);
});

test("loaded Linux phone covers and desktop collection changes retain their sweep", () => {
  for (const kind of ["linuxPhone", "desktop"]) {
    const { live, wash, frames } = setup(kind);
    context.snapshot = snapshot("second", 12);
    context.ready = kind !== "desktop";
    context.change();
    assert.ok(wash.children.length > 0);
    assert.ok(live.style.clipPath);
    assert.equal(frames.size, 1);
  }
});

test("an unfinished sweep is cleared before unloaded phone placeholders appear", () => {
  const { live, wash, frames } = setup("linuxPhone");
  context.snapshot = snapshot("second", 12);
  context.change();
  assert.equal(frames.size, 1);

  context.snapshot = snapshot("third", 12);
  context.ready = false;
  context.change();
  assert.equal(wash.children.length, 0);
  assert.ok(!live.style.clipPath);
  assert.equal(frames.size, 0);
});

test("backgrounding settles an active sweep and later queue changes do not animate", () => {
  const { live, wash, frames } = setup("linuxPhone");
  context.snapshot = snapshot("second", 30);
  context.change();
  assert.ok(wash.children.length > 0);

  context.reducedMotion = true;
  context.motionChanged();
  assert.equal(wash.children.length, 0);
  assert.ok(!live.style.clipPath);
  assert.equal(frames.size, 0);

  for (const cursor of [10, 20, 29]) {
    context.snapshot = snapshot("second", 30, cursor);
    context.change();
  }
  assert.equal(frames.size, 0);
  assert.ok(live.children.every((card) => !card.classList.contains("is-entering")));
  assert.ok(live.children.every((card) => !card.classList.contains("is-leaving")));
});

test("artwork requested in the background is applied without a late reveal", () => {
  const { live } = setup();
  context.reducedMotion = true;
  context.motionChanged();
  context.snapshot = snapshot("second", 30, 20);
  context.ready = false;
  context.change();

  context.reducedMotion = false;
  context.ready = true;
  context.change();
  const current = live.children.find((card) => card.dataset.slot === "20");
  assert.equal(current?.querySelector(".card-body").style, "url-second-20");
  assert.deepEqual(context.swaps.at(-1), []);
});
