import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

async function setupPlatform(name, android, legacyCopy = false) {
  const context = { android };
  globalThis[name] = context;
  const mocks = {
    "@tauri-apps/plugin-clipboard-manager": `export const writeText = async (text) => { globalThis.${name}.copied.push(text); };`,
    "../lib/device": `export const isAndroidPlatform = ${android}; export const needsAndroidShareCopy = () => ${legacyCopy};`,
    "../lib/ipc": `
      const context = globalThis.${name};
      export const shareText = async (text) => {
        if (context.textError) throw new Error(context.textError);
        context.sharedText.push(text);
      };
      export const shareWaveList = async (...args) => {
        if (context.fileError) throw new Error(context.fileError);
        context.sharedFiles.push(args);
      };
    `,
    "../lib/state": `
      const context = globalThis.${name};
      export const collectionById = (id) => context.collection?.id === id ? context.collection : undefined;
      export const getState = () => context.state;
      export const setNotice = (notice, showInLibrary = false) => {
        context.state.notice = notice;
        context.state.noticeOverLibrary = notice !== null && showInLibrary;
        context.notices.push(notice);
      };
      export const exportCollection = async (...args) => { context.exported.push(args); };
    `,
    "./popup-menu": `export const openMenu = (anchor, items, at, options) => {
      globalThis.${name}.menu = { anchor, items, options };
    };`,
  };
  const vite = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    appType: "custom",
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    ssr: { noExternal: ["@tauri-apps/plugin-clipboard-manager"] },
    server: { middlewareMode: true, watch: null },
    plugins: [{
      name: `share-test-${name}`,
      enforce: "pre",
      resolveId(source, importer) {
        if (importer && /[\\/]src[\\/]ui[\\/]popup-share\.ts$/.test(importer) && source in mocks) {
          return `\0share-test:${source}`;
        }
      },
      load(id) {
        if (id.startsWith("\0share-test:")) return mocks[id.slice("\0share-test:".length)];
      },
    }],
  });
  after(() => vite.close());
  return { context, openShare: (await vite.ssrLoadModule("/src/ui/popup-share.ts")).openShare, vite };
}

const desktop = await setupPlatform("__shareDesktop", false);
const android = await setupPlatform("__shareAndroid", true);
const legacyAndroid = await setupPlatform("__shareLegacyAndroid", true, true);
const { collectionText } = await desktop.vite.ssrLoadModule("/src/lib/share.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function reset(context, kind = "playlist") {
  context.collection = { id: "mix", kind, name: "Evening Mix", entries: ["second", "waiting", "first"] };
  context.state = {
    notice: null,
    tracksById: new Map([
      ["first", { title: "  First\nSong ", artist: " Artist One ", path: "private/one.mp3" }],
      ["second", { title: "Second Song", artist: null, path: "private/two.mp3" }],
    ]),
    pendingById: new Map([["waiting", { title: "Pending Song", artists: ["Artist Two", "Guest"] }]]),
  };
  context.menu = null;
  context.copied = [];
  context.sharedText = [];
  context.sharedFiles = [];
  context.exported = [];
  context.notices = [];
  context.textError = null;
  context.fileError = null;
}

test("plain text preserves entry order and includes pending songs without local paths", () => {
  reset(desktop.context);
  const { collection, state } = desktop.context;
  assert.equal(
    collectionText(collection, state.tracksById, state.pendingById),
    "Evening Mix\n3 songs\n\n1. Second Song\n2. Artist Two, Guest - Pending Song\n3. Artist One - First Song",
  );
  collection.entries = ["first"];
  collection.kind = "audiobook";
  assert.equal(collectionText(collection, state.tracksById, state.pendingById), "Evening Mix\n1 audiobook\n\n1. Artist One - First Song");
  collection.entries = ["missing"];
  assert.throws(() => collectionText(collection, state.tracksById, state.pendingById), /no longer available/);
});

test("desktop options copy text and use the existing Wave playlist exporter", async () => {
  const { context, openShare } = desktop;
  reset(context);
  const anchor = {};
  openShare(anchor, "mix");
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Plain text", "Wave playlist"]);
  assert.equal(context.menu.anchor, anchor);
  assert.ok(context.menu.items.every(({ hint }) => hint === undefined));
  context.menu.items[0].action();
  await tick();
  assert.match(context.copied[0], /1\. Second Song/);
  assert.match(context.state.notice, /copied/);
  assert.equal(context.state.noticeOverLibrary, true);
  context.menu.items[1].action();
  await tick();
  assert.deepEqual(context.exported, [["mix", true]]);

  context.collection.entries = Array(10_001).fill("first");
  openShare(anchor, "mix");
  assert.equal(context.menu.items[1].disabled, true);
  context.collection.entries = [];
  context.menu = null;
  openShare(anchor, "mix");
  assert.equal(context.menu, null);
});

test("Android opens native sharing and reports failures", async () => {
  const { context, openShare } = android;
  reset(context);
  openShare({}, "mix");
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Plain text", "Wave playlist"]);
  context.menu.items[0].action();
  await tick();
  assert.match(context.sharedText[0], /2\. Artist Two, Guest - Pending Song/);
  assert.equal(context.state.notice, null);
  context.menu.items[1].action();
  await tick();
  assert.deepEqual(context.sharedFiles[0], ["Evening Mix", ["second", "waiting", "first"], "mix"]);
  assert.equal(context.state.notice, null);

  context.collection.kind = "album";
  context.fileError = "no space";
  context.menu.items[1].action();
  await tick();
  assert.match(context.state.notice, /Could not share.*no space/);
  context.fileError = null;
  context.menu.items[1].action();
  await tick();
  assert.equal(context.sharedFiles[1][2], null);
  context.textError = "too long";
  context.menu.items[0].action();
  await tick();
  assert.match(context.state.notice, /Could not share.*too long/);
});

test("older Android offers direct copying and oversized text is still copied", async () => {
  const { context, openShare } = legacyAndroid;
  reset(context);
  openShare({}, "mix");
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Plain text", "Wave playlist", "Copy text"]);
  assert.ok(context.menu.items.every(({ hint }) => hint === undefined));
  context.menu.items[2].action();
  await tick();
  assert.match(context.copied[0], /2\. Artist Two, Guest - Pending Song/);
  assert.match(context.state.notice, /copied/);

  const modern = android.context;
  reset(modern);
  modern.state.tracksById.get("first").title = "x".repeat(200_001);
  android.openShare({}, "mix");
  modern.menu.items[0].action();
  await tick();
  assert.equal(modern.sharedText.length, 0);
  assert.ok(modern.copied[0].length > 200_000);
  assert.match(modern.state.notice, /too long to share.*copied/);
});
