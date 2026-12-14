import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent: "test" } });
globalThis.document = { hidden: true, addEventListener() {} };
globalThis.window = { cancelAnimationFrame() {} };

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());

const { shuffledOrder } = await vite.ssrLoadModule("/src/lib/shuffle.ts");
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");

const tracks = new Map(Object.entries({
  a1: { title: "First", artist: "A", album: "Alpha", genre: "Rock", discNo: 1, trackNo: 1 },
  a2: { title: "Second", artist: "A", album: "Alpha", genre: "Rock", discNo: 1, trackNo: 2 },
  a3: { title: "Third", artist: "A", album: "Beta", genre: "Pop", discNo: 1, trackNo: 1 },
  b1: { title: "Fifth", artist: "B", album: "Shared", genre: "Rock", discNo: 2, trackNo: 1 },
  b2: { title: "Fourth", artist: "B", album: "Shared", genre: "Rock", discNo: 1, trackNo: 3 },
  c1: { title: "Sixth", artist: "C", album: "Shared", genre: "Pop", discNo: 1, trackNo: 2 },
}));
const source = ["a2", "b1", "a3", "b2", "c1", "a1"];
const trackOf = (id) => tracks.get(id);

test("random sampling may repeat songs while no-repeats keeps each song once", () => {
  const original = Math.random;
  Math.random = () => 0;
  try {
    assert.deepEqual(shuffledOrder(source, "b1", "true-random", trackOf),
      ["b1", "a2", "a2", "a2", "a2", "a2"]);
    const distinct = shuffledOrder(source, "b1", "no-repeats", trackOf);
    assert.equal(distinct[0], "b1");
    assert.deepEqual([...distinct].sort(), [...source].sort());
  } finally {
    Math.random = original;
  }
});

test("all-songs random keeps drawing with replacement until every distinct song appears", () => {
  const original = Math.random;
  let draws = [0, 0.26, 0.51, 0.76];
  Math.random = () => {
    assert.ok(draws.length, "unexpected random draw");
    return draws.shift();
  };
  try {
    assert.deepEqual(shuffledOrder(["a1", "b1", "a1", "c1"], "a1", "true-random-all", trackOf),
      ["a1", "a1", "b1", "a1", "c1"]);
    assert.deepEqual(shuffledOrder([], null, "true-random-all", trackOf), []);
    assert.deepEqual(shuffledOrder(["a1", "a1"], "a1", "true-random-all", trackOf), ["a1"]);
    draws = [0.6, 0.6, 0];
    assert.deepEqual(shuffledOrder(["a1", "b1"], null, "true-random-all", trackOf), ["b1", "b1", "a1"]);
  } finally {
    Math.random = original;
  }
});

test("artist mix spreads artists and grouped modes keep their internal order", () => {
  const mix = shuffledOrder(source, "a2", "artist-mix", trackOf);
  assert.equal(mix[0], "a2");
  assert.deepEqual([...mix].sort(), [...source].sort());
  assert.ok(mix.every((id, index) => index === 0 || trackOf(id).artist !== trackOf(mix[index - 1]).artist));

  const albums = shuffledOrder(source, "a2", "album-order", trackOf);
  assert.deepEqual(albums.slice(0, 2), ["a1", "a2"]);
  assert.equal(albums.indexOf("b1") - albums.indexOf("b2"), 1);

  for (const [mode, field] of [["genre-order", "genre"], ["artist-order", "artist"]]) {
    const order = shuffledOrder(source, "a2", mode, trackOf);
    for (const value of new Set(source.map((id) => trackOf(id)[field]))) {
      const expected = source.filter((id) => trackOf(id)[field] === value);
      const start = order.indexOf(expected[0]);
      assert.deepEqual(order.slice(start, start + expected.length), expected);
    }
  }
});

