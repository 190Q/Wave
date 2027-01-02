import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

async function setupPlatform(name, android, legacyCopy = false) {
  const context = { android };
  globalThis[name] = context;
  const mocks = {
    "@tauri-apps/plugin-clipboard-manager": `export const writeText = async (text) => globalThis.${name}.copied.push(text);`,
    "../lib/analytics": `export const prepareAnalyticsTransfer = async () => {
      const context = globalThis.${name};
      context.calls.push(["checkpoint"]);
      if (context.checkpointError) throw new Error(context.checkpointError);
      if (context.checkpointWait) await context.checkpointWait;
    };`,
    "../lib/device": `export const isAndroidPlatform = ${android}; export const needsAndroidShareCopy = () => ${legacyCopy};`,
    "../lib/ipc": `
      const context = globalThis.${name};
      export const withProfileWork = async (work) => { context.calls.push(["guard"]); return work(); };
      export const analyticsSwell = async (...args) => { context.calls.push(["summary", ...args]); return context.summary; };
      export const shareText = async (text) => { context.calls.push(["text", text]); };
      export const shareAnalyticsWindow = async (...args) => { context.calls.push(["shareAnalytics", ...args]); };
      export const exportAnalyticsWindow = async (...args) => { context.calls.push(["exportAnalytics", ...args]); };
      export const copySwellImage = async (...args) => {
        context.calls.push(["copyImage", ...args]);
        if (context.copyError) throw new Error(context.copyError);
      };
      export const pickSwellAnalytics = async () => { context.calls.push(["pickAnalytics"]); return context.path; };
    `,
    "../lib/state": `
      const context = globalThis.${name};
      export const getState = () => context.state;
      export const setNotice = (notice) => { context.state.notice = notice; context.notices.push(notice); };
    `,
    "../lib/swell-card": `
      export const drawSwellShareCard = async (summary, selection) => {
        globalThis.${name}.calls.push(["card", summary, selection]);
        return { toDataURL: () => "data:image/png;base64,test" };
      };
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
      name: `swell-share-test-${name}`,
      enforce: "pre",
      resolveId(source, importer) {
        if (importer && /[\\/]src[\\/]lib[\\/]swell\.ts$/.test(importer) && source === "./ipc") {
          return `\0swell-share-test:swell-ipc`;
        }
        if (importer && /[\\/]src[\\/]ui[\\/]popup-swell-share\.ts$/.test(importer) && source in mocks) {
          return `\0swell-share-test:${source}`;
        }
      },
      load(id) {
        if (id === "\0swell-share-test:swell-ipc") return "export const analyticsSwell = () => {}, recommendStatus = () => {};";
        if (id.startsWith("\0swell-share-test:")) return mocks[id.slice("\0swell-share-test:".length)];
      },
    }],
  });
  after(() => vite.close());
  return { context, openShare: (await vite.ssrLoadModule("/src/ui/popup-swell-share.ts")).openSwellShare, vite };
}

const desktop = await setupPlatform("__swellShareDesktop", false);
const android = await setupPlatform("__swellShareAndroid", true);
const legacyAndroid = await setupPlatform("__swellShareLegacyAndroid", true, true);
const { swellText } = await desktop.vite.ssrLoadModule("/src/lib/swell-share.ts");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function summary() {
  return {
    from: new Date(2026, 9, 1).getTime(),
    to: new Date(2026, 10, 1).getTime(),
    msListened: 24 * 3_600_000 + 35 * 60_000,
    minutesListened: 1475, listens: 472, plays: 420, uniqueTracks: 185, uniqueArtists: 42,
    genresExplored: 12,
    topSongs: [
      { trackId: "one", title: "Northern Lights", artist: "The Harbour", plays: 48, ms: 1 },
      { trackId: "two", title: "Low Tide", artist: null, plays: 35, ms: 1 },
    ],
    topArtists: [{ artist: "The Harbour", plays: 96, ms: 1 }],
    topAlbums: [{ album: "Open Water", albumArtist: "The Harbour", plays: 86, ms: 1 }],
    topGenres: [{ genre: "Indie", plays: 166, ms: 1 }],
    listeningTime: [], artistSprint: [], byMediaType: [], firstPlayAt: null, lastPlayAt: null,
  };
}

function reset(context) {
  context.summary = summary();
  context.state = { notice: null };
  context.path = "selected-file";
  context.calls = [];
  context.copied = [];
  context.notices = [];
  context.menu = null;
  context.checkpointError = null;
  context.checkpointWait = null;
  context.copyError = null;
}

test("recap uses the selected totals and percentages of all streams", () => {
  const text = swellText(summary(), "October 2026");
  assert.match(text, /^Wave Swell — October 2026\n\nTime listened: 24 hr 35 min/);
  assert.match(text, /472 listens · 420 streams\n185 songs streamed · 42 artists · 12 genres explored/);
  assert.match(text, /1\. Northern Lights — The Harbour \(48 streams · 11\.4%\)/);
  assert.match(text, /2\. Low Tide \(35 streams · 8\.3%\)/);
  assert.match(text, /The Harbour \(96 streams · 22\.9%\)/);
  assert.match(text, /Open Water — The Harbour \(86 streams · 20\.5%\)/);
  assert.match(text, /Indie \(166 streams · 39\.5%\)/);
  assert.match(text, /Percentages are of all streams in this period\.$/);
  const empty = { ...summary(), listens: 0 };
  assert.equal(swellText(empty, "All time"), "Wave Swell — All time\n\nNothing here yet");
  const noStreams = { ...summary(), plays: 0, topSongs: [], topArtists: [], topAlbums: [], topGenres: [] };
  assert.doesNotMatch(swellText(noStreams, "2026"), /%|NaN|Infinity|Top songs/);
});

test("desktop copies text and exports the captured historical window", async () => {
  const { context, openShare } = desktop;
  reset(context);
  openShare({}, "month", context.summary);
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Plain text", "Image", "Analytics database"]);
  assert.match(context.menu.items[2].hint, /selected period, without audio/);
  context.menu.items[0].action();
  await tick();
  assert.match(context.copied[0], /October 2026/);
  assert.deepEqual(context.calls.slice(0, 3), [
    ["guard"], ["checkpoint"], ["summary", context.summary.from, context.summary.to, "day", "day"],
  ]);
  context.calls = [];
  context.menu.items[1].action();
  await tick();
  assert.equal(context.calls.find(([kind]) => kind === "card")[2].from, context.summary.from);
  assert.deepEqual(context.calls.find(([kind]) => kind === "copyImage"), ["copyImage", "data:image/png;base64,test"]);
  assert.equal(context.calls.some(([kind]) => kind === "pickAnalytics"), false);
  assert.match(context.state.notice, /image copied to the clipboard/);
  context.calls = [];
  context.menu.items[2].action();
  await tick();
  assert.deepEqual(context.calls.find(([kind]) => kind === "exportAnalytics"), [
    "exportAnalytics", context.path, context.summary.from, context.summary.to,
  ]);
  context.calls = [];
  context.path = null;
  context.menu.items[2].action();
  await tick();
  assert.deepEqual(context.calls, [["guard"], ["pickAnalytics"]]);
});

test("Android shares text and analytics and copies the image", async () => {
  const { context, openShare } = android;
  reset(context);
  openShare({}, "year", context.summary);
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Plain text", "Image", "Analytics database"]);
  context.menu.items[0].action();
  await tick();
  assert.match(context.calls.find(([kind]) => kind === "text")[1], /2026/);
  context.calls = [];
  context.menu.items[1].action();
  await tick();
  assert.match(context.calls.find(([kind]) => kind === "copyImage")[1], /^data:image\/png/);
  assert.equal(context.calls.some(([kind]) => kind === "pickAnalytics"), false);
  assert.match(context.state.notice, /image copied to the clipboard/);
  context.calls = [];
  context.menu.items[2].action();
  await tick();
  assert.deepEqual(context.calls.find(([kind]) => kind === "shareAnalytics").slice(2), [context.summary.from, context.summary.to]);
  openShare({}, "month", { ...context.summary, listens: 0 });
  assert.equal(context.menu.items[1].disabled, true);
});

test("older Android offers direct copying and oversized recaps are still copied", async () => {
  const { context, openShare } = legacyAndroid;
  reset(context);
  openShare({}, "year", context.summary);
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Plain text", "Image", "Analytics database", "Copy text"]);
  context.menu.items[3].action();
  await tick();
  assert.match(context.copied[0], /Top songs/);

  const modern = android.context;
  reset(modern);
  modern.summary.topSongs[0].title = "x".repeat(200_001);
  android.openShare({}, "year", modern.summary);
  modern.menu.items[0].action();
  await tick();
  assert.equal(modern.calls.some(([kind]) => kind === "text"), false);
  assert.ok(modern.copied[0].length > 200_000);
  assert.match(modern.state.notice, /too long to share.*copied/);
});

test("an in-flight share retains its bounds and reports checkpoint errors", async () => {
  const { context, openShare } = desktop;
  reset(context);
  const originalFrom = context.summary.from;
  const originalTo = context.summary.to;
  let release;
  context.checkpointWait = new Promise((resolve) => { release = resolve; });
  openShare({}, "month", context.summary);
  context.menu.items[2].action();
  await tick();
  context.summary.from = 0;
  context.summary.to = 1;
  release();
  await tick();
  assert.deepEqual(context.calls.find(([kind]) => kind === "exportAnalytics"), [
    "exportAnalytics", context.path, originalFrom, originalTo,
  ]);

  reset(context);
  context.checkpointError = "Could not write the listen";
  openShare({}, "month", context.summary);
  context.menu.items[0].action();
  await tick();
  assert.match(context.state.notice, /Could not share Wave Swell: Could not write the listen/);
  assert.equal(context.copied.length, 0);

  reset(context);
  context.copyError = "Clipboard unavailable";
  openShare({}, "month", context.summary);
  context.menu.items[1].action();
  await tick();
  assert.match(context.state.notice, /Could not share Wave Swell: Clipboard unavailable/);
});
