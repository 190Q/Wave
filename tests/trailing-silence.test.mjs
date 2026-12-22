import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

globalThis.navigator ??= { userAgent: "" };
globalThis.document = { hidden: false, addEventListener() {} };
globalThis.window = {
  setTimeout,
  clearTimeout,
  cancelAnimationFrame() {},
};
globalThis.requestAnimationFrame = () => 1;

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
});
after(() => vite.close());
const { Player } = await vite.ssrLoadModule("/src/lib/player.ts");

test("the player advances when playback reaches a detected quiet-tail endpoint", () => {
  class FakeEngine {
    durationMs = 2_000;
    positionMs = 0;
    isPlaying = false;
    volume = 0;
    element = { ended: false, seeking: false };
    update = () => {};
    loads = [];

    onTimeUpdate(callback) { this.update = callback; }
    load(path, options) {
      this.loads.push(path);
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
    finishTransitions() {}
  }

  const engine = new FakeEngine();
  let trimmedEnds = 0;
  const player = new Player(
    engine,
    (id) => ({ path: id, durationMs: 2_000, gain: 1 }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => { trimmedEnds += 1; },
  );
  player.setQueue("queue", "Queue", ["one", "two"], "one", true);
  player.setTrimmedEndMs("one", 1_000);

  assert.equal(player.currentDurationMs, 1_000);
  engine.positionMs = 999;
  engine.update();
  assert.equal(player.currentId, "one");

  engine.positionMs = 1_000;
  engine.update();
  assert.equal(player.currentId, "two");
  assert.deepEqual(engine.loads, ["one", "two"]);
  assert.equal(trimmedEnds, 1);
});