function playerForTest() {
  const engine = {
    element: { seeking: false, ended: false },
    positionMs: 0,
    durationMs: 10000,
    isPlaying: false,
    loads: [],
    setVolume() {},
    onTimeUpdate() {},
    load(path, options) {
      this.loads.push({ path, ...options });
      this.positionMs = options.positionMs;
      this.isPlaying = options.autoplay;
    },
    unload() { this.isPlaying = false; },
    play() { this.isPlaying = true; return Promise.resolve(); },
    pause() { this.isPlaying = false; },
    seek(position) { this.positionMs = position; },
  };
  let mode = "true-random";
  const player = new Player(engine, (id) => ({ path: id, durationMs: 10000, gain: 1 }),
    undefined, undefined, undefined, undefined, () => mode, trackOf);
  return { player, engine, setMode: (value) => { mode = value; } };
}

test("duplicate queue slots remain selectable, restorable and removable", () => {
  const { player, engine } = playerForTest();
  player.restore({
    sourceId: "test", sourceName: "Test", sourceOrder: ["a1", "b1", "c1"],
    order: ["a1", "b1", "a1", "c1", "a1"], cursor: 2, positionMs: 4000,
    shuffle: true, repeat: "off", muted: false,
  });
  assert.equal(player.snapshot().cursor, 2);
  assert.equal(engine.positionMs, 4000);

  player.playAt(4);
  assert.equal(player.snapshot().cursor, 4);
  assert.equal(engine.loads.at(-1).positionMs, 0);
  player.followNative("a1", true, 4);
  player.followNative("a1", true, 2);
  assert.equal(player.snapshot().cursor, 2);
  player.removeFromQueue("a1");
  assert.deepEqual(player.snapshot().order, ["b1", "c1"]);
  assert.deepEqual(player.snapshot().sourceOrder, ["b1", "c1"]);
  assert.equal(player.currentId, "c1");
  assert.equal(player.snapshot().cursor, 1);
});

test("all-songs random preserves playback and supports longer queues with duplicate slots", () => {
  const { player, engine, setMode } = playerForTest();
  player.setQueue("test", "Test", ["a1", "b1", "c1"], "a1", false);
  setMode("true-random-all");
  const original = Math.random;
  const draws = [0, 0.4, 0, 0.8];
  Math.random = () => {
    assert.ok(draws.length, "unexpected random draw");
    return draws.shift();
  };
  try {
    const loads = engine.loads.length;
    player.setShuffle(true);
    const snapshot = player.snapshot();
    assert.deepEqual(snapshot.order, ["a1", "a1", "b1", "a1", "c1"]);
    assert.deepEqual(snapshot.sourceOrder, ["a1", "b1", "c1"]);
    assert.equal(engine.loads.length, loads);
    player.playAt(3);
    assert.equal(player.snapshot().cursor, 3);
    assert.equal(engine.loads.at(-1).queueCursor, 3);
    player.restore({ ...snapshot, cursor: 3, positionMs: 4000 });
    assert.equal(player.snapshot().cursor, 3);
    assert.equal(engine.positionMs, 4000);
    player.removeFromQueue("a1");
    assert.deepEqual(player.snapshot().order, ["b1", "c1"]);
    assert.equal(player.currentId, "c1");
  } finally {
    Math.random = original;
  }
});

test("changing shuffle preserves playback and manually added songs do not duplicate the source", () => {
  const { player, engine, setMode } = playerForTest();
  player.setQueue("test", "Test", ["a1", "b1", "c1"], "a1", false);
  const original = Math.random;
  Math.random = () => 0;
  try {
    player.setShuffle(true);
    const loads = engine.loads.length;
    player.insertAfterCurrent("b1");
    assert.deepEqual(player.snapshot().sourceOrder, ["a1", "b1", "c1"]);
    player.removeFromQueue("c1");
    assert.deepEqual(player.snapshot().sourceOrder, ["a1", "b1"]);
    setMode("artist-order");
    player.refreshShuffle();
    assert.equal(player.currentId, "a1");
    assert.equal(engine.loads.length, loads);
  } finally {
    Math.random = original;
  }
});
