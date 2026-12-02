import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Desktop" } });
globalThis.document = { hidden: false, addEventListener() {} };
let now = 0;
let frameId = 0;
const frames = new Map();
globalThis.performance = { now: () => now };
globalThis.requestAnimationFrame = (callback) => { frames.set(++frameId, callback); return frameId; };
globalThis.window = {
  cancelAnimationFrame: (id) => frames.delete(id),
  addEventListener() {},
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
const { audiobookRewindMs } = await vite.ssrLoadModule("/src/lib/audiobook.ts");
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");

const settings = {
  audiobookRewindEnabled: true,
  audiobookRewindSeconds: 30,
  audiobookRewindLongOnly: false,
  audiobookRewindMinMinutes: 120,
};
const book = { id: "book", relativePath: "story.M4B", path: "/story.M4B", genre: null };

test("rewind uses audiobook classification and the optional strict duration threshold", () => {
  assert.equal(audiobookRewindMs(book, 1000, { ...settings, audiobookRewindEnabled: false }), 0);
  assert.equal(audiobookRewindMs(book, 1000, settings), 30000);
  assert.equal(audiobookRewindMs({ ...book, relativePath: "story.mp3", genre: "Audiobook" }, 1000, settings), 30000);
  assert.equal(audiobookRewindMs({ ...book, relativePath: "song.mp3", genre: "Music" }, 1000, settings), 0);
  const filtered = { ...settings, audiobookRewindLongOnly: true };
  assert.equal(audiobookRewindMs(book, 7200000, filtered), 0);
  assert.equal(audiobookRewindMs(book, 7200001, filtered), 30000);
  assert.equal(audiobookRewindMs(book, 7200001, { ...filtered, audiobookRewindSeconds: 500 }), 300000);
});

function stepFrame(time) {
  now = time;
  const queued = [...frames.values()];
  frames.clear();
  for (const callback of queued) callback(time);
}

function setup(nativeRewind = false) {
  now = 0;
  frames.clear();
  const engine = {
    element: { seeking: false, ended: false },
    positionMs: 0,
    durationMs: 180000,
    isPlaying: false,
    onTimeUpdate() {},
    setVolume() {},
    load(_path, options) { this.positionMs = options.positionMs; this.isPlaying = options.autoplay; },
    unload() { this.isPlaying = false; },
    play() { this.isPlaying = true; return Promise.resolve(); },
    pause() {
      if (nativeRewind && this.isPlaying) this.positionMs = Math.max(0, this.positionMs - 30000);
      this.isPlaying = false;
    },
    seek(position) { this.positionMs = position; },
    finishTransitions() {},
  };
  const player = new Player(engine, () => ({ path: "/story.m4b", durationMs: 180000, gain: 1 }),
    undefined, () => nativeRewind ? 0 : 30000);
  player.setQueue(null, "", ["book", "next"]);
  player.play();
  stepFrame(300);
  return { engine, player };
}

test("pause rewinds once after the fade, and an immediate resume or manual seek wins", () => {
  const { engine, player } = setup();
  engine.positionMs = 90000;
  player.pause();
  assert.equal(player.positionMs, 90000);
  stepFrame(600);
  assert.equal(player.positionMs, 60000);
  assert.equal(engine.isPlaying, false);
  player.pause();
  assert.equal(player.positionMs, 60000);

  player.play();
  stepFrame(900);
  engine.positionMs = 95000;
  player.pause();
  player.play();
  assert.equal(player.positionMs, 65000);
  assert.equal(engine.isPlaying, true);

  stepFrame(1200);
  engine.positionMs = 50000;
  player.pause();
  player.seek(10000);
  stepFrame(1500);
  assert.equal(player.positionMs, 10000);
  player.play();
  stepFrame(1800);
  engine.positionMs = 10000;
  player.pause();
  stepFrame(2100);
  assert.equal(player.positionMs, 0);
});

test("a manual seek during a native pause fade overrides the rewind", () => {
  const { engine, player } = setup(true);
  engine.positionMs = 90000;
  player.pause();
  player.seek(10000);
  stepFrame(600);
  assert.equal(player.positionMs, 10000);
  assert.equal(engine.isPlaying, false);
});
