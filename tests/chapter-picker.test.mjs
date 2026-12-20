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
  plugins: [{
    name: "chapter-picker-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "../lib/state" && /[\\/]popup-chapter-picker\.ts$/.test(importer ?? "")) return "\0chapter-picker-state";
    },
    load(id) {
      if (id !== "\0chapter-picker-state") return;
      return `
        export const getState = () => globalThis.__chapterPicker.state;
        export const loadAudiobookChapters = (track) => track.chapters;
        export const player = globalThis.__chapterPicker.player;
        export const playFromCollection = (collection, id) => {
          player.currentId = id; globalThis.__chapterPicker.collection = collection;
        };
        export const playTrackInContext = (id) => { player.currentId = id; };
      `;
    },
  }],
});
after(() => vite.close());

class Element {
  handlers = new Map();
  classNames = new Set();
  classList = {
    add: (name) => this.classNames.add(name),
    remove: (name) => this.classNames.delete(name),
    contains: (name) => this.classNames.has(name),
  };
  addEventListener(type, handler) {
    const handlers = this.handlers.get(type) ?? [];
    handlers.push(handler);
    this.handlers.set(type, handlers);
  }
  dispatch(type) {
    for (const handler of this.handlers.get(type) ?? []) handler({ preventDefault() {}, target: this });
  }
  setAttribute() {}
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

test("chapter picker ignores stale reads and plays the chosen chapter of the selected book", async () => {
  const ids = ["chapter-dialog", "chapter-form", "chapter-slider", "chapter-name",
    "chapter-position", "chapter-cancel", "chapter-play"];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()]));
  globalThis.document = { getElementById: (id) => elements[id] };
  globalThis.window = { setTimeout: () => 1, clearTimeout() {} };
  let first, second, replacement;
  const firstTrack = { id: "first", chapters: new Promise((resolve) => { first = resolve; }) };
  const secondTrack = { id: "second", chapters: new Promise((resolve) => { second = resolve; }) };
  const updatedTrack = { id: "second", chapters: new Promise((resolve) => { replacement = resolve; }) };
  const context = globalThis.__chapterPicker = {
    state: { settings: { audiobookChaptersEnabled: true }, tracksById: new Map([
      ["first", firstTrack], ["second", secondTrack],
    ]) },
    player: {
      currentId: null, positionMs: 0,
      seek(value) { this.positionMs = value; },
      play() { this.playing = true; },
    },
  };
  const { mountChapterPicker, openChapterPicker } = await vite.ssrLoadModule("/src/ui/popup-chapter-picker.ts");
  mountChapterPicker();
  openChapterPicker("first", null);
  openChapterPicker("second", "books");
  second([{ startMs: 0, endMs: 5000, title: "Start" }, { startMs: 5000, endMs: 9000, title: "Second" }]);
  await Promise.resolve();
  first([{ startMs: 0, endMs: 9000, title: "Stale" }]);
  await Promise.resolve();
  assert.equal(elements["chapter-name"].textContent, "Start");
  elements["chapter-slider"].value = "1";
  elements["chapter-slider"].dispatch("input");
  assert.equal(elements["chapter-name"].textContent, "Second");

  context.state.tracksById.set("second", updatedTrack);
  elements["chapter-form"].dispatch("submit");
  assert.equal(elements["chapter-name"].textContent, "Reading chapters...");
  replacement([{ startMs: 0, endMs: 6000, title: "Start" }, { startMs: 6000, endMs: 9000, title: "Updated" }]);
  await Promise.resolve();
  elements["chapter-slider"].value = "1";
  elements["chapter-form"].dispatch("submit");
  assert.equal(context.collection, "books");
  assert.equal(context.player.currentId, "second");
  assert.equal(context.player.positionMs, 6000);
  assert.equal(context.player.playing, true);
});
