import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "Desktop" } });
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.window = { cancelAnimationFrame() {}, addEventListener() {} };
globalThis.requestAnimationFrame = () => 1;
globalThis.performance = { now: () => 0 };

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());
const { playbackChapters, chapterIndex } = await vite.ssrLoadModule("/src/lib/audiobook.ts");
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");
const { buildCollections, visibleCollections } = await vite.ssrLoadModule("/src/lib/collections.ts");

test("identified audiobooks get separate collections only when enabled", () => {
  const settings = {
    audiobookChapters: true, audiobookMatchMode: "any", audiobookIdentifyByGenre: true,
    audiobookIdentifyByLength: false, audiobookExtensions: ["m4b"], audiobookMinMinutes: 120,
  };
  const tracks = [
    { id: "book-1", title: "The Book", path: "book.m4b", artist: null, album: null, genre: null },
    { id: "book-2", title: "The Book", path: "other.m4b", artist: null, album: null, genre: null },
    { id: "song", title: "Song", path: "song.mp3", artist: null, album: null, genre: null },
  ];
  const collections = buildCollections(tracks, [], new Set(), settings);
  const books = collections.filter((collection) => collection.kind === "audiobook");
  assert.deepEqual(books.map(({ id, name, trackIds }) => ({ id, name, trackIds })), [
    { id: "audiobook:book-1", name: "The Book", trackIds: ["book-1"] },
    { id: "audiobook:book-2", name: "The Book", trackIds: ["book-2"] },
  ]);
  assert.equal(visibleCollections(collections, false).filter(({ kind }) => kind === "audiobook").length, 2);
  assert.equal(buildCollections(tracks, [], new Set(), { ...settings, audiobookChapters: false })
    .some(({ kind }) => kind === "audiobook"), false);
  assert.equal(buildCollections(tracks, [], new Set(), { ...settings, audiobookMatchMode: "off" })
    .some(({ kind }) => kind === "audiobook"), false);
});

test("chapters account for cuts and unnamed or removed sections", () => {
  const chapters = playbackChapters({
    durationMs: 7000,
    audioCuts: [{ startMs: 2000, endMs: 5000 }],
  }, [
    { startMs: 0, title: " Opening " },
    { startMs: 2000, title: "Removed" },
    { startMs: 3000, title: null },
    { startMs: 5000, title: "After cut" },
    { startMs: 8000, title: null },
    { startMs: 10000, title: "Beyond end" },
  ]);
  assert.deepEqual(chapters, [
    { startMs: 0, endMs: 2000, title: "Opening" },
    { startMs: 2000, endMs: 5000, title: "After cut" },
    { startMs: 5000, endMs: 7000, title: "Chapter 5" },
  ]);
  assert.equal(chapterIndex(chapters, 4999), 1);
  assert.equal(chapterIndex(chapters, 5000), 2);
  assert.equal(chapterIndex([], 0), -1);
});

test("navigation and whole-file seeking preserve music shuffle and repeat", () => {
  const engine = {
    element: { seeking: false, ended: false },
    positionMs: 0,
    durationMs: 90000,
    isPlaying: false,
    onTimeUpdate() {},
    setVolume() {},
    load(_path, options) { this.positionMs = options.positionMs; this.isPlaying = options.autoplay; },
    unload() { this.isPlaying = false; },
    play() { this.isPlaying = true; return Promise.resolve(); },
    pause() { this.isPlaying = false; },
    seek(position) { this.positionMs = position; },
    finishTransitions() {},
  };
  const starts = [0, 30000, 60000];
  let player;
  player = new Player(engine, () => ({ path: "/audio", durationMs: 90000, gain: 1 }), undefined, undefined,
    (direction) => {
      if (player.currentId !== "book") return false;
      const index = starts.findLastIndex((start) => start <= player.positionMs);
      const target = starts[index + direction];
      if (target === undefined) return false;
      player.seek(target);
      return true;
    }, (id) => id !== "book");

  player.setQueue(null, "", ["music"]);
  player.setShuffle(true);
  player.setRepeat("all");
  player.setQueue(null, "", ["book", "music"], "book", true);
  assert.deepEqual(player.snapshot().order, ["book", "music"]);
  player.next();
  assert.equal(player.positionMs, 30000);
  player.previous();
  assert.equal(player.positionMs, 0);
  player.seekFraction(0.75);
  assert.equal(player.positionMs, 67500);
  player.setShuffle(false);
  player.setRepeat("off");
  assert.equal(player.snapshot().shuffle, true);
  assert.equal(player.snapshot().repeat, "all");
  player.handleEnded();
  assert.equal(player.currentId, "music");
  player.setRepeat("off");
  assert.equal(player.snapshot().repeat, "off");

  player.setRepeat("all");
  player.setQueue(null, "", ["book"], "book", true);
  player.handleEnded();
  assert.equal(player.currentId, "book");
  assert.equal(player.snapshot().playing, false);
  assert.equal(player.snapshot().repeat, "all");

  player.setQueue(null, "", ["music", "book", "next"], "book", true);
  player.removeFromQueue("book");
  assert.equal(player.currentId, "next");
  assert.deepEqual(player.snapshot().order, ["next", "music"]);

  player.setQueue(null, "", ["music", "next", "book"], "music", true);
  player.order = ["music", "book", "next"];
  player.cursor = 0;
  player.removeFromQueue("music");
  assert.equal(player.currentId, "book");
  assert.deepEqual(player.snapshot().order, ["next", "book"]);
});
