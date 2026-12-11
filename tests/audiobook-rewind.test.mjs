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
const { audiobookExtensions, mediaTypeOf } = await vite.ssrLoadModule("/src/lib/audiobook-identification.ts");
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");

const settings = {
  audiobookMatchMode: "any",
  audiobookIdentifyByGenre: true,
  audiobookIdentifyByLength: false,
  audiobookExtensions: ["m4b"],
  audiobookMinMinutes: 120,
  audiobookRewindEnabled: true,
  audiobookRewindSeconds: 30,
};
const book = { id: "book", relativePath: "story.M4B", path: "/story.M4B", genre: null, durationMs: 1000 };

test("rewind follows the configured audiobook classification", () => {
  assert.equal(audiobookRewindMs(book, { ...settings, audiobookRewindEnabled: false }), 0);
  assert.equal(audiobookRewindMs(book, settings), 30000);
  assert.equal(audiobookRewindMs({ ...book, relativePath: "story.mp3", genre: "Audiobook" }, settings), 30000);
  assert.equal(audiobookRewindMs({ ...book, relativePath: "song.mp3", genre: "Music" }, settings), 0);
  assert.equal(audiobookRewindMs(book, { ...settings, audiobookRewindSeconds: 500 }), 300000);
  assert.equal(audiobookRewindMs(book, { ...settings, audiobookExtensions: [] }), 0);
});

test("identification combines extension, genre and optional minimum length rules", () => {
  assert.deepEqual(audiobookExtensions(" .M4B, mp3; MP3 m4a, custom~audio, bad/path"), ["m4b", "mp3", "m4a", "custom~audio"]);
  const configured = { ...settings, audiobookExtensions: ["m4b", "mp3"], audiobookIdentifyByGenre: false };
  assert.equal(mediaTypeOf({ ...book, relativePath: "chapter.MP3" }, configured), "audiobook");
  assert.equal(mediaTypeOf({ ...book, relativePath: "chapter.flac", genre: "Audiobook" }, configured), "music");
  const length = { ...configured, audiobookExtensions: [], audiobookIdentifyByLength: true };
  assert.equal(mediaTypeOf({ ...book, durationMs: 7199999 }, length), "music");
  assert.equal(mediaTypeOf({ ...book, durationMs: 7200000 }, length), "audiobook");
  assert.equal(mediaTypeOf({ ...book, relativePath: "episode.mp3", genre: "Podcast" }, length), "podcast");
});

test("identification matches all, any or exactly one enabled rule", () => {
  const rules = {
    ...settings,
    audiobookMatchMode: "all",
    audiobookIdentifyByLength: true,
  };
  const both = { ...book, genre: "Audiobook", durationMs: 7200000 };
  const one = { ...both, relativePath: "story.mp3", genre: "Music" };
  const none = { ...one, durationMs: 1000 };
  assert.equal(mediaTypeOf(both, rules), "audiobook");
  assert.equal(mediaTypeOf(one, rules), "music");
  assert.equal(mediaTypeOf(one, { ...rules, audiobookMatchMode: "any" }), "audiobook");
  assert.equal(mediaTypeOf(both, { ...rules, audiobookMatchMode: "any" }), "audiobook");
  assert.equal(mediaTypeOf(one, { ...rules, audiobookMatchMode: "one" }), "audiobook");
  assert.equal(mediaTypeOf(both, { ...rules, audiobookMatchMode: "one" }), "music");
  assert.equal(mediaTypeOf(none, { ...rules, audiobookMatchMode: "one" }), "music");
  assert.equal(mediaTypeOf(both, { ...rules, audiobookMatchMode: "off" }), "music");
  assert.equal(mediaTypeOf({ ...both, genre: "Audiobook, Podcast" }, { ...rules, audiobookMatchMode: "off" }), "podcast");
  assert.equal(mediaTypeOf(book), "audiobook");
  assert.equal(mediaTypeOf({ ...book, genre: "Audiobook" }), "audiobook");
  assert.equal(mediaTypeOf({ ...book, relativePath: "story.mp3", genre: "Audiobook" }), "music");
  const disabled = { ...rules, audiobookExtensions: [], audiobookIdentifyByGenre: false, audiobookIdentifyByLength: false };
  for (const audiobookMatchMode of ["all", "any", "one", "off"]) {
    assert.equal(mediaTypeOf(both, { ...disabled, audiobookMatchMode }), "music");
  }
  assert.equal(mediaTypeOf(one, { ...disabled, audiobookIdentifyByLength: true }), "audiobook");
});

test("linked audio uses its actual extension rather than the library link or Android URI", () => {
  const configured = { ...settings, audiobookExtensions: ["m4b", "m4a", "mp3"], audiobookIdentifyByGenre: false };
  const linked = { ...book, relativePath: "songs/book/audio.wave-link", genre: null };
  for (const [path, audioExtension] of [
    ["C:\\Books\\chapter.M4B", "m4b"],
    ["/books/chapter.m4a", "m4a"],
    ["content://media/external/audio/media/123", "mp3"],
  ]) {
    const track = { ...linked, path, audioExtension };
    assert.equal(mediaTypeOf(track, configured), "audiobook");
    assert.equal(audiobookRewindMs(track, configured), 30000);
  }
  assert.equal(mediaTypeOf({ ...linked, path: "content://media/123", audioExtension: "flac" }, configured), "music");
  assert.equal(mediaTypeOf({ ...linked, path: "content://media/123", audioExtension: "flac", genre: "Audiobook" },
    { ...configured, audiobookIdentifyByGenre: true }), "audiobook");
  assert.equal(mediaTypeOf({ ...linked, audioExtension: null },
    { ...configured, audiobookExtensions: ["wave-link"] }), "music");
  assert.equal(mediaTypeOf({ ...book, relativePath: "audio.wav", audioExtension: "wav" },
    { ...configured, audiobookExtensions: ["m4b"] }), "music");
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
