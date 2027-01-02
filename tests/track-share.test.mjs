import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

async function platform(name, android) {
  const context = {};
  globalThis[name] = context;
  const mocks = {
    "@tauri-apps/plugin-clipboard-manager": `export const writeText = async (text) => globalThis.${name}.copied.push(text);`,
    "../lib/device": `export const isAndroidPlatform = ${android}; export const needsAndroidShareCopy = () => false;`,
    "../lib/ipc": `
      const context = globalThis.${name};
      export const withProfileWork = async (work) => work();
      export const shareText = async (text) => context.shared.push(text);
      export const loadLyrics = async () => context.lyrics;
      export const pickSongAudio = async (...args) => { context.picked.push(args); return context.path; };
      export const exportSongAudio = async (...args) => { context.exported.push(args); if (context.error) throw new Error(context.error); };
      export const shareSongAudio = async (...args) => { context.files.push(args); if (context.error) throw new Error(context.error); };
    `,
    "../lib/state": `
      const context = globalThis.${name};
      export const getState = () => context.state;
      export const setNotice = (notice) => { context.state.notice = notice; context.notices.push(notice); };
    `,
    "./popup-menu": `export const openMenu = (anchor, items, at, options) => { globalThis.${name}.menu = { anchor, items, options }; };`,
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
      name: `track-share-${name}`,
      enforce: "pre",
      resolveId(source, importer) {
        if (importer && /[\\/]src[\\/]ui[\\/]popup-track-share\.ts$/.test(importer) && source in mocks) {
          return `\0track-share:${source}`;
        }
      },
      load(id) {
        if (id.startsWith("\0track-share:")) return mocks[id.slice("\0track-share:".length)];
      },
    }],
  });
  after(() => vite.close());
  return { context, open: (await vite.ssrLoadModule("/src/ui/popup-track-share.ts")).openTrackShare };
}

const desktop = await platform("__trackShareDesktop", false);
const android = await platform("__trackShareAndroid", true);
const tick = () => new Promise((resolve) => setImmediate(resolve));

function reset(context) {
  const track = {
    id: "song", title: "Song\nTitle", artist: "Artist", album: "Album", albumArtist: null,
    trackNo: 2, discNo: null, year: 2026, genre: "Rock", durationMs: 120_000,
    youtubeId: "abcdefghijk", lyricsPath: "private/lyrics.lrc",
    path: "private/audio.flac", audioExtension: "flac", audioCuts: [],
  };
  context.state = { tracksById: new Map([[track.id, track]]), notice: null };
  context.copied = [];
  context.shared = [];
  context.files = [];
  context.picked = [];
  context.exported = [];
  context.notices = [];
  context.lyrics = "[00:01]Words";
  context.path = "export.flac";
  context.error = null;
  return track;
}

function action(context, label) {
  const item = context.menu.items.find((entry) => entry.label === label);
  assert.ok(item, `Missing ${label}`);
  item.action();
}

test("desktop copies the linked video, song metadata and lyrics without local paths", async () => {
  const { context, open } = desktop;
  const track = reset(context);
  open({}, track.id);
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["YouTube link", "Song details", "Audio file", "Lyrics"]);
  assert.ok(context.menu.items.every(({ hint }) => hint === undefined));
  action(context, "YouTube link");
  action(context, "Song details");
  action(context, "Lyrics");
  await tick();
  assert.equal(context.copied[0], "https://www.youtube.com/watch?v=abcdefghijk");
  assert.match(context.copied[1], /Title: Song Title\nArtist: Artist\nAlbum: Album/);
  assert.match(context.copied[1], /Duration: 2:00/);
  assert.doesNotMatch(context.copied[1], /private/);
  assert.equal(context.copied[2], context.lyrics);

  track.youtubeId = "not-a-valid-video";
  open({}, track.id);
  assert.equal(context.menu.items.some(({ label }) => label === "YouTube link"), false);
});

test("song files use the original format or a rendered WAV and report errors", async () => {
  const { context, open } = desktop;
  const track = reset(context);
  open({}, track.id);
  action(context, "Audio file");
  await tick();
  assert.deepEqual(context.picked[0], ["Artist - Song\nTitle", "flac"]);
  assert.deepEqual(context.exported[0], ["song", "export.flac", false]);

  track.audioCuts = [{ startMs: 500, endMs: 1000 }];
  context.path = "export.wav";
  open({}, track.id);
  action(context, "Audio file");
  await tick();
  assert.deepEqual(context.exported[1], ["song", "export.wav", true]);

  context.error = "disk full";
  action(context, "Audio file");
  await tick();
  assert.match(context.state.notice, /Could not share.*disk full/);
  track.audioCutError = "The source changed.";
  open({}, track.id);
  assert.equal(context.menu.items.find(({ label }) => label === "Audio file").disabled, true);
});

test("Android uses native sharing for song text and audio", async () => {
  const { context, open } = android;
  const track = reset(context);
  open({}, track.id);
  action(context, "YouTube link");
  action(context, "Audio file");
  await tick();
  assert.deepEqual(context.shared, ["https://www.youtube.com/watch?v=abcdefghijk"]);
  assert.deepEqual(context.files, [["song"]]);
  assert.equal(context.state.notice, null);
});
