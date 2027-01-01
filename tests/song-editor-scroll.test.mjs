import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const mocks = {
  "../lib/audio": `
    export const assetUrl = (path) => path;
    export class CutAudioPreview {
      constructor(...args) { return new globalThis.__CutAudioPreview(...args); }
    }
    export { prepareDirectAudio } from "/src/lib/audio.ts";
  `,
  "../lib/device": `
    export const device = () => "desktop";
    export const isTouch = () => false;
    export const insets = () => ({ top: 0, right: 0, bottom: 0, left: 0 });
    export const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
  `,
  "../lib/ipc": `
    export const loadLyrics = async () => globalThis.__songEditorTest.lyrics ?? null;
    export const loadEditorCuts = async () => {
      const state = globalThis.__songEditorTest;
      return {
        record: structuredClone(state.savedCuts ?? null),
        lyricsMatch: !state.savedCuts || state.savedCuts.lyricsSnapshot === (state.lyrics ?? null),
      };
    };
    export const editorWaveform = async (id, path) => {
      globalThis.__songEditorTest.waveforms.push([id, path]);
      return globalThis.__songEditorTest.wavePeaks ?? [];
    };
    export const pickEditorAudio = async () => "replacement.wav";
    export const stageEditorAudio = async () => "staged.wav";
    export const discardEditorAudio = async (path) => globalThis.__songEditorTest.discarded.push(path);
  `,
  "../lib/motion": "export const reduceMotionActive = () => globalThis.__songEditorTest.reducedMotion ?? true;",
  "../lib/state": `
    export const getState = () => globalThis.__songEditorTest.state;
    export const player = { pause() {}, finishTransitions() {} };
    export const createCutPreviewOutput = () => undefined;
    export const connectPreviewAudio = (element, id, original, bypass) => {
      const state = globalThis.__songEditorTest;
      state.bypass = bypass;
      return () => { if (state.bypass === bypass) state.bypass = null; };
    };
    export const previewAudioPath = () => "audio";
    export const previewStagedAudioPath = (path) => path;
    export const saveEditedSong = async (...args) => {
      const state = globalThis.__songEditorTest;
      const [, , expectedLyrics, lyrics, , , cuts] = args;
      if ((state.lyrics ?? null) !== expectedLyrics) {
        throw new Error("The lyrics changed while the editor was open. Reopen it and try again.");
      }
      state.saves.push(structuredClone(args));
      if (lyrics !== null) state.lyrics = lyrics;
      const lyricsSnapshot = state.lyrics?.trim() ? state.lyrics : null;
      state.savedCuts = structuredClone({ ...cuts, sourceHash: "source-hash", lyricsSnapshot });
    };
  `,
  "./icons": "export const fillIcons = () => {};",
  "./modal-navigation": "export const animateNavigation = () => {}; export const onHorizontalSwipe = () => () => {};",
  "./page-song-editor-markup": "export const createSongEditor = () => globalThis.__songEditorTest.modal;",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "song-editor-scroll-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]ui[\\/]page-song-editor\.ts$/.test(importer) && source in mocks) {
        return `\0song-editor-scroll-test:${source}`;
      }
      if (importer && /[\\/]src[\\/]ui[\\/]popup-menu\.ts$/.test(importer) && source === "../lib/device") {
        return `\0song-editor-scroll-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0song-editor-scroll-test:")) return mocks[id.slice("\0song-editor-scroll-test:".length)];
    },
  }],
});
after(() => vite.close());
const { openSongEditor } = await vite.ssrLoadModule("/src/ui/page-song-editor.ts");
const { mountConfirm } = await vite.ssrLoadModule("/src/ui/popup-confirm.ts");
const { claimOverlay, dismissOverlay, releaseOverlay } = await vite.ssrLoadModule("/src/ui/overlay-coordinator.ts");

class Element {
  constructor() {
    this.listeners = new Map();
    this.style = {
      setProperty(name, value) { this[name] = value; },
      removeProperty(name) { delete this[name]; },
    };
    const classes = new Set();
    this.classList = {
      add(...names) { names.forEach((name) => classes.add(name)); },
      remove(...names) { names.forEach((name) => classes.delete(name)); },
      contains(name) { return classes.has(name); },
      toggle(name, on = !classes.has(name)) {
        if (on) classes.add(name);
        else classes.delete(name);
        return on;
      },
    };
    this.clientWidth = 100;
    this.clientHeight = 100;
    this.offsetWidth = 180;
    this.offsetHeight = 200;
    this.scrollLeft = 0;
    this.scrollTop = 0;
    this.scrollCalls = [];
    this.textContent = "";
    this.hidden = false;
    this.open = false;
    this.dataset = {};
  }

  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) ?? [];
    callbacks.push(callback);
    this.listeners.set(type, callbacks);
  }

  removeEventListener(type, callback) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry !== callback));
  }

  dispatch(type, values = {}) {
    const event = {
      target: this, button: 0, deltaX: 0, deltaY: 0, ctrlKey: false, shiftKey: false,
      clientX: 0, preventDefault() {}, stopPropagation() {}, ...values,
    };
    for (const callback of this.listeners.get(type) ?? []) callback(event);
  }

  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  contains() { return false; }
  getBoundingClientRect() { return { left: 0 }; }
  getContext() { return null; }
  setAttribute() {}
  hasAttribute() { return false; }
  remove() { this.removed = true; }
  click() { if (!this.disabled) this.dispatch("click"); }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  scrollTo(options) {
    this.scrollCalls.push(options);
    this.scrollTop = options.top;
  }
}

class Audio extends Element {
  constructor() {
    super();
    this.duration = 120;
    this.currentTime = 0;
    this.paused = true;
    this.playbackRate = 1;
    globalThis.__songEditorTest.audio = this;
  }

  play() {
    this.paused = false;
    this.dispatch("play");
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
    this.dispatch("pause");
  }

  set src(path) {
    this.path = path;
    this.actualDuration = globalThis.__songEditorTest.durations.get(path) ?? 120;
    this.duration = globalThis.__songEditorTest.deferMetadata ? NaN : this.actualDuration;
    this.readyState = globalThis.__songEditorTest.deferMetadata ? 0 : 1;
  }

  get src() { return this.path; }
  getAttribute(name) { return name === "src" ? this.path : null; }
  load() {
    if (!this.path || globalThis.__songEditorTest.deferMetadata) return;
    if (globalThis.__songEditorTest.failCors && this.crossOrigin === "anonymous") this.dispatch("error");
    else this.dispatch("loadedmetadata");
  }
  finishMetadata() {
    this.duration = this.actualDuration;
    this.readyState = 1;
    this.dispatch("loadedmetadata");
    this.finishPreviewLoad?.();
  }
  removeAttribute(name) { if (name === "src") this.path = ""; }
}

class CutAudioPreview {
  constructor(element, handlers) {
    this.element = element;
    this.handlers = handlers;
    this.cuts = [];
    this.wanted = false;
    this.revision = 0;
    this.disposed = false;
    element.removeAttribute("src");
    element.srcObject = {};
    globalThis.__songEditorTest.preview = this;
  }

  get durationMs() {
    return this.sourceDurationMs - this.cuts.reduce((total, cut) => total + cut.endMs - cut.startMs, 0);
  }

  get positionMs() { return this.element.currentTime * 1000; }
  get playing() { return this.wanted; }

  async load(path, cuts) {
    const state = globalThis.__songEditorTest;
    this.path = path;
    this.sourceDurationMs = (state.durations.get(path) ?? 120) * 1000;
    this.cuts = structuredClone(cuts).sort((a, b) => a.startMs - b.startMs);
    state.previewLoads.push(structuredClone([path, cuts]));
    if (state.deferMetadata) await new Promise((resolve) => { this.element.finishPreviewLoad = resolve; });
    if (state.loadFailure) {
      const error = new Error(state.loadFailure);
      this.handlers.onError?.(error);
      throw error;
    }
    if (!this.disposed) this.handlers.onLoaded?.();
  }

  setCuts(cuts) {
    const state = globalThis.__songEditorTest;
    if (state.cutFailure) throw new Error(state.cutFailure);
    this.cuts = structuredClone(cuts).sort((a, b) => a.startMs - b.startMs);
    state.cutUpdates.push(structuredClone([this.path, cuts]));
  }

  setPlaybackRate(rate) { this.playbackRate = rate; }

  async play() {
    if (this.wanted) return;
    this.wanted = true;
    const revision = ++this.revision;
    try {
      await this.element.play();
    } catch (error) {
      if (revision === this.revision) this.pause();
      throw error;
    }
  }

  pause() {
    this.wanted = false;
    this.revision += 1;
    this.element.pause();
  }

  seek(positionMs) {
    this.element.currentTime = Math.min(this.durationMs, Math.max(0, positionMs)) / 1000;
  }

  dispose() {
    this.pause();
    this.disposed = true;
    this.element.srcObject = null;
  }
}

test("song editor timeline navigation and lyric selection", async (t) => {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const viewport = element("viewport");
  element("shortcuts-backdrop").hidden = true;
  const inner = element("timeline-inner");
  const visualScroll = () => viewport.scrollLeft - (parseFloat(inner.style.transform?.match(/translateX\(([^)]+)px\)/)?.[1]) || 0);
  inner.getBoundingClientRect = () => ({ left: -visualScroll() });
  const modal = new Element();
  modal.hidden = true;
  modal.querySelector = (selector) => selector.startsWith("#song-editor-")
    ? element(selector.slice("#song-editor-".length)) : new Element();
  const track = { id: "track", path: "audio", title: "Song", artist: "Artist", durationMs: 120000 };
  globalThis.__songEditorTest = {
    modal, discarded: [], saves: [], cutUpdates: [], previewLoads: [], waveforms: [],
    durations: new Map([["audio", 120], ["staged.wav", 120]]),
    state: { tracksById: new Map([[track.id, track]]) },
  };
  globalThis.Audio = Audio;
  globalThis.__CutAudioPreview = CutAudioPreview;
  globalThis.HTMLMediaElement = { HAVE_METADATA: 1 };
  globalThis.HTMLInputElement = class extends Element {
    blur() { globalThis.document.activeElement = null; }
  };
  globalThis.HTMLTextAreaElement = class extends Element {};
  globalThis.HTMLSelectElement = class extends Element {};
  globalThis.HTMLButtonElement = class extends Element {
    hasAttribute(name) { return name === "data-lyric-shift"; }
    dispatchEvent(event) { this.dispatch(event.type, { shiftKey: event.shiftKey }); }
    click() { if (!this.disabled) this.dispatch("click"); }
  };
  globalThis.MouseEvent = class {
    constructor(type, options) { this.type = type; Object.assign(this, options); }
  };
  for (const id of ["shift-from-back", "shift-from-forward"]) {
    elements.set(id, new HTMLButtonElement());
  }
  const confirmElements = Object.fromEntries([
    "confirm-dialog", "confirm-title", "confirm-message", "confirm-cancel", "confirm-accept",
  ].map((id) => [id, new Element()]));
  globalThis.document = new Element();
  document.documentElement = new Element();
  document.activeElement = null;
  viewport.focus = () => { document.activeElement = viewport; };
  document.getElementById = (id) => confirmElements[id] ?? null;
  document.createElement = () => new Element();
  document.body = { appendChild: (menu) => { globalThis.__songEditorTest.menu = menu; } };
  const windowEvents = new Element();
  let timerId = 0;
  const timers = new Map();
  globalThis.window = {
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    innerWidth: 1200,
    innerHeight: 800,
    devicePixelRatio: 1,
  };
  const flushTimers = (delay) => {
    for (const [id, timer] of [...timers]) {
      if (timer.delay !== delay) continue;
      timers.delete(id);
      timer.callback();
    }
  };
  const settle = () => new Promise(setImmediate);
  mountConfirm();

  const frames = new Map();
  let frameId = 0;
  globalThis.requestAnimationFrame = (callback) => {
    frames.set(++frameId, callback);
    return frameId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  const advance = () => {
    const pending = [...frames.values()];
    frames.clear();
    for (const callback of pending) callback();
  };

  openSongEditor(track.id);
  await settle();
  const audio = globalThis.__songEditorTest.audio;
  element("play").dispatch("click");
  await settle();
  for (const [time, scroll] of [[4.9, 0], [5, 0], [5.1, 1], [5.2, 2]]) {
    audio.currentTime = time;
    advance();
    assert.ok(Math.abs(visualScroll() - scroll) < 0.001);
  }
  window.devicePixelRatio = 1.25;
  for (const time of [5.21, 5.23, 5.25, 5.3]) {
    audio.currentTime = time;
    advance();
    const expected = Math.round((time * 10 - 50) * 1.25) / 1.25;
    const playhead = parseFloat(element("playhead").style.transform.match(/translateX\(([^)]+)px\)/)[1]);
    assert.ok(Math.abs(visualScroll() - expected) < 0.001);
    assert.ok(Math.abs(playhead - visualScroll() - 50.4) < 0.001);
  }
  window.devicePixelRatio = 1;
  audio.currentTime = 9;
  advance();
  assert.equal(visualScroll(), 40);

  await t.test("uncut preview plays the original audio without decoding a cut preview", async () => {
    const state = globalThis.__songEditorTest;
    assert.deepEqual(state.previewLoads, []);
    assert.equal(state.audio.src, "audio");
    assert.equal(state.audio.srcObject, undefined);
    assert.equal(state.audio.paused, false);
    assert.equal(element("position").textContent, "00:09.000");
  });

  await t.test("a pending direct preview replacement is cancelled when routing changes", async () => {
    const state = globalThis.__songEditorTest;
    const original = state.audio;
    state.deferMetadata = true;
    state.bypass(true);
    await settle();
    const candidate = state.audio;
    assert.notEqual(candidate, original);
    state.bypass(false);
    candidate.finishMetadata();
    await settle();
    assert.equal(original.paused, false);
    assert.equal(candidate.src, "");
    original.dispatch("timeupdate");
    assert.equal(element("position").textContent, "00:09.000");
    state.audio = original;
    state.deferMetadata = false;
  });

  await t.test("a playing direct preview bypasses the equaliser at the same position", async () => {
    const state = globalThis.__songEditorTest;
    const original = state.audio;
    state.bypass(true);
    await settle();
    const replacement = state.audio;
    assert.notEqual(replacement, original);
    assert.equal(original.paused, true);
    assert.equal(replacement.paused, false);
    assert.equal(replacement.currentTime, 9);
    assert.equal(element("position").textContent, "00:09.000");
  });

  const currentAudio = globalThis.__songEditorTest.audio;
  viewport.dispatch("wheel", { shiftKey: true, deltaY: 200 });
  currentAudio.currentTime = 10;
  advance();
  assert.equal(viewport.scrollLeft, 240);
  viewport.dispatch("wheel", { shiftKey: true, deltaY: -100 });
  advance();
  assert.equal(viewport.scrollLeft, 140);

  element("ruler").dispatch("pointerdown", { clientX: 50 });
  currentAudio.currentTime = 30;
  advance();
  assert.equal(visualScroll(), 250);

  viewport.dispatch("pointerdown", { button: 1 });
  viewport.scrollLeft = 400;
  advance();
  assert.equal(viewport.scrollLeft, 400);
  viewport.scrollLeft = 150;
  advance();
  assert.equal(viewport.scrollLeft, 150);

  element("ruler").dispatch("pointerdown", { clientX: 50 });
  viewport.dispatch("wheel", { deltaX: 100 });
  viewport.scrollLeft += 100;
  advance();
  assert.equal(viewport.scrollLeft, 250);

  element("play").dispatch("click");
  viewport.dispatch("wheel", { shiftKey: true, deltaY: 30 });
  element("play").dispatch("click");
  advance();
  assert.equal(viewport.scrollLeft, 280);

  element("ruler").dispatch("pointerdown", { clientX: 98 });
  viewport.dispatch("wheel", { ctrlKey: true, deltaY: -100, clientX: 0 });
  const zoomedPosition = viewport.scrollLeft;
  const zoomedWidth = element("timeline-inner").style.width;
  const savedPosition = currentAudio.currentTime;
  advance();
  assert.equal(viewport.scrollLeft, zoomedPosition);

  openSongEditor(track.id);
  await settle();
  const reopenedAudio = globalThis.__songEditorTest.audio;
  assert.equal(reopenedAudio.currentTime, savedPosition);
  assert.equal(element("timeline-inner").style.width, zoomedWidth);
  assert.equal(viewport.scrollLeft, zoomedPosition);
  element("play").dispatch("click");
  await settle();
  reopenedAudio.currentTime = 9;
  advance();
  assert.equal(viewport.scrollLeft, zoomedPosition);
  viewport.dispatch("wheel", { ctrlKey: true, deltaY: 100, clientX: 0 });
  viewport.scrollLeft = 0;
  element("ruler").dispatch("pointerdown", { clientX: 0 });
  reopenedAudio.currentTime = 9;
  advance();
  assert.equal(visualScroll(), 40);

  await t.test("uncut playback falls back when the equaliser cannot read the audio", async () => {
    const state = globalThis.__songEditorTest;
    state.failCors = true;
    openSongEditor(track.id);
    await settle();
    state.failCors = false;
    assert.equal(state.audio.src, "audio");
    assert.equal(state.audio.crossOrigin, null);
    assert.match(element("error").textContent, /equaliser cannot read/);
    assert.deepEqual(state.previewLoads, []);
    element("play").dispatch("click");
    assert.equal(state.audio.paused, false);
  });

  await t.test("a failed first cut restores the original playback without saving an edit", async () => {
    const state = globalThis.__songEditorTest;
    openSongEditor(track.id);
    await settle();
    state.audio.currentTime = 10;
    element("play").dispatch("click");
    state.loadFailure = "Audio decoding failed";
    element("cut-start").value = "00:02.000";
    element("cut-end").value = "00:04.000";
    element("add-cut").dispatch("click");
    await settle();
    state.loadFailure = null;
    assert.match(element("error").textContent, /Audio decoding failed/);
    assert.equal(state.audio.src, "audio");
    assert.equal(state.audio.currentTime, 10);
    assert.equal(state.audio.paused, false);
    assert.equal(element("duration").textContent, "02:00.000");
    assert.equal(element("save").disabled, true);
    assert.match(element("cuts").innerHTML, /No cuts added/);
  });

  await t.test("seeking reveals the playhead while paused", async () => {
    const state = globalThis.__songEditorTest;
    state.lyrics = "[01:00.000]Middle";
    openSongEditor(track.id);
    await settle();
    const audio = state.audio;
    assert.equal(audio.paused, true);
    const press = (key) => windowEvents.dispatch("keydown", {
      target: viewport, key, code: key, stopImmediatePropagation() {},
    });

    viewport.scrollLeft = 400;
    press("g");
    press("h");
    assert.equal(audio.currentTime, 0);
    assert.equal(visualScroll(), 0);
    press("g");
    press("l");
    assert.equal(audio.currentTime, 120);
    const width = parseFloat(element("timeline-inner").style.width);
    const scrollLeft = visualScroll();
    assert.ok(scrollLeft > 0);
    assert.equal(scrollLeft, width - viewport.clientWidth);
    assert.ok(width >= scrollLeft && width <= scrollLeft + viewport.clientWidth);

    audio.currentTime = 60;
    viewport.scrollLeft = 500;
    press("l");
    assert.equal(audio.currentTime, 61);
    assert.ok(visualScroll() <= 610 && visualScroll() + viewport.clientWidth >= 610);

    const lyricSeek = new Element();
    lyricSeek.dataset.lyricSeek = "0";
    lyricSeek.closest = () => lyricSeek;
    viewport.scrollLeft = 0;
    element("lines").dispatch("click", { target: lyricSeek });
    assert.equal(audio.currentTime, 60);
    assert.ok(visualScroll() <= 600 && visualScroll() + viewport.clientWidth >= 600);

    viewport.dispatch("wheel", { shiftKey: true, deltaY: -100 });
    const manuallyScrolled = viewport.scrollLeft;
    advance();
    assert.equal(viewport.scrollLeft, manuallyScrolled);

    state.deferMetadata = true;
    openSongEditor(track.id);
    await settle();
    viewport.scrollLeft = 0;
    press("g");
    press("l");
    assert.equal(element("position").textContent, "01:00.000");
    state.deferMetadata = false;
    state.audio.finishMetadata();
    await settle();
    press("g");
    press("l");
    assert.equal(state.audio.currentTime, 120);
    assert.ok(visualScroll() > 0);
  });

  await t.test("Normal mode handles navigation, group shifts and line commands", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:01.000]First\n[00:02.000]Second\n[00:03.000]Third";
    openSongEditor(track.id);
    await settle();
    const audio = state.audio;
    const press = (key, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target: viewport, key, code: key, stopImmediatePropagation() {},
        preventDefault() { prevented = true; }, ...options,
      });
      return prevented;
    };
    const selected = () => element("lyric-track").innerHTML
      .match(/song-editor-chip is-selected(?: is-active)?\"\s+data-chip=\"(\d+)\"/)?.[1] ?? null;
    const times = () => [...element("lines-content").innerHTML.matchAll(/data-lyric-time=\"\d+\"[^>]*value=\"([^\"]*)\"/g)]
      .map((match) => match[1]);
    const texts = () => [...element("lines-content").innerHTML.matchAll(/data-lyric-text=\"\d+\"[^>]*value=\"([^\"]*)\"/g)]
      .map((match) => match[1]);
    const lyricTrack = element("lyric-track");
    let chipHtml = lyricTrack.innerHTML;
    let chipRenders = 0;
    Object.defineProperty(lyricTrack, "innerHTML", {
      configurable: true,
      get: () => chipHtml,
      set(value) { chipHtml = value; chipRenders += 1; },
    });
    lyricTrack.querySelector = (selector) => {
      const match = /^\[data-chip="(\d+)"\]$/.exec(selector);
      if (!match) return null;
      const pattern = new RegExp(`(<button type="button" class=")([^"]*)("[^>]*data-chip="${match[1]}")`);
      if (!pattern.test(chipHtml)) return null;
      return {
        classList: {
          toggle(name, selected) {
            chipHtml = chipHtml.replace(pattern, (_, before, classes, after) => {
              const names = classes.split(" ").filter((entry) => entry !== name);
              if (selected) names.splice(1, 0, name);
              return before + names.join(" ") + after;
            });
          },
        },
      };
    };
    const lineElements = [0, 1, 2].map(() => {
      const row = new Element();
      const button = new Element();
      button.setAttribute = (name, value) => { button[name] = value; };
      row.querySelector = () => button;
      row.button = button;
      return row;
    });
    element("lines").querySelector = (selector) => {
      const match = /^\[data-line="(\d+)"\]$/.exec(selector);
      return match ? lineElements[Number(match[1])] : null;
    };

    state.audio.currentTime = 10;
    assert.equal(press("h"), true);
    assert.equal(audio.currentTime, 9);
    press("l");
    assert.equal(audio.currentTime, 10);
    press("h", { shiftKey: true });
    assert.equal(audio.currentTime, 9.8);
    press("l", { shiftKey: true });
    assert.equal(audio.currentTime, 10);
    press("n");
    assert.equal(audio.currentTime, 0);
    press("m");
    assert.equal(audio.currentTime, 10);

    audio.currentTime = 0;
    audio.dispatch("timeupdate");
    press(" ", { code: "Space" });
    press("c");
    element("lines").scrollTop = 75;
    press("j");
    assert.equal(selected(), "0");
    press("w");
    assert.equal(selected(), null);
    assert.equal(element("lower").dataset.tab, "cuts");
    assert.equal(element("lines").scrollTop, 75);
    assert.equal(element("select-mode").classList.contains("is-on"), true);
    press("j");
    press("q");
    press("k");
    assert.equal(selected(), "0");
    assert.equal(lineElements[0].classList.contains("is-selected"), true);
    const rendersBeforeNavigation = chipRenders;
    press("j");
    assert.equal(selected(), "1");
    assert.equal(lineElements[0].classList.contains("is-selected"), false);
    assert.equal(lineElements[0].button["aria-pressed"], "false");
    assert.equal(lineElements[1].classList.contains("is-selected"), true);
    assert.equal(lineElements[1].button["aria-pressed"], "true");
    assert.equal(chipRenders, rendersBeforeNavigation);
    press("j", { repeat: true });
    assert.equal(selected(), "2");
    press("k");
    assert.equal(selected(), "1");
    press("j");
    assert.equal(selected(), "2");
    press("w");
    assert.equal(selected(), "1");
    assert.equal(element("select-mode").classList.contains("is-on"), true);
    press("j");
    press("q");
    assert.equal(selected(), "1");
    assert.equal(element("select-mode").classList.contains("is-on"), false);
    press("g");
    press("g");
    assert.equal(selected(), "0");
    press("G", { shiftKey: true });
    assert.equal(selected(), "2");
    audio.currentTime = 2.5;
    audio.dispatch("timeupdate");
    press("g");
    press("p");
    assert.equal(selected(), "1");
    press("g");
    press("h");
    assert.equal(audio.currentTime, 0);
    press("g");
    press("l");
    assert.equal(audio.currentTime, 120);

    press("g");
    press("g");
    press("j");
    assert.equal(selected(), "1");
    flushTimers(400);
    assert.equal(selected(), "1");
    press("g");
    press(",", { code: "Comma" });
    assert.deepEqual(times(), ["00:01.000", "00:01.900", "00:02.900"]);
    press(",", { code: "Comma" });
    press(".", { code: "Period", shiftKey: true });
    assert.deepEqual(times(), ["00:01.000", "00:02.800", "00:03.800"]);
    press("h");
    press(".");
    assert.deepEqual(times(), ["00:01.000", "00:02.900", "00:03.800"]);
    press("u");
    assert.deepEqual(times(), ["00:01.000", "00:02.800", "00:03.800"]);
    press("u");
    assert.deepEqual(times(), ["00:01.000", "00:01.800", "00:02.800"]);
    press("U", { shiftKey: true });
    assert.deepEqual(times(), ["00:01.000", "00:02.800", "00:03.800"]);
    press(" ", { code: "Space" });
    press(",", { code: "Comma" });
    assert.deepEqual(times(), ["00:00.900", "00:02.700", "00:03.700"]);
    press(",", { code: "Comma", shiftKey: true });
    assert.deepEqual(times(), ["00:00.000", "00:01.700", "00:02.700"]);

    press("g");
    press("g");
    press("j");
    audio.currentTime = 10;
    press("f");
    assert.equal(times()[1], "00:10.000");
    assert.equal(selected(), "2");
    press("F", { shiftKey: true });
    assert.equal(times()[2], "00:10.000");
    assert.equal(selected(), "2");
    press("P", { shiftKey: true });
    assert.equal(audio.currentTime, 9.5);

    audio.currentTime = 1.5;
    press("O", { shiftKey: true });
    assert.deepEqual(texts(), ["First", "Second", "", "Third"]);
    press("o");
    assert.deepEqual(texts(), ["First", "Second", "", "", "Third"]);
    press("d");
    press("t");
    assert.equal(times()[3], "");
    press("d");
    press("d");
    assert.equal(texts().length, 4);
    press("c");
    assert.equal(texts()[3], "");
    press("u");
    assert.equal(texts()[3], "Third");
    press("U", { shiftKey: true });
    assert.equal(texts()[3], "");

    element("save").dispatch("click");
    await settle();
    assert.equal(modal.hidden, true);
    delete lyricTrack.querySelector;
    delete lyricTrack.innerHTML;
    lyricTrack.innerHTML = chipHtml;
    delete element("lines").querySelector;
  });

  await t.test("Range mode follows and cuts the selected range", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:05.000]Inside";
    openSongEditor(track.id);
    await settle();
    const audio = state.audio;
    const press = (key, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target: viewport, key, code: key, stopImmediatePropagation() {},
        preventDefault() { prevented = true; }, ...options,
      });
      return prevented;
    };
    const times = () => [...element("lines-content").innerHTML.matchAll(/data-lyric-time=\"\d+\"[^>]*value=\"([^\"]*)\"/g)]
      .map((match) => match[1]);
    const texts = () => [...element("lines-content").innerHTML.matchAll(/data-lyric-text=\"\d+\"[^>]*value=\"([^\"]*)\"/g)]
      .map((match) => match[1]);

    audio.currentTime = 5;
    press("v");
    press("l");
    assert.equal(element("cut-start").value, "00:05.000");
    assert.equal(element("cut-end").value, "00:06.000");
    press("v");
    press("o");
    press(",", { code: "Comma" });
    assert.equal(element("cut-start").value, "00:04.900");
    press("p");
    assert.equal(audio.currentTime, 4.9);
    await settle();
    element("play").dispatch("click");
    assert.equal(audio.paused, true);

    press("j");
    press("k");
    assert.equal(element("selection").hidden, true);
    press("j");
    press("w");
    audio.currentTime = 5;
    press("v");
    press("l");
    press("v");
    press("j");
    press("q");
    assert.equal(element("selection").hidden, false);
    press("j");
    press("w");
    press("Escape");
    assert.equal(element("selection").hidden, true);

    element("cut-audio-lyrics").dispatch("click");
    audio.currentTime = 5;
    press("v");
    press("l");
    press("v");
    press("X", { shiftKey: true });
    await settle();
    assert.deepEqual(state.preview.cuts, [{ startMs: 5000, endMs: 6000 }]);
    assert.deepEqual(times(), []);
    assert.deepEqual(texts(), []);
    assert.equal(element("select-mode").classList.contains("is-on"), false);

    press(" ", { code: "Space" });
    press("r");
    assert.equal(element("duration").textContent, "02:00.000");
    assert.deepEqual(times(), ["00:05.000"]);
    assert.deepEqual(texts(), ["Inside"]);
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");
    assert.equal(modal.hidden, true);
  });

  await t.test("Space leader saves in place, opens shortcuts and keeps Timing pointer-only", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.saves = [];
    state.lyrics = "[00:02.000]Later\n[00:01.000]Earlier";
    openSongEditor(track.id);
    await settle();
    const press = (key, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target: viewport, key, code: key, stopImmediatePropagation() {},
        preventDefault() { prevented = true; }, ...options,
      });
      return prevented;
    };
    const times = () => [...element("lines-content").innerHTML.matchAll(/data-lyric-time=\"\d+\"[^>]*value=\"([^\"]*)\"/g)]
      .map((match) => match[1]);

    press(" ", { code: "Space" });
    press("s");
    assert.deepEqual(times(), ["00:01.000", "00:02.000"]);
    press(" ", { code: "Space" });
    press("c");
    assert.equal(element("lower").dataset.tab, "cuts");
    press(" ", { code: "Space" });
    press("l");
    assert.equal(element("lower").dataset.tab, "lyrics");
    press(" ", { code: "Space" });
    press("w");
    await settle();
    assert.equal(modal.hidden, false);
    assert.equal(element("save").disabled, true);
    assert.equal(state.saves.length, 1);

    const shortcutsContent = element("shortcuts-content");
    shortcutsContent.scrollHeight = 480;
    press(" ", { code: "Space" });
    press("/", { code: "Slash" });
    assert.equal(element("shortcuts-backdrop").hidden, false);
    press("j");
    assert.equal(shortcutsContent.scrollTop, 48);
    press("k");
    assert.equal(shortcutsContent.scrollTop, 0);
    shortcutsContent.scrollTop = 100;
    press("g");
    press("g");
    assert.equal(shortcutsContent.scrollTop, 0);
    press("G", { shiftKey: true });
    assert.equal(shortcutsContent.scrollTop, 480);
    press("Escape");
    assert.equal(element("shortcuts-backdrop").hidden, true);
    press("`", { code: "Backquote", shiftKey: true });
    assert.equal(element("shortcuts-backdrop").hidden, false);
    press("Escape");

    const timingToggle = element("timing-toggle");
    const timingControls = element("timing-controls");
    const shiftForward = element("shift-forward");
    timingControls.contains = (target) => target === shiftForward;
    timingToggle.click();
    assert.equal(timingControls.hidden, false);
    modal.dispatch("pointerdown", { target: shiftForward });
    shiftForward.dispatch("click");
    assert.deepEqual(times(), ["00:01.100", "00:02.100"]);
    modal.dispatch("pointerdown", { target: element("play") });
    assert.equal(timingControls.hidden, true);
    press("s");
    assert.equal(timingControls.hidden, true);

    press(" ", { code: "Space" });
    press("w");
    await settle();
    assert.equal(state.saves.length, 2);
    assert.equal(modal.hidden, false);
    press(" ", { code: "Space" });
    press("q");
    assert.equal(modal.hidden, true);
  });

  await t.test("typing mode navigates lines and saves without losing focus", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.saves = [];
    state.lyrics = "[00:01.000]First\n[00:02.000]Second\n[00:03.000]Third";
    openSongEditor(track.id);
    await settle();
    const lines = element("lines");
    const inputs = ["First", "Second", "Third"].map((value, index) => {
      const input = new HTMLInputElement();
      input.dataset.lyricText = String(index);
      input.value = value;
      input.validity = { valid: true };
      input.selectionStart = value.length;
      input.selectionEnd = value.length;
      input.closest = (selector) => selector === ".song-editor-lines" ? lines : null;
      input.focus = () => { document.activeElement = input; };
      input.blur = () => { document.activeElement = null; };
      input.setSelectionRange = (start, end) => {
        input.selectionStart = start;
        input.selectionEnd = end;
        input.caret = [start, end];
      };
      input.setRangeText = (replacement, start, end) => {
        input.value = input.value.slice(0, start) + replacement + input.value.slice(end);
        input.selectionStart = input.selectionEnd = start + replacement.length;
      };
      input.dispatchEvent = () => {
        lines.dispatch("input", { target: input });
        return true;
      };
      return input;
    });
    lines.querySelector = (selector) => {
      const match = /^\[data-lyric-text=\"(\d+)\"\]$/.exec(selector);
      if (!match) return null;
      const input = inputs[Number(match[1])] ?? null;
      const value = element("lines-content").innerHTML.match(new RegExp(`data-lyric-text="${match[1]}"[^>]*value="([^"]*)"`))?.[1];
      if (input && value !== undefined) input.value = value;
      return input;
    };
    const press = (key, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target: viewport, key, code: key, stopImmediatePropagation() {},
        preventDefault() { prevented = true; }, ...options,
      });
      return prevented;
    };

    press("g");
    press("g");
    press("i");
    assert.equal(document.activeElement, inputs[0]);
    assert.deepEqual(inputs[0].caret, [0, 0]);
    press("Escape", { target: inputs[0] });
    press("a");
    assert.deepEqual(inputs[0].caret, [5, 5]);
    press("Enter", { target: inputs[0] });
    assert.equal(document.activeElement, inputs[1]);
    assert.deepEqual(inputs[1].caret, [6, 6]);
    press("Enter", { target: inputs[1], shiftKey: true });
    assert.equal(document.activeElement, inputs[0]);
    assert.deepEqual(inputs[0].caret, [5, 5]);

    press("j", { target: inputs[0] });
    inputs[0].value = "Firstj";
    inputs[0].selectionStart = inputs[0].selectionEnd = 6;
    lines.dispatch("input", { target: inputs[0] });
    press("k", { target: inputs[0] });
    assert.equal(inputs[0].value, "First");
    assert.equal(document.activeElement, null);

    press("i");
    inputs[0].value = "Saved text";
    inputs[0].selectionStart = inputs[0].selectionEnd = 3;
    lines.dispatch("input", { target: inputs[0] });
    assert.equal(press("z", { ctrlKey: true, target: inputs[0] }), true);
    assert.equal(inputs[0].value, "First");
    assert.equal(document.activeElement, inputs[0]);
    assert.deepEqual(inputs[0].caret, [3, 3]);
    assert.equal(press("Z", { ctrlKey: true, shiftKey: true, target: inputs[0] }), true);
    assert.equal(inputs[0].value, "Saved text");
    assert.equal(document.activeElement, inputs[0]);
    const invalidTime = new HTMLInputElement();
    invalidTime.dataset.lyricTime = "0";
    invalidTime.value = "invalid";
    invalidTime.validity = { valid: false };
    invalidTime.closest = (selector) => selector === ".song-editor-lines" ? lines : null;
    invalidTime.setCustomValidity = () => { invalidTime.validity.valid = true; };
    assert.equal(press("z", { ctrlKey: true, target: invalidTime }), true);
    assert.equal(invalidTime.value, "00:01.000");
    assert.equal(invalidTime.validity.valid, true);
    assert.equal(press("s", { ctrlKey: true, target: inputs[0] }), true);
    await settle();
    assert.equal(modal.hidden, false);
    assert.equal(state.saves.length, 1);
    assert.equal(element("save").disabled, true);
    assert.equal(document.activeElement, inputs[0]);
    assert.deepEqual(inputs[0].caret, [3, 3]);
    press("Escape", { target: inputs[0] });
    state.audio.currentTime = 10;
    press("h");
    assert.equal(state.audio.currentTime, 9);
    press(" ", { code: "Space" });
    press("q");
    assert.equal(modal.hidden, true);
  });

  await t.test("standard shortcuts save, restore and close the editor", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.saves = [];
    state.lyrics = "[00:01.000]Words";
    openSongEditor(track.id);
    await settle();
    const press = (key, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target: viewport, key, code: key, stopImmediatePropagation() {},
        preventDefault() { prevented = true; }, ...options,
      });
      return prevented;
    };

    element("shift-forward").click();
    assert.match(element("lines-content").innerHTML, /00:01\.100/);
    assert.equal(press("z", { ctrlKey: true }), true);
    assert.match(element("lines-content").innerHTML, /00:01\.000/);
    assert.equal(press("Z", { ctrlKey: true, shiftKey: true }), true);
    assert.match(element("lines-content").innerHTML, /00:01\.100/);
    assert.equal(press("z", { ctrlKey: true, target: new HTMLInputElement() }), false);

    press("v");
    assert.equal(element("selection").hidden, false);
    press("Escape");
    assert.equal(element("selection").hidden, true);
    assert.equal(modal.hidden, false);
    element("timing-toggle").click();
    press("Escape");
    assert.equal(element("timing-controls").hidden, true);
    assert.equal(modal.hidden, false);

    assert.equal(press("s", { ctrlKey: true }), true);
    await settle();
    assert.equal(state.saves.length, 1);
    assert.equal(element("save").disabled, true);
    assert.equal(modal.hidden, false);
    press("Escape", { repeat: true });
    assert.equal(modal.hidden, false);
    assert.equal(press("Escape"), true);
    assert.equal(modal.hidden, true);
  });

  await t.test("semicolon toggles playback and hold enables double speed", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:01.000]Words";
    openSongEditor(track.id);
    await settle();
    const audio = state.audio;
    const press = () => windowEvents.dispatch("keydown", {
      target: viewport, key: ";", code: "Semicolon", stopImmediatePropagation() {},
    });
    const release = () => windowEvents.dispatch("keyup", {
      target: viewport, key: ";", code: "Semicolon",
    });

    press();
    await settle();
    assert.equal(audio.paused, false);
    release();
    assert.equal(audio.paused, false);
    press();
    release();
    assert.equal(audio.paused, true);
    press();
    release();
    await settle();
    assert.equal(audio.paused, false);
    press();
    flushTimers(300);
    assert.equal(audio.playbackRate, 2);
    release();
    assert.equal(audio.playbackRate, 1);
    assert.equal(audio.paused, false);
    element("close").dispatch("click");
  });

  await t.test("one highlight follows active lyrics and respects reduced motion", async () => {
    globalThis.__songEditorTest.lyrics = "[00:01.000]First\n[00:02.000]Second\n[00:03.000]Third";
    openSongEditor(track.id);
    await settle();
    globalThis.__songEditorTest.reducedMotion = false;

    const lines = element("lines");
    const content = element("lines-content");
    lines.scrollTop = 0;
    lines.scrollCalls = [];
    lines.getBoundingClientRect = () => ({ top: 0, bottom: 100, height: 100 });
    globalThis.getComputedStyle = () => ({ height: "200px" });
    const rows = [0, 120, 240].map((top, index) => {
      const row = new Element();
      row.dataset.line = String(index);
      row.offsetTop = top;
      row.offsetHeight = 40;
      row.classList.toggle = (name, on) => { if (name === "is-active") row.active = on; };
      row.getBoundingClientRect = () => ({
        top: (top - lines.scrollTop) / 2,
        bottom: (top + 40 - lines.scrollTop) / 2,
      });
      return row;
    });
    lines.querySelectorAll = (selector) => selector === "[data-line]" ? rows : [];
    const audio = globalThis.__songEditorTest.audio;

    audio.currentTime = 1;
    audio.dispatch("timeupdate");
    assert.equal(rows[0].active, true);
    assert.equal(content.classList.contains("is-highlighted"), true);
    assert.equal(content.style["--highlight-top"], "0px");
    assert.equal(content.style["--highlight-height"], "40px");
    assert.deepEqual(lines.scrollCalls.at(-1), { top: 0, behavior: "smooth" });

    audio.currentTime = 3;
    audio.dispatch("timeupdate");
    assert.equal(rows[0].active, false);
    assert.equal(rows[2].active, true);
    assert.equal(content.classList.contains("is-highlighted"), true);
    assert.equal(content.style["--highlight-top"], "240px");
    assert.deepEqual(lines.scrollCalls.at(-1), { top: 80, behavior: "smooth" });
    const calls = lines.scrollCalls.length;
    audio.dispatch("timeupdate");
    assert.equal(lines.scrollCalls.length, calls);

    rows[2].offsetTop = 250;
    rows[2].offsetHeight = 50;
    windowEvents.dispatch("resize");
    assert.equal(content.style["--highlight-top"], "250px");
    assert.equal(content.style["--highlight-height"], "50px");

    element("shift-forward").dispatch("click");
    assert.equal(content.classList.contains("is-highlighted"), true);
    assert.equal(content.style["--highlight-top"], "120px");
    element("undo").dispatch("click");
    await settle();
    assert.equal(content.classList.contains("is-highlighted"), true);
    assert.equal(content.style["--highlight-top"], "250px");

    globalThis.__songEditorTest.reducedMotion = true;
    audio.currentTime = 1;
    audio.dispatch("timeupdate");
    assert.equal(content.style["--highlight-top"], "0px");
    assert.deepEqual(lines.scrollCalls.at(-1), { top: 0, behavior: "instant" });
    audio.currentTime = 0;
    audio.dispatch("timeupdate");
    assert.deepEqual(lines.scrollCalls.at(-1), { top: 0, behavior: "instant" });
    assert.equal(rows[0].active, false);
    assert.equal(content.classList.contains("is-highlighted"), false);
    assert.equal(content.style["--highlight-top"], undefined);

    globalThis.__songEditorTest.reducedMotion = false;
    audio.currentTime = 3;
    audio.dispatch("timeupdate");
    assert.equal(content.classList.contains("is-highlighted"), true);
    assert.equal(content.style["--highlight-top"], "250px");
    globalThis.__songEditorTest.reducedMotion = true;

    lines.querySelectorAll = () => [];
  });

  await t.test("playback updates lyric elements only when the active line changes", async () => {
    const state = globalThis.__songEditorTest;
    state.lyrics = "[00:01.000]First\n[00:02.000]Second";
    openSongEditor(track.id);
    await settle();

    const lines = element("lines");
    const lyricTrack = element("lyric-track");
    const rows = [0, 1].map((index) => {
      const row = new Element();
      row.dataset.line = String(index);
      row.getBoundingClientRect = () => ({ top: 0, bottom: 40 });
      return row;
    });
    const chips = [0, 1].map((index) => {
      const chip = new Element();
      chip.dataset.chip = String(index);
      return chip;
    });
    let rowQueries = 0;
    let chipQueries = 0;
    lines.querySelectorAll = (selector) => {
      if (selector !== "[data-line]") return [];
      rowQueries += 1;
      return rows;
    };
    lyricTrack.querySelectorAll = (selector) => {
      if (selector !== "[data-chip]") return [];
      chipQueries += 1;
      return chips;
    };
    const audio = state.audio;
    audio.currentTime = 1;
    audio.dispatch("timeupdate");
    assert.equal(rows[0].classList.contains("is-active"), true);
    assert.equal(chips[0].classList.contains("is-active"), true);

    rowQueries = 0;
    chipQueries = 0;
    element("play").dispatch("click");
    await settle();
    for (let i = 0; i < 5; i += 1) {
      audio.currentTime += 0.1;
      advance();
      audio.dispatch("timeupdate");
    }
    assert.equal(rowQueries, 0);
    assert.equal(chipQueries, 0);
    assert.equal(element("position").textContent, "00:01.500");
    assert.equal(element("playhead").style.transform, "translateX(15px)");

    audio.currentTime = 2;
    advance();
    assert.equal(rows[0].classList.contains("is-active"), false);
    assert.equal(rows[1].classList.contains("is-active"), true);
    assert.equal(chips[0].classList.contains("is-active"), false);
    assert.equal(chips[1].classList.contains("is-active"), true);
    const input = new HTMLInputElement();
    input.dataset.lyricText = "1";
    lines.dispatch("focusin", { target: input });
    assert.match(lyricTrack.innerHTML, /song-editor-chip[^"]*is-active[^"]*"[\s\n]+data-chip="1"/);

    lines.querySelectorAll = () => [];
    lyricTrack.querySelectorAll = () => [];
  });

  await t.test("rapid lyric dragging paints once per frame and commits the final position", async () => {
    const state = globalThis.__songEditorTest;
    state.lyrics = "[00:01.000]First\n[00:02.000]Second";
    openSongEditor(track.id);
    await settle();
    const lyricTrack = element("lyric-track");
    const chip = new Element();
    chip.dataset.chip = "0";
    chip.closest = (selector) => selector === "[data-chip]" ? chip : null;
    let html = lyricTrack.innerHTML;
    let paints = 0;
    Object.defineProperty(lyricTrack, "innerHTML", {
      configurable: true,
      get: () => html,
      set(value) { html = value; paints += 1; },
    });

    lyricTrack.dispatch("pointerdown", { target: chip, clientX: 10, pointerId: 1 });
    paints = 0;
    for (const clientX of [20, 30, 40, 50]) {
      windowEvents.dispatch("pointermove", { clientX, pointerId: 1 });
    }
    assert.equal(paints, 0);
    advance();
    assert.equal(paints, 1);
    windowEvents.dispatch("pointermove", { clientX: 60, pointerId: 1 });
    windowEvents.dispatch("pointerup", { clientX: 60, pointerId: 1 });
    assert.match(element("lines-content").innerHTML, /data-lyric-time="0"[^>]*value="00:06.000"/);
    assert.match(lyricTrack.innerHTML, /data-chip="0" style="left:60px/);
    const committedPaints = paints;
    advance();
    assert.equal(paints, committedPaints);
    element("undo").dispatch("click");
    assert.match(element("lines-content").innerHTML, /data-lyric-time="0"[^>]*value="00:01.000"/);
    delete lyricTrack.innerHTML;
    lyricTrack.innerHTML = html;
  });

  await t.test("holding semicolon does not repeatedly interrupt preview playback", async () => {
    const state = globalThis.__songEditorTest;
    openSongEditor(track.id);
    await settle();
    const audio = state.audio;
    assert.equal(audio.preload, "auto");
    const press = (repeat) => windowEvents.dispatch("keydown", {
      target: viewport, key: ";", code: "Semicolon", repeat,
    });
    const release = () => windowEvents.dispatch("keyup", { target: viewport, key: ";", code: "Semicolon" });
    press(false);
    assert.equal(audio.paused, false);
    press(true);
    press(true);
    flushTimers(300);
    assert.equal(audio.playbackRate, 1);
    release();
    assert.equal(audio.paused, false);
    press(false);
    flushTimers(300);
    assert.equal(audio.playbackRate, 2);
    release();
    assert.equal(audio.playbackRate, 1);
    assert.equal(audio.paused, false);
    press(false);
    release();
    assert.equal(audio.paused, true);
    press(false);
    release();
    press(false);
    flushTimers(300);
    windowEvents.dispatch("blur");
    assert.equal(audio.playbackRate, 1);
    assert.equal(audio.paused, false);
  });

  await t.test("an interrupted play request cannot report an error after playback resumes", async () => {
    const state = globalThis.__songEditorTest;
    openSongEditor(track.id);
    await settle();
    const audio = state.audio;
    const play = audio.play.bind(audio);
    let rejectFirst;
    let requests = 0;
    audio.play = () => {
      const result = play();
      return ++requests === 1 ? new Promise((_, reject) => { rejectFirst = reject; }) : result;
    };

    element("play").dispatch("click");
    element("play").dispatch("click");
    element("play").dispatch("click");
    rejectFirst(new Error("Interrupted"));
    await settle();
    assert.equal(audio.paused, false);
    assert.equal(element("error").textContent, "");

    element("play").dispatch("click");
    audio.play = () => {
      play();
      return Promise.reject(new Error("Preview failed"));
    };
    element("play").dispatch("click");
    await settle();
    assert.equal(element("error").textContent, "Preview failed");
  });

  await t.test("lyric selection clears outside its fields and timeline chip", async () => {
    globalThis.__songEditorTest.lyrics = "[00:01.000]First\n[00:02.000]Second";
    openSongEditor(track.id);
    await settle();

    const lines = element("lines");
    const lyricTrack = element("lyric-track");
    const input = new HTMLInputElement();
    input.dataset.lyricText = "0";
    input.value = "Edited";
    input.closest = (selector) => selector === "[data-lyric-time], [data-lyric-text]" ? input : null;
    lines.contains = (target) => target === input;
    const selected = () => lyricTrack.innerHTML.match(/song-editor-chip is-selected(?: is-active)?"\s+data-chip="(\d+)"/)?.[1] ?? null;

    document.activeElement = input;
    lines.dispatch("focusin", { target: input });
    lines.dispatch("input", { target: input });
    assert.equal(selected(), "0");
    modal.dispatch("pointerdown", { target: input });
    assert.equal(selected(), "0");
    assert.equal(document.activeElement, input);

    modal.dispatch("pointerdown", { target: new Element() });
    assert.equal(selected(), null);
    assert.equal(document.activeElement, null);

    document.activeElement = input;
    lines.dispatch("focusin", { target: input });
    modal.dispatch("pointerdown", { target: element("wave-track") });
    assert.equal(selected(), null);
    assert.equal(document.activeElement, null);

    document.activeElement = input;
    lines.dispatch("focusin", { target: input });
    const chip = new Element();
    chip.dataset.chip = "1";
    chip.closest = (selector) => selector === "[data-chip]" ? chip : null;
    modal.dispatch("pointerdown", { target: chip });
    lyricTrack.dispatch("pointerdown", { target: chip, pointerId: 1 });
    windowEvents.dispatch("pointerup", { pointerId: 1 });
    assert.equal(selected(), "1");
    assert.equal(document.activeElement, null);

    modal.dispatch("pointerdown", { target: chip });
    assert.equal(selected(), "1");
    modal.dispatch("pointerdown", { target: input });
    assert.equal(selected(), null);
    document.activeElement = input;
    lines.dispatch("focusin", { target: input });
    assert.equal(selected(), "0");
    const close = element("close");
    close.closest = (selector) => selector === "#song-editor-close, [data-shift-from]" ? close : null;
    modal.dispatch("pointerdown", { target: close });
    assert.equal(selected(), "0");
    assert.equal(document.activeElement, input);
    modal.dispatch("pointerdown", { target: element("play") });
    assert.equal(selected(), null);
  });

  await t.test("discard confirmation preserves edits until explicitly accepted", async () => {
    element("undo").dispatch("click");
    globalThis.__songEditorTest.lyrics = "[00:01.000]Original";
    openSongEditor(track.id);
    await settle();

    const input = new HTMLInputElement();
    input.dataset.lyricText = "0";
    input.value = "Edited";
    element("lines").dispatch("input", { target: input });
    element("add-line").dispatch("click");
    element("import-audio").dispatch("click");
    await settle();
    assert.equal(element("save").disabled, false);
    assert.equal(element("source").textContent, "Replacement: replacement.wav");
    assert.match(element("lines-content").innerHTML, /Edited/);

    const dialog = confirmElements["confirm-dialog"];
    const cancel = confirmElements["confirm-cancel"];
    const accept = confirmElements["confirm-accept"];
    let audio = globalThis.__songEditorTest.audio;
    element("play").dispatch("click");
    let lines = element("lines-content").innerHTML;
    const assertUnchanged = () => {
      assert.equal(modal.hidden, false);
      assert.equal(element("lines-content").innerHTML, lines);
      assert.equal(element("source").textContent, "Replacement: replacement.wav");
      assert.equal(element("save").disabled, false);
      assert.equal(globalThis.__songEditorTest.audio, audio);
      assert.equal(audio.paused, false);
      assert.deepEqual(globalThis.__songEditorTest.discarded, []);
    };
    const finishDialog = async () => {
      flushTimers(220);
      await settle();
    };

    element("close").dispatch("click");
    assert.equal(dialog.open, true);
    assert.equal(confirmElements["confirm-title"].textContent, "Discard unsaved changes?");
    assert.equal(cancel.textContent, "Cancel");
    assert.equal(accept.textContent, "Discard");
    assert.equal(accept.classList.contains("pill-danger"), true);
    assertUnchanged();
    element("close").dispatch("click");
    cancel.dispatch("click");
    await finishDialog();
    assert.equal(dialog.open, false);
    assertUnchanged();

    let prevented = false;
    windowEvents.dispatch("keydown", {
      key: "Escape", preventDefault() { prevented = true; }, stopImmediatePropagation() {},
    });
    assert.equal(prevented, true);
    assert.equal(dialog.open, true);
    prevented = false;
    dialog.dispatch("cancel", { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    await finishDialog();
    assertUnchanged();

    element("close").dispatch("click");
    let stopped = false;
    dialog.dispatch("keydown", { stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    dialog.dispatch("click");
    await finishDialog();
    assertUnchanged();

    openSongEditor(track.id);
    assert.equal(dialog.open, true);
    cancel.dispatch("click");
    await finishDialog();
    assertUnchanged();

    element("undo").dispatch("click");
    await settle();
    assert.equal(element("source").textContent, "Library audio");
    element("redo").dispatch("click");
    await settle();
    audio = globalThis.__songEditorTest.audio;
    element("play").dispatch("click");
    lines = element("lines-content").innerHTML;
    assertUnchanged();

    let otherDismissals = 0;
    const otherPopup = () => { otherDismissals += 1; };
    const otherUi = () => {};
    assert.equal(claimOverlay(otherUi, "ui"), "blocked");
    claimOverlay(otherPopup, "popup");
    assertUnchanged();
    prevented = false;
    windowEvents.dispatch("keydown", {
      key: "Escape", preventDefault() { prevented = true; }, stopImmediatePropagation() {},
    });
    assert.equal(prevented, false);
    assert.equal(dialog.open, false);
    releaseOverlay(otherPopup, "popup");

    element("close").dispatch("click");
    claimOverlay(otherPopup, "popup");
    await finishDialog();
    assert.equal(otherDismissals, 0);
    assertUnchanged();
    dismissOverlay("popup");
    assert.equal(otherDismissals, 1);
    releaseOverlay(otherPopup, "popup");

    element("close").dispatch("click");
    accept.dispatch("click");
    assertUnchanged();
    await finishDialog();
    await settle();
    assert.equal(modal.hidden, true);
    assert.equal(audio.paused, true);
    assert.deepEqual(globalThis.__songEditorTest.discarded, ["staged.wav"]);

    openSongEditor(track.id);
    await settle();
    element("close").dispatch("click");
    assert.equal(modal.hidden, true);
    assert.equal(dialog.open, false);
  });

  await t.test("semicolon controls the preview after clicking editor buttons", async () => {
    globalThis.__songEditorTest.lyrics = "[00:01.000]Words";
    openSongEditor(track.id);
    await settle();
    const audio = globalThis.__songEditorTest.audio;
    const pressTransport = (target, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target, key: ";", code: "Semicolon", preventDefault() { prevented = true; }, ...options,
      });
      return prevented;
    };
    const releaseTransport = (target) => windowEvents.dispatch("keyup", {
      target, key: ";", code: "Semicolon",
    });

    for (const shiftButton of [false, true]) {
      const button = new HTMLButtonElement();
      button.hasAttribute = (name) => shiftButton && name === "data-lyric-shift";
      let clicks = 0;
      button.addEventListener("click", () => { clicks += 1; });
      button.click();
      assert.equal(clicks, 1);
      assert.equal(audio.paused, true);
      assert.equal(pressTransport(button), true);
      assert.equal(audio.paused, false);
      assert.equal(clicks, 1);
      assert.equal(pressTransport(button, { repeat: true }), true);
      assert.equal(audio.paused, false);
      assert.equal(clicks, 1);
      releaseTransport(button);
      assert.equal(pressTransport(button), true);
      releaseTransport(button);
      assert.equal(audio.paused, true);
      assert.equal(clicks, 1);
    }

    for (const field of [
      new HTMLInputElement(), new HTMLTextAreaElement(), new HTMLSelectElement(),
      Object.assign(new Element(), { isContentEditable: true }),
    ]) {
      assert.equal(pressTransport(field), false);
      assert.equal(audio.paused, true);
    }
    element("close").dispatch("click");
  });

  await t.test("shift from the selected line leaves earlier lyrics unchanged", async () => {
    globalThis.__songEditorTest.lyrics = "[00:01.000]Before\n[00:02.000]Selected\nUntimed\n[00:03.000]After\n[00:00.050]Low";
    openSongEditor(track.id);
    await settle();

    const lines = element("lines");
    const back = element("shift-from-back");
    const forward = element("shift-from-forward");
    const times = () => [...element("lines-content").innerHTML.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)]
      .map((match) => match[1]);
    const original = ["00:01.000", "00:02.000", "", "00:03.000", "00:00.050"];
    assert.deepEqual(times(), original);
    assert.equal(back.disabled, true);
    assert.equal(forward.disabled, true);
    back.dispatch("click");
    assert.deepEqual(times(), original);

    const rows = original.map((_, index) => {
      const row = new Element();
      row.dataset.line = String(index);
      row.offsetTop = index * 40;
      row.offsetHeight = 40;
      row.getBoundingClientRect = () => ({ top: index * 40, bottom: index * 40 + 40 });
      return row;
    });
    lines.querySelectorAll = (selector) => selector === "[data-line]" ? rows : [];
    const input = new HTMLInputElement();
    input.dataset.lyricText = "1";
    lines.dispatch("focusin", { target: input });
    assert.equal(back.disabled, false);
    assert.equal(forward.disabled, false);
    assert.equal(rows[1].classList.contains("is-selected"), true);
    assert.equal(rows[0].classList.contains("is-selected"), false);

    back.closest = (selector) => selector === "#song-editor-close, [data-shift-from]" ? back : null;
    modal.dispatch("pointerdown", { target: back });
    back.dispatch("click");
    assert.deepEqual(times(), ["00:01.000", "00:01.900", "", "00:02.900", "00:00.000"]);
    assert.match(element("lines-content").innerHTML, /song-editor-line is-selected" data-line="1"/);
    assert.equal(back.disabled, false);

    forward.dispatch("click", { shiftKey: true });
    assert.deepEqual(times(), ["00:01.000", "00:02.400", "", "00:03.400", "00:00.500"]);
    let prevented = false;
    windowEvents.dispatch("keydown", {
      target: back, key: "Enter", code: "Enter", shiftKey: true,
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, false);
    assert.deepEqual(times(), ["00:01.000", "00:02.400", "", "00:03.400", "00:00.500"]);
    forward.dispatch("click");
    assert.deepEqual(times(), ["00:01.000", "00:02.500", "", "00:03.500", "00:00.600"]);

    let reported = false;
    lines.querySelector = (selector) => selector === "input:invalid"
      ? { reportValidity() { reported = true; } } : null;
    back.dispatch("click");
    assert.equal(reported, true);
    assert.deepEqual(times(), ["00:01.000", "00:02.500", "", "00:03.500", "00:00.600"]);
    lines.querySelector = () => null;

    element("undo").dispatch("click");
    assert.deepEqual(times(), ["00:01.000", "00:02.400", "", "00:03.400", "00:00.500"]);
    assert.equal(back.disabled, true);
    element("redo").dispatch("click");
    assert.deepEqual(times(), ["00:01.000", "00:02.500", "", "00:03.500", "00:00.600"]);

    const chip = new Element();
    chip.dataset.chip = "3";
    chip.closest = (selector) => selector === "[data-chip]" ? chip : null;
    element("lyric-track").dispatch("pointerdown", { target: chip, pointerId: 1 });
    windowEvents.dispatch("pointerup", { pointerId: 1 });
    assert.equal(back.disabled, false);
    back.dispatch("click", { shiftKey: true });
    assert.deepEqual(times(), ["00:01.000", "00:02.500", "", "00:03.000", "00:00.100"]);

    input.dataset.lyricText = "2";
    lines.dispatch("focusin", { target: input });
    forward.dispatch("click");
    assert.deepEqual(times(), ["00:01.000", "00:02.500", "", "00:03.100", "00:00.200"]);
    input.dataset.lyricText = "4";
    lines.dispatch("focusin", { target: input });
    back.dispatch("click");
    assert.deepEqual(times(), ["00:01.000", "00:02.500", "", "00:03.100", "00:00.100"]);

    modal.dispatch("pointerdown", { target: element("play") });
    assert.equal(back.disabled, true);
    assert.equal(forward.disabled, true);
    lines.querySelectorAll = () => [];
  });

  await t.test("audio cuts leave existing lyrics untouched and retain explicit lyric edits", async () => {
    element("close").dispatch("click");
    confirmElements["confirm-accept"].dispatch("click");
    flushTimers(220);
    await settle();
    assert.equal(modal.hidden, true);

    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    const addCut = async (start, end) => {
      element("cut-start").value = start;
      element("cut-end").value = end;
      element("add-cut").dispatch("click");
      await settle();
    };
    const original = "[ar:Singer]\r\n[offset:250]\r\n[00:01.25]Before\r\n[00:03.25][00:08.25]Repeated\r\n";
    state.lyrics = original;
    openSongEditor(track.id);
    await settle();
    const before = element("lines-content").innerHTML;
    const chipPositions = () => [...element("lyric-track").innerHTML.matchAll(/data-chip="\d+" style="left:([\d.]+)px/g)]
      .map((match) => Number(match[1]));
    const chips = chipPositions();
    await addCut("00:02.000", "00:04.000");
    await addCut("00:06.000", "00:07.000");
    assert.equal(element("lines-content").innerHTML, before);
    chipPositions().forEach((position, index) => assert.ok(Math.abs(position - chips[index]) < 0.001));
    assert.equal(state.preview.path, "audio");
    assert.equal(state.audio.path, "");
    element("save").dispatch("click");
    await settle();
    const firstSave = state.saves.pop();
    assert.deepEqual(firstSave.slice(0, 6), [track.id, track.path, original, null, null, []]);
    assert.deepEqual(firstSave[6].cuts.map(({ ranges, withLyrics }) => ({ ranges, withLyrics })), [
      { ranges: [{ startMs: 2000, endMs: 4000 }], withLyrics: false },
      { ranges: [{ startMs: 8000, endMs: 9000 }], withLyrics: false },
    ]);
    assert.equal(modal.hidden, true);

    const lyrics = "[00:01.000]Before\n[00:03.000]Inside\n[00:08.000]After\nUntimed\n";
    state.savedCuts = null;
    state.lyrics = lyrics;
    openSongEditor(track.id);
    await settle();
    const input = new HTMLInputElement();
    input.dataset.lyricText = "1";
    input.value = "Edited";
    element("lines").dispatch("input", { target: input });
    element("shift-forward").dispatch("click");
    element("import-audio").dispatch("click");
    await settle();
    await addCut("00:02.000", "00:04.000");
    await addCut("00:06.000", "00:07.000");
    assert.equal(state.previewLoads.at(-1)[0], "staged.wav");
    assert.equal(state.cutUpdates.at(-1)[0], "staged.wav");
    element("save").dispatch("click");
    await settle();
    const replacementSave = state.saves.pop();
    assert.deepEqual(replacementSave.slice(0, 6), [
      track.id, track.path, lyrics,
      "[00:01.100]Before\n[00:03.100]Edited\n[00:08.100]After\nUntimed\n",
      "staged.wav", [],
    ]);
    assert.equal(replacementSave[6].cuts.length, 2);
    assert.equal(modal.hidden, true);

    state.savedCuts = null;
    state.lyrics = null;
    openSongEditor(track.id);
    await settle();
    await addCut("00:02.000", "00:04.000");
    element("save").dispatch("click");
    await settle();
    const noLyricsSave = state.saves.pop();
    assert.deepEqual(noLyricsSave.slice(0, 6), [track.id, track.path, null, null, null, []]);
    assert.equal(noLyricsSave[6].cuts.length, 1);
    assert.equal(modal.hidden, true);
  });

  await t.test("new lyric lines are inserted at the playhead and saved in order", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:02.000]First\nUntimed\n[00:08.000]Last\n";
    openSongEditor(track.id);
    await settle();
    const lines = element("lines");
    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    let focused = "";
    lines.querySelector = (selector) => selector.startsWith("[data-lyric-text=")
      ? { focus() { focused = selector; } } : null;
    const add = (time, index, text) => {
      state.audio.currentTime = time;
      element("add-line").dispatch("click");
      assert.equal(focused, `[data-lyric-text="${index}"]`);
      const input = new HTMLInputElement();
      input.dataset.lyricText = String(index);
      input.value = text;
      lines.dispatch("input", { target: input });
    };
    add(5, 2, "Middle");
    add(0, 0, "Start");
    add(8, 5, "Same time");
    const expected = [
      ["00:00.000", "Start"], ["00:02.000", "First"], ["", "Untimed"],
      ["00:05.000", "Middle"], ["00:08.000", "Last"], ["00:08.000", "Same time"],
    ];
    element("undo").dispatch("click");
    element("redo").dispatch("click");
    assert.deepEqual(entries(), expected);
    element("undo").dispatch("click");
    element("undo").dispatch("click");
    assert.deepEqual(entries(), expected.slice(0, -1));
    element("redo").dispatch("click");
    element("redo").dispatch("click");
    assert.deepEqual(entries(), expected);
    lines.querySelector = () => null;
    element("save").dispatch("click");
    await settle();
    openSongEditor(track.id);
    await settle();
    assert.deepEqual(entries(), expected);
    element("close").dispatch("click");
  });

  await t.test("new lines retain their order when hidden lyric cuts are restored", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:01.000]Before\n[00:03.000]Hidden\n[00:08.000]After\n";
    openSongEditor(track.id);
    await settle();
    element("cut-audio-lyrics").dispatch("click");
    element("cut-start").value = "00:02.000";
    element("cut-end").value = "00:04.000";
    element("add-cut").dispatch("click");
    await settle();
    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    const add = (time, index, text) => {
      state.audio.currentTime = time;
      element("add-line").dispatch("click");
      const input = new HTMLInputElement();
      input.dataset.lyricText = String(index);
      input.value = text;
      element("lines").dispatch("input", { target: input });
    };
    add(1.5, 1, "Before hidden");
    add(2.5, 2, "After hidden");
    element("save").dispatch("click");
    await settle();
    openSongEditor(track.id);
    await settle();
    const restore = new Element();
    restore.dataset.removeCut = "0";
    restore.closest = () => restore;
    element("cuts").dispatch("click", { target: restore });
    await settle();
    assert.deepEqual(entries(), [
      ["00:01.000", "Before"], ["00:01.500", "Before hidden"], ["00:03.000", "Hidden"],
      ["00:04.500", "After hidden"], ["00:08.000", "After"],
    ]);
    element("save").dispatch("click");
    await settle();
  });

  await t.test("sorting fixes existing lines without losing untimed lyrics or restored cuts", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:01.000]Before\n[00:03.000]Hidden\n[00:08.000]After\n[00:02.000]Old added\nUntimed\n";
    openSongEditor(track.id);
    await settle();
    element("cut-audio-lyrics").dispatch("click");
    element("cut-start").value = "00:02.500";
    element("cut-end").value = "00:04.000";
    element("add-cut").dispatch("click");
    await settle();
    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    const unsorted = entries();
    const sorted = [["00:01.000", "Before"], ["00:02.000", "Old added"], ["00:06.500", "After"], ["", "Untimed"]];
    let reported = false;
    element("lines").querySelector = (selector) => selector === "input:invalid"
      ? { reportValidity() { reported = true; } } : null;
    element("sort-lines").dispatch("click");
    assert.equal(reported, true);
    assert.deepEqual(entries(), unsorted);
    element("lines").querySelector = () => null;
    element("sort-lines").dispatch("click");
    assert.deepEqual(entries(), sorted);
    element("undo").dispatch("click");
    assert.deepEqual(entries(), unsorted);
    element("redo").dispatch("click");
    assert.deepEqual(entries(), sorted);
    element("save").dispatch("click");
    await settle();
    openSongEditor(track.id);
    await settle();
    assert.deepEqual(entries(), sorted);
    const restore = new Element();
    restore.dataset.removeCut = "0";
    restore.closest = () => restore;
    element("cuts").dispatch("click", { target: restore });
    await settle();
    assert.deepEqual(entries(), [
      ["00:01.000", "Before"], ["00:02.000", "Old added"], ["00:03.000", "Hidden"],
      ["00:08.000", "After"], ["", "Untimed"],
    ]);
    element("save").dispatch("click");
    await settle();
  });

  await t.test("audio and lyric cuts remove timed lines and preserve later edits", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    const original = "[ar:Singer]\n[00:01.000]Before\n[00:02.000]Start\n[00:03.000]Inside\n[00:04.000]End\n[00:08.000]After\nUntimed\n";
    state.lyrics = original;
    state.saves = [];
    openSongEditor(track.id);
    await settle();
    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    const initial = [
      ["00:01.000", "Before"], ["00:02.000", "Start"], ["00:03.000", "Inside"],
      ["00:04.000", "End"], ["00:08.000", "After"], ["", "Untimed"],
    ];
    const cut = [
      ["00:01.000", "Before"], ["00:02.000", "End"], ["00:06.000", "After"], ["", "Untimed"],
    ];
    const addCut = async (start, end) => {
      element("cut-start").value = start;
      element("cut-end").value = end;
      element("add-cut").dispatch("click");
      await settle();
    };
    const restoreCut = async (index) => {
      const button = new Element();
      button.dataset.removeCut = String(index);
      button.closest = () => button;
      element("cuts").dispatch("click", { target: button });
      await settle();
    };

    assert.equal(element("cut-audio-only").classList.contains("is-on"), true);
    element("cut-audio-lyrics").dispatch("click");
    assert.equal(element("cut-audio-lyrics").classList.contains("is-on"), true);
    assert.match(element("cut-mode-hint").textContent, /Timed lines in the cut are removed/);
    element("cut-start").value = "00:02.000";
    element("cut-end").value = "00:04.000";
    element("add-cut").dispatch("click");
    await settle();
    assert.deepEqual(entries(), cut);
    assert.match(element("cuts").innerHTML, /audio &amp; lyrics/);
    const chipLeft = /data-chip="2" style="left:([\d.]+)px/.exec(element("lyric-track").innerHTML);
    assert.ok(chipLeft && Math.abs(Number(chipLeft[1]) - 60) < 0.001);
    assert.equal(state.preview.path, "audio");

    element("undo").dispatch("click");
    assert.deepEqual(entries(), initial);
    assert.deepEqual(state.preview.cuts, []);
    assert.equal(element("cut-audio-lyrics").classList.contains("is-on"), true);
    element("redo").dispatch("click");
    assert.deepEqual(entries(), cut);
    assert.deepEqual(state.preview.cuts, [{ startMs: 2000, endMs: 4000 }]);

    state.cutFailure = "Cut preview failed";
    await addCut("00:05.000", "00:07.000");
    assert.equal(element("error").textContent, "Cut preview failed");
    assert.deepEqual(entries(), cut);
    assert.deepEqual(state.preview.cuts, [{ startMs: 2000, endMs: 4000 }]);
    state.cutFailure = null;
    let reported = false;
    element("lines").querySelector = (selector) => selector === "input:invalid"
      ? { reportValidity() { reported = true; } } : null;
    await addCut("00:05.000", "00:07.000");
    assert.equal(reported, true);
    assert.deepEqual(entries(), cut);
    element("lines").querySelector = () => null;

    const input = new HTMLInputElement();
    input.dataset.lyricText = "2";
    input.value = "Edited after the cut";
    element("lines").dispatch("input", { target: input });
    await restoreCut(0);
    assert.deepEqual(entries(), initial.map((entry) => entry[1] === "After"
      ? [entry[0], "Edited after the cut"] : entry));
    assert.deepEqual(state.preview.cuts, []);
    element("undo").dispatch("click");
    assert.deepEqual(state.preview.cuts, [{ startMs: 2000, endMs: 4000 }]);
    assert.deepEqual(entries(), cut.map((entry) => entry[1] === "After"
      ? [entry[0], "Edited after the cut"] : entry));
    element("save").dispatch("click");
    await settle();
    const saved = state.saves.pop();
    assert.deepEqual(saved.slice(0, 6), [
      track.id, track.path, original,
      "[ar:Singer]\n[00:01.000]Before\n[00:02.000]End\n[00:06.000]Edited after the cut\nUntimed\n",
      null, [],
    ]);
    assert.equal(saved[6].cuts[0].removedLyrics.length, 2);
    assert.equal(modal.hidden, true);
  });

  await t.test("saved grouped cuts reopen and restore lyrics without overwriting external changes", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:01.000]Before\n[00:03.000]Removed\n[00:08.000]After\nUntimed\n";
    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    const addCut = async (start, end) => {
      element("cut-start").value = start;
      element("cut-end").value = end;
      element("add-cut").dispatch("click");
      await settle();
    };
    const restoreCut = async (index) => {
      const button = new Element();
      button.dataset.removeCut = String(index);
      button.closest = () => button;
      element("cuts").dispatch("click", { target: button });
      await settle();
    };

    openSongEditor(track.id);
    await settle();
    element("cut-audio-lyrics").dispatch("click");
    await addCut("00:02.000", "00:04.000");
    element("cut-audio-only").dispatch("click");
    await addCut("00:09.000", "00:10.000");
    const input = new HTMLInputElement();
    input.dataset.lyricText = "1";
    input.value = "Edited after";
    element("lines").dispatch("input", { target: input });
    const cutLyrics = [["00:01.000", "Before"], ["00:06.000", "Edited after"], ["", "Untimed"]];
    element("save").dispatch("click");
    await settle();
    assert.equal(modal.hidden, true);
    assert.equal(state.savedCuts.cuts.length, 2);
    assert.deepEqual(state.savedCuts.cuts.map(({ ranges }) => ranges), [
      [{ startMs: 2000, endMs: 4000 }], [{ startMs: 11000, endMs: 12000 }],
    ]);
    assert.equal(state.savedCuts.cuts[0].removedLyrics[0].line.text, "Removed");
    assert.equal(state.savedCuts.lyricsSnapshot, state.lyrics);
    const persisted = structuredClone(state.savedCuts);

    openSongEditor(track.id);
    await settle();
    assert.deepEqual(entries(), cutLyrics);
    assert.equal(element("duration").textContent, "01:57.000");
    assert.equal((element("cuts").innerHTML.match(/data-remove-cut=/g) ?? []).length, 2);
    assert.deepEqual(state.previewLoads.at(-1), ["audio", [
      { startMs: 2000, endMs: 4000 }, { startMs: 11000, endMs: 12000 },
    ]]);
    await restoreCut(0);
    assert.deepEqual(entries(), [
      ["00:01.000", "Before"], ["00:03.000", "Removed"], ["00:08.000", "Edited after"], ["", "Untimed"],
    ]);
    assert.equal(element("duration").textContent, "01:59.000");
    await restoreCut(0);
    assert.equal(element("duration").textContent, "02:00.000");
    element("save").dispatch("click");
    await settle();
    assert.equal(state.savedCuts.cuts.length, 0);

    state.savedCuts = persisted;
    state.lyrics = persisted.lyricsSnapshot;
    openSongEditor(track.id);
    await settle();
    state.lyrics = "[00:01.000]External before\n[00:06.000]External after\n";
    await restoreCut(0);
    element("save").dispatch("click");
    await settle();
    assert.match(element("error").textContent, /lyrics changed while the editor was open/);
    assert.deepEqual(state.savedCuts, persisted);
    assert.equal(state.lyrics, "[00:01.000]External before\n[00:06.000]External after\n");
    element("close").dispatch("click");
    confirmElements["confirm-accept"].dispatch("click");
    flushTimers(220);
    await settle();
    assert.equal(modal.hidden, true);

    state.lyrics = "[00:01.000]External before\n[00:06.000]External after\n";
    openSongEditor(track.id);
    await settle();
    assert.match(element("error").textContent, /lyrics have changed/);
    assert.deepEqual(entries(), [["00:01.000", "External before"], ["00:06.000", "External after"]]);
    await restoreCut(0);
    assert.deepEqual(entries(), [["00:01.000", "External before"], ["00:06.000", "External after"]]);
    assert.equal(element("duration").textContent, "01:59.000");
    await restoreCut(0);
    assert.deepEqual(entries(), [["00:01.000", "External before"], ["00:06.000", "External after"]]);
    element("save").dispatch("click");
    await settle();
    assert.equal(state.lyrics, "[00:01.000]External before\n[00:06.000]External after\n");
    assert.equal(state.savedCuts.cuts.length, 0);
  });

  await t.test("lyric cuts restore independently across mixed modes and imports", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    const setRange = (start, end) => {
      element("cut-start").value = start;
      element("cut-end").value = end;
      element("cut-start").dispatch("input");
      element("cut-end").dispatch("input");
    };
    const addCut = async (start, end) => {
      setRange(start, end);
      element("add-cut").dispatch("click");
      await settle();
    };
    const restoreCut = async (index) => {
      const button = new Element();
      button.dataset.removeCut = String(index);
      button.closest = () => button;
      element("cuts").dispatch("click", { target: button });
      await settle();
    };

    state.lyrics = "[00:00.500]Before\n[00:01.500]B1\n[00:02.500]A1\n[00:03.500]A2\n"
      + "[00:04.500]B2\n[00:05.500]After\n[00:08.000]Later\nUntimed";
    openSongEditor(track.id);
    await settle();
    const original = entries();
    element("cut-audio-lyrics").dispatch("click");
    await addCut("00:02.000", "00:04.000");
    await addCut("00:01.000", "00:03.000");
    assert.deepEqual(entries(), [
      ["00:00.500", "Before"], ["00:01.500", "After"], ["00:04.000", "Later"], ["", "Untimed"],
    ]);
    state.cutFailure = "Restoration failed";
    await restoreCut(0);
    assert.equal(element("error").textContent, "Restoration failed");
    assert.deepEqual(entries(), [
      ["00:00.500", "Before"], ["00:01.500", "After"], ["00:04.000", "Later"], ["", "Untimed"],
    ]);
    state.cutFailure = null;
    await restoreCut(0);
    const firstRestored = [
      ["00:00.500", "Before"], ["00:01.500", "A1"], ["00:02.500", "A2"],
      ["00:03.500", "After"], ["00:06.000", "Later"], ["", "Untimed"],
    ];
    assert.deepEqual(entries(), firstRestored);
    element("undo").dispatch("click");
    assert.deepEqual(entries(), [
      ["00:00.500", "Before"], ["00:01.500", "After"], ["00:04.000", "Later"], ["", "Untimed"],
    ]);
    element("redo").dispatch("click");
    assert.deepEqual(entries(), firstRestored);
    await restoreCut(0);
    assert.deepEqual(entries(), original);
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");
    assert.equal(modal.hidden, true);

    state.lyrics = "[00:01.000]Before\n[00:06.000]Hidden\n[00:08.000]After";
    openSongEditor(track.id);
    await settle();
    const mixedOriginal = entries();
    assert.equal(element("cut-audio-only").classList.contains("is-on"), true);
    await addCut("00:02.000", "00:04.000");
    assert.deepEqual(entries(), mixedOriginal);
    element("cut-audio-lyrics").dispatch("click");
    setRange("00:05.000", "00:07.000");
    modal.dispatch("contextmenu", { target: viewport, clientX: 50, clientY: 70 });
    assert.match(state.menu.innerHTML, /Cut selected audio and lyrics/);
    document.dispatch("keydown", { key: "Escape" });
    windowEvents.dispatch("keydown", { target: viewport, key: "j" });
    windowEvents.dispatch("keydown", { target: viewport, key: "w" });
    windowEvents.dispatch("keydown", {
      target: viewport, key: "x", shiftKey: true, stopImmediatePropagation() {},
    });
    await settle();
    assert.deepEqual(entries(), [["00:01.000", "Before"], ["00:06.000", "After"]]);
    await restoreCut(0);
    assert.deepEqual(entries(), [["00:01.000", "Before"], ["00:06.000", "After"]]);
    await restoreCut(0);
    assert.deepEqual(entries(), mixedOriginal);
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");

    state.lyrics = "[00:01.000]Before\n[00:03.000]Hidden\n[00:08.000]After";
    openSongEditor(track.id);
    await settle();
    const otherOrderOriginal = entries();
    element("cut-audio-lyrics").dispatch("click");
    setRange("00:02.000", "00:04.000");
    modal.dispatch("contextmenu", { target: viewport, clientX: 50, clientY: 70 });
    const menuButton = new Element();
    menuButton.dataset.index = "0";
    menuButton.closest = () => menuButton;
    state.menu.dispatch("click", { target: menuButton });
    await settle();
    element("cut-audio-only").dispatch("click");
    await addCut("00:00.000", "00:01.000");
    assert.deepEqual(entries(), [["00:01.000", "Before"], ["00:06.000", "After"]]);
    await restoreCut(0);
    assert.deepEqual(entries(), otherOrderOriginal);
    await restoreCut(0);
    assert.deepEqual(entries(), otherOrderOriginal);
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");

    state.lyrics = "[00:01.000]Old before\n[00:03.000]Old removed\n[00:08.000]Old after";
    openSongEditor(track.id);
    await settle();
    const oldLyrics = entries();
    element("cut-audio-lyrics").dispatch("click");
    await addCut("00:02.000", "00:04.000");
    const oldCutLyrics = entries();
    const file = element("lyrics-file");
    let finishImport;
    file.files = [{ text: () => new Promise((resolve) => { finishImport = resolve; }) }];
    windowEvents.dispatch("keydown", { target: viewport, key: "j" });
    windowEvents.dispatch("keydown", { target: viewport, key: "w" });
    assert.equal(element("select-mode").classList.contains("is-on"), true);
    file.dispatch("change");
    assert.equal(element("select-mode").classList.contains("is-on"), false);
    const cutsBeforeImport = state.cutUpdates.length;
    element("add-cut").dispatch("click");
    assert.equal(state.cutUpdates.length, cutsBeforeImport);
    assert.deepEqual(entries(), oldCutLyrics);
    finishImport("[00:01.000]New before\n[00:06.000]New after\nUntimed");
    await settle();
    assert.deepEqual(entries(), [["00:01.000", "New before"], ["00:06.000", "New after"], ["", "Untimed"]]);
    await restoreCut(0);
    assert.deepEqual(entries(), [["00:01.000", "New before"], ["00:08.000", "New after"], ["", "Untimed"]]);
    element("undo").dispatch("click");
    element("undo").dispatch("click");
    assert.deepEqual(entries(), oldCutLyrics);
    await restoreCut(0);
    assert.deepEqual(entries(), oldLyrics);
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");
  });

  await t.test("cuts change playback and waveform immediately and can be restored independently", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.discarded = [];
    state.cutUpdates = [];
    state.previewLoads = [];
    state.waveforms = [];
    state.wavePeaks = [0.5, 0.8];
    state.lyrics = "[00:03.000]Early\n[01:59.000]Late";
    openSongEditor(track.id);
    await settle();

    const addCut = async (start, end) => {
      element("cut-start").value = start;
      element("cut-end").value = end;
      element("add-cut").dispatch("click");
      await settle();
    };
    const restoreCut = async (index) => {
      const button = new Element();
      button.dataset.removeCut = String(index);
      button.closest = () => button;
      element("cuts").dispatch("click", { target: button });
      await settle();
    };
    const before = element("lines-content").innerHTML;
    const originalAudio = state.audio;
    originalAudio.currentTime = 10;
    element("play").dispatch("click");
    await addCut("00:02.000", "00:04.000");
    assert.deepEqual(state.previewLoads.at(-1), ["audio", [{ startMs: 2000, endMs: 4000 }]]);
    assert.equal(state.audio.path, "");
    const cutAudio = state.audio;
    state.bypass(true);
    await settle();
    assert.equal(state.audio, cutAudio);
    assert.deepEqual(state.preview.cuts, [{ startMs: 2000, endMs: 4000 }]);
    assert.equal(element("duration").textContent, "01:58.000");
    assert.equal(element("position").textContent, "00:08.000");
    viewport.scrollLeft = 0;
    element("ruler").dispatch("pointerdown", { clientX: 70 });
    assert.equal(element("position").textContent, "00:07.000");
    assert.equal(state.audio.currentTime, 7);
    assert.equal(state.audio.paused, false);
    assert.equal(element("duration").textContent, "01:58.000");
    assert.deepEqual(state.waveforms.at(-1), [track.id, null]);
    assert.equal(element("lines-content").innerHTML, before);
    assert.match(element("lyric-track").innerHTML, /data-chip="1" style="left:1190px/);
    const bars = [];
    element("wave").getContext = () => ({
      setTransform() {}, clearRect() { bars.length = 0; },
      fillRect(x, y, width) { bars.push({ x, width }); },
    });
    viewport.scrollLeft = 1160;
    viewport.dispatch("scroll");
    assert.ok(bars.length > 0);
    assert.ok(bars.every(({ width }) => width === 2));
    assert.equal(bars[1].x - bars[0].x, 3);
    const waveStart = parseFloat(element("wave").style.left);
    assert.ok(bars.some(({ x }) => x + waveStart >= 1160));
    assert.ok(bars.every(({ x }) => x + waveStart < 1180));
    viewport.scrollLeft = 0;
    state.audio.currentTime = 2.5;
    advance();
    assert.equal(state.audio.currentTime, 2.5);

    state.cutFailure = "Cut preview failed";
    await addCut("00:10.000", "00:11.000");
    assert.equal(element("error").textContent, "Cut preview failed");
    assert.deepEqual(state.preview.cuts, [{ startMs: 2000, endMs: 4000 }]);
    assert.equal(state.audio.paused, false);
    assert.equal(element("duration").textContent, "01:58.000");
    state.cutFailure = null;

    await addCut("00:01.000", "00:03.000");
    assert.equal(element("duration").textContent, "01:56.000");
    assert.deepEqual(state.preview.cuts, [
      { startMs: 1000, endMs: 2000 },
      { startMs: 2000, endMs: 4000 },
      { startMs: 4000, endMs: 5000 },
    ]);
    assert.equal(element("lines-content").innerHTML, before);

    await restoreCut(0);
    assert.equal(element("duration").textContent, "01:58.000");
    assert.deepEqual(state.preview.cuts, [
      { startMs: 1000, endMs: 2000 }, { startMs: 4000, endMs: 5000 },
    ]);
    element("undo").dispatch("click");
    await settle();
    assert.equal(element("duration").textContent, "01:56.000");
    element("redo").dispatch("click");
    await settle();
    await restoreCut(0);
    assert.equal(element("duration").textContent, "02:00.000");
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");
    await settle();
    assert.equal(modal.hidden, true);
    assert.deepEqual(state.discarded, []);
    element("wave").getContext = () => null;
    state.wavePeaks = null;
  });

  await t.test("context menu cuts remain pointer-accessible without legacy key actions", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:05.000]Words";
    state.cutUpdates = [];
    state.previewLoads = [];
    viewport.contains = (target) => target === element("wave-track") || target === viewport;
    const openContext = (x = 50, target = element("wave-track")) => {
      let prevented = false;
      modal.dispatch("contextmenu", {
        target, clientX: x, clientY: 70, preventDefault() { prevented = true; },
      });
      assert.equal(prevented, true);
      return state.menu;
    };
    const choose = (index) => {
      const button = new Element();
      button.dataset.index = String(index);
      button.closest = (selector) => selector === ".menu-item" ? button : null;
      state.menu.dispatch("click", { target: button });
    };
    const key = (name, options = {}) => {
      let prevented = false;
      windowEvents.dispatch("keydown", {
        target: viewport, key: name, code: name, preventDefault() { prevented = true; },
        stopImmediatePropagation() {}, ...options,
      });
      return prevented;
    };
    const clientXForTime = (seconds) =>
      seconds * 1000 / state.preview.durationMs * parseFloat(inner.style.width) - visualScroll();

    openSongEditor(track.id);
    await settle();
    let menu = openContext();
    assert.match(menu.innerHTML, /data-index="0" disabled>Cut selected audio/);
    assert.match(menu.innerHTML, /data-index="1" disabled>Undo/);
    document.dispatch("keydown", { key: "Escape" });
    assert.equal(menu.removed, true);
    assert.equal(modal.hidden, false);

    const lyricsBefore = element("lines-content").innerHTML;
    element("cut-start").value = "00:02.000";
    element("cut-start").dispatch("input");
    element("cut-end").value = "00:05.000";
    element("cut-end").dispatch("input");
    assert.equal(element("selection").hidden, false);
    const beforeKeys = state.previewLoads.length + state.cutUpdates.length;
    const positionBeforeKeys = state.audio.currentTime;
    for (const oldKey of ["Delete", "Backspace", "Home", "End", "ArrowLeft", "ArrowRight"]) key(oldKey);
    key("z", { ctrlKey: true });
    assert.equal(state.previewLoads.length + state.cutUpdates.length, beforeKeys);
    assert.equal(state.audio.currentTime, positionBeforeKeys);
    assert.equal(element("selection").hidden, false);

    const input = new HTMLInputElement();
    key("x", { target: input });
    assert.equal(state.previewLoads.length + state.cutUpdates.length, beforeKeys);
    menu = openContext();
    assert.match(menu.innerHTML, /data-index="0">Cut selected audio/);
    choose(0);
    await settle();
    assert.deepEqual(state.preview.cuts, [{ startMs: 2000, endMs: 5000 }]);
    assert.equal(element("duration").textContent, "01:57.000");
    assert.equal(element("lines-content").innerHTML, lyricsBefore);

    menu = openContext();
    choose(1);
    await settle();
    assert.equal(element("duration").textContent, "02:00.000");
    menu = openContext();
    choose(2);
    await settle();
    assert.equal(element("duration").textContent, "01:57.000");
    openContext(clientXForTime(5));
    choose(4);
    assert.equal(state.audio.currentTime, 5);
    openContext(clientXForTime(7));
    choose(5);
    openContext(clientXForTime(10));
    choose(6);
    assert.equal(element("cut-start").value, "00:07.000");
    assert.equal(element("cut-end").value, "00:10.000");

    element("undo").dispatch("click");
    await settle();
    assert.equal(element("duration").textContent, "02:00.000");
    assert.equal(element("save").disabled, true);
    element("close").dispatch("click");
    assert.equal(modal.hidden, true);
  });

  await t.test("removing lyrics clears cut-hidden lines and can be undone", async () => {
    const state = globalThis.__songEditorTest;
    state.savedCuts = null;
    state.lyrics = "[00:01.000]Before\n[00:03.000]Hidden\n[00:08.000]After\n";
    openSongEditor(track.id);
    await settle();
    element("cut-audio-lyrics").dispatch("click");
    element("cut-start").value = "00:02.000";
    element("cut-end").value = "00:04.000";
    element("add-cut").dispatch("click");
    await settle();

    const entries = () => {
      const html = element("lines-content").innerHTML;
      const times = [...html.matchAll(/data-lyric-time="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      const texts = [...html.matchAll(/data-lyric-text="\d+"[^>]*value="([^"]*)"/g)].map((match) => match[1]);
      return times.map((time, index) => [time, texts[index]]);
    };
    assert.deepEqual(entries(), [["00:01.000", "Before"], ["00:06.000", "After"]]);
    assert.equal(element("remove-lyrics").disabled, false);
    element("remove-lyrics").dispatch("click");
    assert.deepEqual(entries(), []);
    assert.equal(element("save").disabled, false);

    element("undo").dispatch("click");
    assert.deepEqual(entries(), [["00:01.000", "Before"], ["00:06.000", "After"]]);
    element("redo").dispatch("click");
    assert.deepEqual(entries(), []);
    element("save").dispatch("click");
    await settle();

    const saved = state.saves.pop();
    assert.equal(saved[3], "");
    assert.deepEqual(saved[6].savedLyricIds, []);
    assert.deepEqual(saved[6].cuts[0].removedLyrics, []);
    assert.equal(state.savedCuts.lyricsSnapshot, null);
    assert.equal(modal.hidden, true);
  });
});
