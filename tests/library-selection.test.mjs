import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const context = {};
globalThis.__librarySelectionTest = context;

const mocks = {
  "swell-ipc": `
    const context = globalThis.__librarySelectionTest;
    export const analyticsSwell = async (from, to, bucket, timeBucket) =>
      context.swellHandler
        ? context.swellHandler({ from, to, bucket, timeBucket })
        : context.swellSummaries?.[from === 0 ? "all" : bucket === "day" ? "month" : "year"] ?? context.swellSummary;
    export const recommendStatus = async () => context.swellStatus ?? {
      enough: context.swellSummary.plays >= 20 || context.swellSummary.msListened >= 30 * 60_000,
      note: "",
    };
  `,
  "../lib/device": `
    export const device = () => globalThis.__librarySelectionTest.touch ? "android" : "desktop";
    export const isTouch = () => globalThis.__librarySelectionTest.touch;
  `,
  "../lib/ipc": "export const withProfileWork = async (work) => work();",
  "../lib/motion": "export const bounce = () => {}; export const reduceMotionActive = () => true; export const subscribeMotion = () => {};",
  "./library-sort-motion": "export const createLibrarySortMotion = () => ({ capture: () => null, play: () => {}, clear: () => {} });",
  "../lib/plugins": "export const trackPluginActions = () => [];",
  "../lib/state": `
    const context = globalThis.__librarySelectionTest;
    export const getState = () => context.state;
    export const player = {
      get currentId() { return context.player.currentId; },
      get positionMs() { return context.player.positionMs; },
      snapshot: () => context.player,
      onChange: (listener) => { context.onPlayerChange = listener; },
      onProgress: (listener) => { context.onPlayerProgress = listener; },
    };
    export const collectionById = (id) => context.state.collections.find((collection) => collection.id === id);
    export const subscribe = (listener) => { context.render = listener; };
    export const setTracksLiked = (ids, liked) => context.liked.push({ ids, liked });
    export const playFromCollection = (collectionId, id) => context.played.push({ collectionId, id });
    export const loadAudiobookChapters = (track) => context.loadChapters(track);
    export const playAudiobookChapter = (id, index) => context.playedChapters.push({ id, index });
    export const createPlaylist = () => {}, deletePlaylist = (id) => context.deletedPlaylists.push(id),
      deleteTracks = (ids) => context.deleted.push(ids),
      downloadPending = (id, entries) => context.downloaded.push({ id, entries }),
      generatePlaylist = (mode, value) => context.generated.push({ mode, value }), playCollection = (id) => context.playedCollections.push(id),
      playTrackInContext = () => {}, refreshRecommendStatus = () => {}, replaceTrackCover = () => {},
      removeTracksFromPlaylist = (id, ids) => context.removed.push({ id, ids }),
      renamePlaylist = (id, name) => context.renamed.push({ id, name }), reorderPlaylist = () => {},
      setFilter = () => {}, setNotice = (notice) => { context.notice = notice; }, setQuery = (query) => { context.state.query = query; context.render(); },
      setSort = () => {}, shuffleCollection = (id) => context.shuffledCollections.push(id),
      toggleLibrary = () => {}, toggleLikeTrack = () => {};
  `,
  "./popup-add-to-playlist": "export const closeAddToPlaylist = () => {}, openAddToPlaylist = () => {};",
  "./artwork": 'export const collectionCoverHtml = () => "", plainCoverStyle = () => "";',
  "./modal-bookmarks": "export const openBookmarks = (id) => globalThis.__librarySelectionTest.bookmarkPicks.push(id);",
  "./popup-chapter-picker": "export const openChapterPicker = (id, collection) => globalThis.__librarySelectionTest.chapterPicks.push({ id, collection });",
  "./popup-confirm": `
    export const confirmDialog = async (options) => { globalThis.__librarySelectionTest.confirmed.push(options); return true; };
    export const promptDialog = async (...args) => {
      globalThis.__librarySelectionTest.prompted.push(args);
      return globalThis.__librarySelectionTest.promptResult;
    };
  `,
  "./covers": "export const hydrateCovers = () => {};",
  "./icons": "export const fillIcons = () => {};",
  "./modal-import": "export const openImport = () => {};",
  "./popup-menu": `
    export const openMenu = (anchor, items, at, options) => {
      globalThis.__librarySelectionTest.menu = { anchor, items, at, options };
    };
  `,
  "./modal-navigation": "export const animateNavigation = () => {}, onHorizontalSwipe = () => {};",
  "./modal-track-editor": "export const openTrackEditor = () => {};",
  "./modal-track-automix": "export const openTrackAutomixEditor = () => {};",
  "./path-links": 'export const pathLinkHtml = () => "";',
  "./popup-seek-time": "export const openSeekTime = () => {};",
  "./popup-share": "export const openShare = (anchor, id) => { globalThis.__librarySelectionTest.share = { anchor, id }; }; export const collectionShareItems = () => [{ label: 'Plain text' }, { label: 'Wave playlist' }];",
  "./popup-swell-share": "export const openSwellShare = (anchor, period, summary) => { globalThis.__librarySelectionTest.swellShare = { anchor, period, summary }; };",
  "./popup-track-share": "export const openTrackShare = (anchor, id) => { globalThis.__librarySelectionTest.trackShare = { anchor, id }; }; export const trackShareItems = () => [{ label: 'Song details' }, { label: 'Audio file' }];",
  "./page-song-editor": "export const openSongEditor = (id) => globalThis.__librarySelectionTest.edited.push(id);",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "library-selection-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]lib[\\/]swell\.ts$/.test(importer) && source === "./ipc") {
        return "\0library-selection-test:swell-ipc";
      }
      if (importer && /[\\/]src[\\/]ui[\\/](library|swell-motion)\.ts$/.test(importer) && source in mocks) {
        return `\0library-selection-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0library-selection-test:")) {
        return mocks[id.slice("\0library-selection-test:".length)];
      }
    },
  }],
});
after(() => vite.close());

class FakeElement {
  constructor(dataset = {}) {
    this.dataset = dataset;
    this.listeners = {};
    this.classes = new Set();
    this.classList = {
      contains: (name) => this.classes.has(name),
      toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name),
      add: (name) => this.classes.add(name),
      remove: (name) => this.classes.delete(name),
    };
    this.style = {
      setProperty(name, value) { this[name] = value; },
      removeProperty(name) { delete this[name]; },
    };
    this.attributes = {};
    this.innerHTML = "";
    this.children = [];
    this.scrollTop = 0;
    this.clientHeight = 500;
    this.isConnected = true;
  }

  addEventListener(type, listener) { this.listeners[type] = listener; }
  removeEventListener() {}
  getBoundingClientRect() { return { top: 0, right: 100, bottom: 100 }; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  append(child) { this.children.push(child); }
  focus() { this.focused = true; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains() { return false; }
  closest(selector) {
    if (selector === "[data-track]" && this.dataset.track) return this;
    if (selector === "[data-collection]" && this.dataset.collection) return this;
    if (selector === "[data-swell-picker]" && this.dataset.swellPicker !== undefined) return this;
    if (selector === "[data-swell-step]" && this.dataset.swellStep) return this;
    if (selector === "[data-swell-year]" && this.dataset.swellYear) return this;
    if (selector === "[data-swell-now]" && this.dataset.swellNow !== undefined) return this;
    if (selector === "[data-swell-period]" && this.dataset.swellPeriod) return this;
    if (selector === "[data-swell-share]" && this.dataset.swellShare !== undefined) return this;
    if (selector === "[data-menu]" && this.dataset.menu) return this;
    if (selector === "[data-download]" && this.dataset.download) return this;
    if (selector === "[data-book-chapter]" && this.dataset.bookChapter !== undefined) return this;
    return null;
  }
  dispatch(type, target, extra = {}) {
    const event = { target, preventDefault() { this.defaultPrevented = true; }, ...extra };
    this.listeners[type](event);
    return event;
  }
}

globalThis.HTMLElement = FakeElement;
globalThis.HTMLInputElement = class extends FakeElement {
  focus() { this.focused = true; }
  select() { this.selected = true; }
};
globalThis.document = {
  documentElement: new FakeElement(),
  addEventListener() {},
  createElement: () => new FakeElement(),
  getElementById: (id) => context.elements[id] ?? null,
};
globalThis.getComputedStyle = () => ({ fontSize: "16px" });
globalThis.window = { addEventListener() {} };

const { mountLibrary } = await vite.ssrLoadModule("/src/ui/library.ts");

function setup({ touch = false, kind = "playlist", pending = false, open = true, ready = true, extraCollections = [] } = {}) {
  const tracks = ["one", "two", "three"].map((id) => ({
    id, path: `${id}.flac`, title: id, artist: null, durationMs: 1000,
  }));
  const ids = tracks.map(({ id }) => id);
  const entries = pending ? [...ids, "waiting"] : ids;
  const collection = { id: "playlist", kind, name: "Playlist", subtitle: "3 songs", entries, trackIds: ids };
  context.touch = touch;
  context.menu = null;
  context.share = null;
  context.swellShare = null;
  context.trackShare = null;
  context.liked = [];
  context.played = [];
  context.playedCollections = [];
  context.shuffledCollections = [];
  context.deletedPlaylists = [];
  context.removed = [];
  context.deleted = [];
  context.downloaded = [];
  context.renamed = [];
  context.confirmed = [];
  context.generated = [];
  context.prompted = [];
  context.promptResult = null;
  context.edited = [];
  context.chapterPicks = [];
  context.playedChapters = [];
  context.swellSummaries = null;
  context.swellStatus = null;
  context.swellHandler = null;
  context.loadChapters = async () => [];
  context.player = {
    currentId: null,
    positionMs: 0,
    sourceId: null,
    playing: false,
    order: [],
    cursor: -1,
    repeat: "off",
  };
  context.bookmarkPicks = [];
  context.state = {
    ready, libraryOpen: true, filter: "playlists", query: "", sort: "name",
    settings: { searchAlgorithm: "substring", showAutomaticCollections: true, audiobookExtensions: ["m4b"] },
    tracks, tracksById: new Map(tracks.map((track) => [track.id, track])),
    pendingById: new Map(pending ? [["waiting", { id: "waiting", title: "Waiting", artists: ["Artist"] }]] : []),
    likes: new Set(), collections: [collection, ...extraCollections],
    collectionsRevision: 1, playCounts: new Map(), scanErrors: [], scanning: false,
  };
  context.elements = Object.fromEntries([
    "sheet", "library", "library-rows", "library-pane", "sheet-count", "chips",
    "sheet-search", "sheet-sort", "sheet-sort-label", "folders", "sheet-back", "new-playlist",
  ].map((id) => [id, new FakeElement()]));
  const list = context.elements.library;
  const pane = context.elements["library-pane"];
  const host = new FakeElement();
  const progress = new FakeElement();
  const renameInput = new HTMLInputElement();
  const rows = entries.map((id) => new FakeElement({ track: id }));
  list.querySelectorAll = (selector) => selector === "[data-track]" ? rows : [];
  pane.querySelector = (selector) => selector === ".tracks" ? host
    : selector === ".chapter-list" && pane.innerHTML.includes("chapter-list") ? host
    : selector === "#detail-progress" && pane.innerHTML.includes('id="detail-progress"') ? progress
    : selector === ".detail-rename" && pane.innerHTML.includes('class="search detail-rename"') ? renameInput
    : null;
  mountLibrary();
  if (open) list.dispatch("click", new FakeElement({ collection: collection.id }));
  return { list, pane, host, rows, renameInput, progress };
}

function rightClick(list, row) {
  return list.dispatch("contextmenu", row, { clientX: 30, clientY: 40 });
}

test("the library footer shows the current track count on desktop and phones", () => {
  for (const touch of [false, true]) {
    setup({ open: false, touch });
    const folders = context.elements.folders;
    assert.match(folders.innerHTML, /<span>Library<\/span><span>3 tracks<\/span>/);
    assert.doesNotMatch(folders.innerHTML, /data-check-duplicates|sheet-add-folder|3 tracks in the library/);

    context.state.tracks = context.state.tracks.slice(0, 1);
    context.state.scanning = true;
    context.render();
    assert.match(folders.innerHTML, /<span>Library<\/span><span>1 track<\/span>/);
    assert.match(folders.innerHTML, /Scanning\.\.\./);

    context.state.tracks = [];
    context.state.scanning = false;
    context.state.skipped = 2;
    context.render();
    assert.match(folders.innerHTML, /<span>Library<\/span><span>0 tracks<\/span>/);
    assert.match(folders.innerHTML, /2 non-audio files skipped/);
  }
});

test("Wave Swell's context menu shares a chosen period", async () => {
  const { list } = setup({ open: false });
  context.state.settings.analyticsEnabled = true;
  context.swellSummary = { from: 0, to: 1, listens: 1 };
  const row = new FakeElement({ collection: "swell" });
  assert.equal(rightClick(list, row).defaultPrevented, true);
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Open Wave Swell", "Share"]);
  assert.equal(context.menu.items[1].icon, undefined);
  assert.deepEqual(context.menu.items[1].submenu().map(({ label }) => label), ["This month", "This year", "All time"]);
  context.menu.items[1].action();
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["This month", "This year", "All time"]);
  context.menu.items[2].action();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.swellShare, { anchor: row, period: "all", summary: context.swellSummary });
});

test("Wave Swell does not open sharing after listening history is disabled", async () => {
  const { list } = setup({ open: false });
  context.state.settings.analyticsEnabled = true;
  let finish;
  context.swellHandler = () => new Promise((resolve) => { finish = resolve; });
  const row = new FakeElement({ collection: "swell" });
  rightClick(list, row);
  context.menu.items[1].action();
  context.menu.items[0].action();
  context.state.settings.analyticsEnabled = false;
  finish({ from: 0, to: 1, listens: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.swellShare, null);
});

test("the library shows loading rows sized to the available panel height", () => {
  setup({ open: false, ready: false });
  const rows = context.elements["library-rows"];
  assert.match(rows.innerHTML, /class="entry loading-entry"/);
  assert.doesNotMatch(rows.innerHTML, /Import a folder|No collection matches/);

  const initialCount = (rows.innerHTML.match(/loading-entry"/g) ?? []).length;
  context.elements.library.clientHeight = 120;
  context.render();
  const resizedCount = (rows.innerHTML.match(/loading-entry"/g) ?? []).length;
  assert.ok(resizedCount < initialCount);
});

test("listening time shows the listen count for all media", async () => {
  const { list, pane } = setup({ open: false });
  context.state.settings.analyticsEnabled = true;
  context.swellSummary = {
    msListened: 1478 * 60_000, plays: 30, listens: 32, uniqueArtists: 1,
    byMediaType: [{ mediaType: "music", ms: 1478 * 60_000, plays: 30 }],
    topSongs: [], topArtists: [], artistSprint: [], topGenres: [], genresExplored: 0, topAlbums: [], listeningTime: [],
  };

  list.dispatch("click", new FakeElement({ collection: "swell" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(pane.innerHTML, /class="swell-figure">24 hr 38 min<\/p>/);
  assert.match(pane.innerHTML, /class="swell-note">32 listens<\/p>/);

  context.swellSummary = {
    ...context.swellSummary,
    msListened: 320_000,
    byMediaType: [
      { mediaType: "music", ms: 120_000, plays: 1 },
      { mediaType: "audiobook", ms: 180_000, plays: 1 },
      { mediaType: "podcast", ms: 20_000, plays: 0 },
    ],
  };
  context.state.analyticsRevision = 1;
  context.render();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(pane.innerHTML, /class="swell-figure">5 min<\/p>/);
  assert.match(pane.innerHTML, /class="swell-note">32 listens<\/p>/);
  assert.doesNotMatch(pane.innerHTML, /of music|of audiobooks|of podcasts/);
});

test("Wave Swell shares the selected loaded period", async () => {
  const { list, pane } = setup({ open: false });
  context.state.settings.analyticsEnabled = true;
  context.swellSummary = {
    from: new Date(2026, 9, 1).getTime(), to: new Date(2026, 10, 1).getTime(),
    msListened: 60_000, plays: 1, listens: 1, uniqueArtists: 1,
    topSongs: [], topArtists: [], artistSprint: [], topGenres: [], genresExplored: 0, topAlbums: [], listeningTime: [],
  };
  list.dispatch("click", new FakeElement({ collection: "swell" }));
  assert.match(pane.innerHTML, /data-swell-share[^>]* disabled/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(pane.innerHTML, /data-swell-period="all"[\s\S]*data-swell-share/);
  assert.doesNotMatch(pane.innerHTML, /data-swell-share[^>]* disabled/);
  const button = new FakeElement({ swellShare: "" });
  list.dispatch("click", button);
  assert.equal(context.swellShare.anchor, button);
  assert.equal(context.swellShare.summary, context.swellSummary);
});

test("Wave Swell checks the whole listening record rather than the selected period", async () => {
  const { list, pane } = setup({ touch: true, open: false });
  context.state.settings.analyticsEnabled = true;
  const summary = (minutes, plays = 1) => ({
    msListened: minutes * 60_000, plays, listens: plays, uniqueArtists: 1,
    topSongs: [], topArtists: [], artistSprint: [], topGenres: [], genresExplored: 0, topAlbums: [], listeningTime: [],
  });
  context.swellSummaries = {
    month: summary(12), year: summary(12), all: summary(19 * 60 + 25, 30),
  };
  context.swellStatus = { enough: true, note: "" };

  list.dispatch("click", new FakeElement({ collection: "swell" }));
  await new Promise((resolve) => setImmediate(resolve));
  for (const period of ["month", "year", "all"]) {
    list.dispatch("click", new FakeElement({ swellPeriod: period }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.doesNotMatch(pane.innerHTML, /Not enough here yet/);
    assert.match(pane.innerHTML, period === "all" ? /19 hr 25 min/ : /12 min/);
    assert.match(pane.innerHTML, /Time listened/);
  }

  context.swellStatus = { enough: false, note: "26 of 30 minutes" };
  context.swellSummaries.all = summary(26);
  context.state.analyticsRevision = 1;
  context.render();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(pane.innerHTML, /Not enough here yet.*26 of 30 minutes/);
  assert.doesNotMatch(pane.innerHTML, /try a longer window/);

  context.swellStatus = { enough: true, note: "" };
  context.swellSummaries.all = summary(30);
  context.state.analyticsRevision = 2;
  context.render();
  await new Promise((resolve) => setImmediate(resolve));
  assert.doesNotMatch(pane.innerHTML, /Not enough here yet/);
  assert.match(pane.innerHTML, /12 min/);
});

test("Wave Swell keeps the previous view until the selected period is ready", async () => {
  const { list, pane } = setup({ open: false });
  context.state.settings.analyticsEnabled = true;
  const year = new Date().getFullYear() - 2;
  const january = new Date(year, 0, 1).getTime();
  const summary = (minutes, plays = 30) => ({
    msListened: minutes * 60_000, plays, listens: plays, uniqueArtists: plays ? 1 : 0,
    topSongs: [], topArtists: [], artistSprint: [], topGenres: [], genresExplored: 0, topAlbums: [], listeningTime: [],
  });
  context.swellSummary = summary(40);
  context.swellStatus = { enough: true, note: "" };
  let finishAll;
  let finishJanuary;
  context.swellHandler = ({ from, bucket, timeBucket }) => {
    if (from === 0 && timeBucket === "year") {
      return new Promise((resolve) => { finishAll = () => resolve(summary(0, 0)); });
    }
    if (from === 0 && timeBucket === "month") {
      return { ...summary(40), listeningTime: [{ key: `${year}-01`, ms: 60_000 }] };
    }
    if (from === january && bucket === "day") {
      return new Promise((resolve) => { finishJanuary = () => resolve(summary(23)); });
    }
    if (from === january && bucket === "month") throw new Error("Could not load this year");
    return summary(40);
  };
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  const click = (dataset) => list.dispatch("click", new FakeElement(dataset));
  const assertLoading = () => {
    assert.match(pane.innerHTML, /swell-headline-loading skeleton-shape" role="status" aria-label="Reading your listening"/);
    assert.doesNotMatch(pane.innerHTML, /Nothing here yet/);
  };
  const assertPreviousView = () => {
    const current = new Date().toLocaleDateString(undefined, { month: "long", year: "numeric" });
    assert.ok(pane.innerHTML.includes(`aria-label="Choose a month, ${current}"`));
    assert.match(pane.innerHTML, /class="detail-sub">40 min, 30 streams, 1 artist/);
    assert.match(pane.innerHTML, /class="swell-figure">40 min/);
    assert.doesNotMatch(pane.innerHTML, /swell-headline-loading|<p class="empty">Reading your listening|class="detail-sub">Nothing here yet/);
    assert.match(pane.innerHTML, /aria-busy="true"/);
    assert.match(pane.innerHTML, /data-swell-share[^>]* disabled/);
  };

  click({ collection: "swell" });
  assertLoading();
  await wait();
  assert.match(pane.innerHTML, /class="detail-sub">40 min, 30 streams, 1 artist/);

  click({ swellPeriod: "all" });
  assertPreviousView();
  click({ swellPeriod: "month" });
  assert.match(pane.innerHTML, /class="detail-sub">40 min, 30 streams, 1 artist/);
  finishAll();
  await wait();
  click({ swellPeriod: "all" });
  assert.match(pane.innerHTML, /class="detail-sub">Nothing here yet/);

  click({ swellPeriod: "month" });
  click({ swellPicker: "" });
  await wait();
  click({ swellYear: String(year), swellMonth: "0" });
  assertPreviousView();
  finishJanuary();
  await wait();
  assert.match(pane.innerHTML, /class="detail-sub">23 min, 30 streams, 1 artist/);

  click({ swellPeriod: "year" });
  await wait();
  assert.match(pane.innerHTML, /class="detail-sub">Could not read your listening/);
  assert.match(pane.innerHTML, /Could not load this year/);
  context.state.settings.analyticsEnabled = false;
  context.render();
  assert.match(pane.innerHTML, /class="detail-sub">Listening record switched off/);
});

test("past Swells keep their dates through period changes and ignore older requests", async () => {
  const { list, pane } = setup({ open: false });
  context.state.settings.analyticsEnabled = true;
  const year = new Date().getFullYear() - 2;
  const january = new Date(year, 0, 1).getTime();
  const february = new Date(year, 1, 1).getTime();
  const summary = (minutes) => ({
    msListened: minutes * 60_000, plays: 30, listens: 30, uniqueArtists: 1,
    topSongs: [], topArtists: [], artistSprint: [], topGenres: [], genresExplored: 0, topAlbums: [], listeningTime: [],
  });
  context.swellSummary = summary(40);
  context.swellStatus = { enough: true, note: "" };
  const calls = [];
  let finishJanuary;
  context.swellHandler = ({ from, to, bucket, timeBucket }) => {
    calls.push({ from, to, bucket, timeBucket });
    if (from === 0 && timeBucket === "month") {
      return { ...summary(40), listeningTime: [
        { key: `${year}-01`, ms: 60_000 }, { key: `${year}-02`, ms: 120_000 },
      ] };
    }
    if (from === january && bucket === "day") {
      return new Promise((resolve) => { finishJanuary = () => resolve(summary(11)); });
    }
    if (from === february && bucket === "day") return summary(23);
    if (from === january && bucket === "month") return summary(70);
    if (from === 0) return summary(300);
    return summary(40);
  };
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  const click = (dataset) => list.dispatch("click", new FakeElement(dataset));

  click({ collection: "swell" });
  await wait();
  click({ swellPeriod: "month" });
  click({ swellPicker: "" });
  await wait();
  click({ swellYear: String(year), swellMonth: "0" });
  click({ swellPicker: "" });
  click({ swellYear: String(year), swellMonth: "1" });
  finishJanuary();
  await wait();
  await wait();
  assert.match(pane.innerHTML, new RegExp(`February ${year}`));
  assert.match(pane.innerHTML, /23 min/);
  assert.doesNotMatch(pane.innerHTML, /11 min/);

  context.state.analyticsRevision = 1;
  context.render();
  await wait();
  assert.match(pane.innerHTML, new RegExp(`February ${year}`));
  assert.match(pane.innerHTML, /23 min/);

  click({ swellPeriod: "year" });
  await wait();
  assert.match(pane.innerHTML, /1 hr 10 min/);
  click({ swellPeriod: "all" });
  await wait();
  assert.match(pane.innerHTML, /5 hr/);
  assert.ok(calls.some((call) => call.from === 0 && call.timeBucket === "year" && call.to >= Date.now() - 1000));

  click({ swellPeriod: "year" });
  click({ swellPicker: "" });
  await wait();
  click({ swellYear: String(year), swellMonth: "-1" });
  await wait();
  assert.match(pane.innerHTML, /1 hr 10 min/);
  click({ swellPeriod: "month" });
  await wait();
  assert.match(pane.innerHTML, new RegExp(`February ${year}`));
  assert.match(pane.innerHTML, /23 min/);
  click({ swellPicker: "" });
  click({ swellNow: "" });
  await wait();
  assert.match(pane.innerHTML, /This month/);
  const current = new Date().toLocaleDateString(undefined, { month: "long", year: "numeric" });
  assert.ok(pane.innerHTML.includes(`aria-label="Choose a month, ${current}"`));
});

test("generates by an entered artist on desktop and phone, and respects cancellation", async () => {
  for (const touch of [false, true]) {
    const known = { id: "artist:the beatles", kind: "artist", name: "The Beatles", subtitle: "Artist, 3 songs", entries: [], trackIds: [] };
    const unknown = { id: "artist:", kind: "artist", name: "Unknown artist", subtitle: "Artist, 1 song", entries: [], trackIds: [] };
    const tagged = { id: "artist:unknown artist", kind: "artist", name: "Unknown artist", subtitle: "Artist, 1 song", entries: [], trackIds: [] };
    setup({ touch, open: false, extraCollections: [known, unknown, tagged] });
    context.state.settings.showAutomaticCollections = false;
    const button = context.elements["new-playlist"];
    button.dispatch("click", button);
    if (touch) context.menu.items.find(({ label }) => label === "Generate playlist").action();
    const artist = context.menu.items.find(({ label }) => label === "Generate by artist");
    assert.ok(artist);

    context.promptResult = "The Beatles";
    artist.action();
    await Promise.resolve();
    assert.deepEqual(context.prompted, [[
      "Generate by artist", "Artist name", "Generate",
      { items: [known, tagged], algorithm: "substring" },
    ]]);
    assert.deepEqual(context.generated, [{ mode: "artist", value: "The Beatles" }]);

    context.promptResult = null;
    artist.action();
    await Promise.resolve();
    assert.equal(context.generated.length, 1);
  }
});

test("Unlike stays first for liked songs", () => {
  const { list, rows } = setup();
  context.state.likes.add("one");
  rightClick(list, rows[0]);
  assert.equal(context.menu.items[0].label, "Unlike");
  context.menu.items[0].action();
  assert.deepEqual(context.liked, [{ ids: ["one"], liked: false }]);
});

test("audiobook collections display chapters and play the chosen entry", async () => {
  const book = { id: "audiobook:one", kind: "audiobook", name: "The Book", subtitle: "Audiobook", entries: ["one"], trackIds: ["one"] };
  const { list, pane } = setup({ open: false, extraCollections: [book] });
  context.state.filter = "all";
  context.state.settings.audiobookChaptersEnabled = true;
  context.loadChapters = async () => [
    { title: "Opening", startMs: 0, endMs: 30000 },
    { title: "A <new> chapter", startMs: 30000, endMs: 90000 },
  ];
  list.dispatch("click", new FakeElement({ collection: book.id }));
  assert.match(pane.innerHTML, /Reading chapters/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(pane.innerHTML, /2 chapters/);
  assert.match(pane.innerHTML, /A &lt;new&gt; chapter/);
  assert.doesNotMatch(pane.innerHTML, /data-shuffle/);
  assert.doesNotMatch(pane.innerHTML, /data-share=/);
  list.dispatch("click", new FakeElement({ bookChapter: "1" }));
  assert.deepEqual(context.playedChapters, [{ id: book.id, index: 1 }]);
});

test("collection headers keep sharing in the actions menu", () => {
  for (const touch of [false, true]) {
    for (const kind of ["all", "playlist", "generated", "liked", "artist", "album", "audiobook", "genre"]) {
      const { list, pane } = setup({ touch, kind, pending: kind === "generated" });
      assert.doesNotMatch(pane.innerHTML, /data-share=/);
      assert.match(pane.innerHTML, /data-menu="playlist"/);
      if (kind === "generated") assert.match(pane.innerHTML, /data-download="playlist"/);
      const button = new FakeElement({ menu: "playlist" });
      list.dispatch("click", button);
      const share = context.menu.items.find(({ label }) => label === "Share");
      assert.ok(share);
      share.action();
      assert.deepEqual(context.share, { anchor: button, id: "playlist" });
    }

    const { list, pane } = setup({ touch });
    context.state.collections[0].entries = [];
    context.state.collections[0].trackIds = [];
    context.state.collectionsRevision += 1;
    context.render();
    assert.doesNotMatch(pane.innerHTML, /data-share=/);
    list.dispatch("click", new FakeElement({ menu: "playlist" }));
    assert.equal(context.menu.items.find(({ label }) => label === "Share").disabled, true);
  }
});

test("audiobook chapter highlighting follows playback and only slides between visible rows", async () => {
  const book = { id: "audiobook:one", kind: "audiobook", name: "The Book", subtitle: "Audiobook", entries: ["one"], trackIds: ["one"] };
  const { list, pane, host } = setup({ open: false, extraCollections: [book] });
  context.state.filter = "all";
  context.state.settings.audiobookChaptersEnabled = true;
  context.player.currentId = "one";
  context.player.positionMs = 30000;
  context.loadChapters = async () => [0, 30000, 60000].map((startMs, index) => ({
    title: `Chapter ${index + 1}`, startMs, endMs: startMs + 30000,
  }));
  const chapters = [0, 1, 2].map((index) => {
    const row = new FakeElement({ bookChapter: String(index) });
    row.offsetTop = index * 40;
    row.offsetHeight = 40;
    row.getBoundingClientRect = () => ({ top: row.offsetTop - list.scrollTop, bottom: row.offsetTop + 40 - list.scrollTop });
    return row;
  });
  host.querySelector = (selector) => chapters.find((row) => selector === `[data-book-chapter="${row.dataset.bookChapter}"]`) ?? null;
  const updates = [];
  host.style.setProperty = function (name, value) {
    this[name] = value;
    if (name === "--highlight-top") updates.push({ value, instant: host.classes.has("is-instant") });
  };

  list.dispatch("click", new FakeElement({ collection: book.id }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(pane.innerHTML, /chapter-list moving-highlight/);
  assert.deepEqual(updates.at(-1), { value: "40px", instant: true });
  assert.equal(chapters[1].attributes["aria-current"], "true");

  context.player.positionMs = 0;
  context.onPlayerProgress(0);
  assert.deepEqual(updates.at(-1), { value: "0px", instant: false });
  assert.equal(chapters[0].attributes["aria-current"], "true");
  assert.equal(chapters[1].attributes["aria-current"], undefined);
  const count = updates.length;
  context.onPlayerProgress(5000);
  assert.equal(updates.length, count);

  context.player.positionMs = 60000;
  context.onPlayerProgress(60000);
  assert.deepEqual(updates.at(-1), { value: "80px", instant: false });
  list.scrollTop = 100;
  context.player.positionMs = 0;
  context.onPlayerProgress(0);
  assert.deepEqual(updates.at(-1), { value: "0px", instant: true });

  context.state.libraryOpen = false;
  context.render();
  context.player.positionMs = 30000;
  context.onPlayerProgress(30000);
  assert.equal(chapters[0].attributes["aria-current"], "true");
  context.state.libraryOpen = true;
  context.render();
  assert.deepEqual(updates.at(-1), { value: "40px", instant: true });
  assert.equal(chapters[1].attributes["aria-current"], "true");

  context.player.currentId = "two";
  context.onPlayerChange(context.player);
  assert.equal(chapters[1].attributes["aria-current"], undefined);
  assert.equal(host.classList.contains("is-highlighted"), false);
});

test("collection context menus provide playback and editable playlist actions", async () => {
  for (const kind of ["playlist", "generated"]) {
    const { list } = setup({ open: false, kind });
    const row = new FakeElement({ collection: "playlist" });
    assert.equal(rightClick(list, row).defaultPrevented, true);
    assert.equal(context.menu.anchor, row);
    assert.deepEqual(context.menu.at, { x: 30, y: 40 });
    assert.deepEqual(context.menu.options, { fitViewport: true, phoneSheet: true });
    assert.deepEqual(context.menu.items.map(({ label }) => label), ["Play", "Shuffle", "Rename", "Share", "Delete playlist"]);
    assert.equal(context.menu.items[3].icon, undefined);
    assert.deepEqual(context.menu.items[3].submenu().map(({ label }) => label), ["Plain text", "Wave playlist"]);
    context.menu.items[0].action();
    context.menu.items[1].action();
    assert.deepEqual(context.playedCollections, ["playlist"]);
    assert.deepEqual(context.shuffledCollections, ["playlist"]);
    context.menu.items[3].action();
    assert.deepEqual(context.share, { anchor: row, id: "playlist" });
    context.menu.items[2].action();
    assert.match(context.elements["library-rows"].innerHTML, /aria-label="Rename playlist"/);

    const input = new HTMLInputElement();
    input.value = "Renamed";
    list.dispatch("keydown", input, { key: "Enter" });
    assert.deepEqual(context.renamed, [{ id: "playlist", name: "Renamed" }]);

    rightClick(list, row);
    context.menu.items[4].action();
    await Promise.resolve();
    assert.deepEqual(context.deletedPlaylists, ["playlist"]);
  }
});

test("automatic collections have playback actions without playlist editing", () => {
  const { list } = setup({ open: false, kind: "artist" });
  const collection = context.state.collections[0];
  const row = new FakeElement({ collection: collection.id });
  rightClick(list, row);
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Play", "Shuffle", "Share"]);

  collection.trackIds = [];
  collection.entries = [];
  rightClick(list, row);
  assert.ok(context.menu.items.every(({ disabled }) => disabled));
});

test("reopening the library refreshes cached collection rows", () => {
  const { list } = setup({ open: false });
  const host = context.elements["library-rows"];
  let html = host.innerHTML;
  let draws = 0;
  Object.defineProperty(host, "innerHTML", {
    get: () => html,
    set: (value) => { html = value; draws += 1; },
  });

  list.scrollTop = 120;
  context.state.libraryOpen = false;
  context.render();
  assert.equal(draws, 0);

  list.scrollTop = 0;
  context.state.libraryOpen = true;
  context.render();
  assert.ok(draws > 0);
  assert.equal(list.scrollTop, 120);
  assert.match(host.innerHTML, /data-collection="playlist"/);
});

test("reopening the library keeps an in-progress playlist editor", () => {
  setup({ open: false });
  const button = context.elements["new-playlist"];
  const host = context.elements["library-rows"];
  button.dispatch("click", button);
  context.menu.items.find(({ label }) => label === "Empty playlist").action();
  assert.match(host.innerHTML, /aria-label="New playlist name"/);
  let html = host.innerHTML;
  let draws = 0;
  Object.defineProperty(host, "innerHTML", {
    get: () => html,
    set: (value) => { html = value; draws += 1; },
  });

  context.state.libraryOpen = false;
  context.render();
  context.state.libraryOpen = true;
  context.render();
  assert.equal(draws, 0);
  assert.match(host.innerHTML, /aria-label="New playlist name"/);
});

test("a collection change does not blank a non-windowed list", () => {
  setup({ open: false });
  const button = context.elements["new-playlist"];
  const host = context.elements["library-rows"];
  button.dispatch("click", button);
  context.menu.items.find(({ label }) => label === "Empty playlist").action();

  context.state.collections = [{
    id: "replacement", kind: "playlist", name: "Replacement", subtitle: "0 songs", entries: [], trackIds: [],
  }];
  context.render();

  assert.match(host.innerHTML, /data-collection="replacement"/);
});

test("collection highlight only appears for search results and follows keyboard navigation", () => {
  const second = { id: "second", kind: "playlist", name: "Playlist two", subtitle: "0 songs", entries: [], trackIds: [] };
  const { pane } = setup({ open: false, extraCollections: [second] });
  const search = context.elements["sheet-search"];
  const host = context.elements["library-rows"];

  assert.doesNotMatch(host.innerHTML, /is-active|aria-current/);

  search.value = "   ";
  search.dispatch("input", search);
  assert.doesNotMatch(host.innerHTML, /is-active|aria-current/);

  search.value = "playlist";
  search.dispatch("input", search);
  assert.match(host.innerHTML, /class="entry is-active" data-collection="playlist"[^>]*aria-current="true"/);

  let html = host.innerHTML;
  let draws = 0;
  Object.defineProperty(host, "innerHTML", {
    get: () => html,
    set: (value) => { html = value; draws += 1; },
  });
  search.dispatch("keydown", search, { key: "ArrowDown" });
  assert.equal(draws, 1);
  assert.match(host.innerHTML, /class="entry is-active" data-collection="second"[^>]*aria-current="true"/);

  search.value = "";
  search.dispatch("input", search);
  assert.doesNotMatch(host.innerHTML, /is-active|aria-current/);

  search.value = "playlist";
  search.dispatch("input", search);
  search.dispatch("keydown", search, { key: "ArrowDown" });
  search.dispatch("keydown", search, { key: "Enter" });
  assert.match(pane.innerHTML, /class="detail-name">Playlist two/);
});

test("audiobook context menus offer chapter selection only when enabled", () => {
  const { list, rows } = setup();
  const track = context.state.tracksById.get("one");
  track.path = "book.m4b";
  context.state.settings.audiobookExtensions = ["m4b"];
  context.state.settings.audiobookChaptersEnabled = true;
  rightClick(list, rows[0]);
  context.menu.items.find(({ label }) => label === "Play from a chapter").action();
  assert.deepEqual(context.chapterPicks, [{ id: "one", collection: "playlist" }]);

  context.state.settings.audiobookChaptersEnabled = false;
  rightClick(list, rows[0]);
  context.menu.items.find(({ label }) => label === "Manage bookmarks").action();
  assert.deepEqual(context.bookmarkPicks, ["one"]);
  assert.equal(context.menu.items.some(({ label }) => label === "Play from a chapter"), false);
  context.state.settings.audiobookChaptersEnabled = true;
  track.path = "song.flac";
  rightClick(list, rows[0]);
  assert.equal(context.menu.items.some(({ label }) => label === "Play from a chapter"), false);
  assert.equal(context.menu.items.some(({ label }) => label === "Manage bookmarks"), false);
});

test("audiobook playlist actions follow the automatic collection setting", () => {
  const { list, pane, rows } = setup({ kind: "generated" });
  const track = context.state.tracksById.get("one");
  track.path = "book.m4b";
  context.state.settings.audiobookExtensions = ["m4b"];
  context.state.collectionsRevision += 1;
  context.render();
  assert.doesNotMatch(pane.innerHTML, /data-track-add="one"/);
  rightClick(list, rows[0]);
  assert.equal(context.menu.items.some(({ label }) => label === "Add to playlist"), false);

  context.state.settings.audiobooksInAutomaticCollections = true;
  context.state.collectionsRevision += 1;
  context.render();
  assert.match(pane.innerHTML, /data-track-add="one"/);
  rightClick(list, rows[0]);
  assert.equal(context.menu.items.some(({ label }) => label === "Add to playlist"), true);
});

test("desktop song selection never adds a toolbar and keeps the context menu", async () => {
  const { list, pane, rows } = setup();
  assert.doesNotMatch(pane.innerHTML, /selection-bar|data-select=/);
  assert.match(pane.innerHTML, /class="tracks"/);

  const event = rightClick(list, rows[0]);
  assert.equal(event.defaultPrevented, true);
  assert.equal(rows[0].classes.has("is-selected"), true);
  assert.deepEqual(context.menu.at, { x: 30, y: 40 });
  assert.deepEqual(context.menu.options, { fitViewport: true, phoneSheet: true, wrap: true });
  const labels = context.menu.items.map(({ label }) => label);
  for (const label of ["Like", "Add to playlist", "Share", "Edit", "Remove from this playlist", "Delete song"]) {
    assert.ok(labels.includes(label));
  }
  assert.equal(labels[0], "Like");
  assert.deepEqual(labels.slice(-2), ["Share", "Delete song"]);
  assert.equal(context.menu.items.find(({ label }) => label === "Share").icon, undefined);
  assert.deepEqual(context.menu.items.find(({ label }) => label === "Share").submenu().map(({ label }) => label), ["Song details", "Audio file"]);
  context.menu.items.find(({ label }) => label === "Share").action();
  assert.deepEqual(context.trackShare, { anchor: rows[0], id: "one" });
  const edit = context.menu.items.find(({ label }) => label === "Edit");
  assert.deepEqual(edit.submenu().map(({ label }) => label), ["Edit metadata", "Edit audio & lyrics", "Replace cover"]);
  await edit.submenu().find(({ label }) => label === "Edit audio & lyrics").action();
  assert.deepEqual(context.edited, ["one"]);
  edit.action();
  assert.deepEqual(context.menu.items.map(({ label }) => label), ["Edit metadata", "Edit audio & lyrics", "Replace cover"]);
  assert.deepEqual(context.menu.options, { fitViewport: true, phoneSheet: true, title: "Edit song" });
  assert.doesNotMatch(pane.innerHTML, /selection-bar|data-select=/);

  list.dispatch("click", rows[1], { ctrlKey: true });
  rightClick(list, rows[0]);
  assert.deepEqual(context.menu.items.map(({ label }) => label), [
    "Like 2 songs", "Add to playlist", "Remove 2 songs from this playlist",
    "Select all", "Clear selection", "Delete 2 songs from the library",
  ]);
  context.menu.items[0].action();
  assert.deepEqual(context.liked, [{ ids: ["one", "two"], liked: true }]);
  assert.doesNotMatch(pane.innerHTML, /selection-bar|data-select=/);

  rightClick(list, rows[2]);
  assert.equal(rows[0].classes.has("is-selected"), false);
  assert.equal(rows[2].classes.has("is-selected"), true);
  assert.equal(context.menu.items[0].label, "Like");
  assert.ok(context.menu.items.some(({ label }) => label === "Play"));

  list.dispatch("click", rows[0], { shiftKey: true });
  assert.ok(rows.every((row) => row.classes.has("is-selected")));
  rightClick(list, rows[1]);
  assert.equal(context.menu.items[0].label, "Like 3 songs");
  assert.doesNotMatch(pane.innerHTML, /selection-bar|data-select=/);
});

test("Android imported playlists offer bulk and individual pending downloads", () => {
  const { list, pane, rows, progress } = setup({ touch: true, pending: true });
  assert.match(pane.innerHTML, /data-download="playlist"/);
  assert.match(pane.innerHTML, /Download 1 song/);
  assert.match(pane.innerHTML, /id="detail-progress"/);
  list.dispatch("click", new FakeElement({ download: "playlist" }));
  assert.deepEqual(context.downloaded, [{ id: "playlist", entries: [] }]);

  rightClick(list, rows[3]);
  context.menu.items.find(({ label }) => label === "Download").action();
  assert.deepEqual(context.downloaded[1], { id: "playlist", entries: ["waiting"] });
  assert.equal(progress.innerHTML, "");
});

test("desktop imported playlists offer bulk retry for pending downloads", () => {
  const { list, pane } = setup({ pending: true });
  assert.match(pane.innerHTML, /data-download="playlist"/);
  assert.match(pane.innerHTML, /Download 1 song/);
  list.dispatch("click", new FakeElement({ download: "playlist" }));
  assert.deepEqual(context.downloaded, [{ id: "playlist", entries: [] }]);
});

test("playlist download progress explains songs already in the library", () => {
  const { progress } = setup({ pending: true });
  context.state.downloadPlaylistId = "playlist";
  context.state.downloadProgress = {
    phase: "downloading", done: 0, total: 7, message: "Starting...", failures: [],
  };
  context.render();
  assert.match(progress.innerHTML, /0 of 7 - Starting/);

  context.state.downloadProgress.message = "Downloading 5 of 7 songs. 2 already in your library.";
  context.render();
  assert.match(progress.innerHTML, /0 of 7 - Downloading 5 of 7 songs\. 2 already in your library\./);
});

for (const touch of [false, true]) {
  test(`${touch ? "touch" : "desktop"} selection offers Select all and Clear selection`, () => {
    const { list, pane, rows } = setup({ touch, kind: "generated" });
    rightClick(list, rows[0]);
    assert.ok(context.menu.items.find(({ label }) => label === "Edit").submenu()
      .some(({ label }) => label === "Edit audio & lyrics"));
    assert.deepEqual(context.menu.items.slice(-2).map(({ label }) => label), ["Share", "Delete song"]);
    assert.equal(context.menu.items.find(({ label }) => label === "Share").icon, undefined);
    assert.deepEqual(context.menu.options, { fitViewport: true, phoneSheet: true, wrap: true });
    context.menu.items.find(({ label }) => label === "Select all").action();
    assert.ok(rows.every((row) => row.classes.has("is-selected")));
    assert.doesNotMatch(pane.innerHTML, /selection-bar|data-select=/);

    rightClick(list, rows[0]);
    assert.equal(context.menu.items[0].label, "Like 3 songs");
    context.menu.items.find(({ label }) => label === "Clear selection").action();
    assert.ok(rows.every((row) => !row.classes.has("is-selected")));

    list.dispatch("click", rows[0]);
    list.dispatch("click", rows[0]);
    assert.deepEqual(context.played, [{ collectionId: "playlist", id: "one" }]);
  });
}

test("desktop and touch song menus share the desktop order", () => {
  const labels = (touch, scenario) => {
    const { list, rows } = setup({ touch, pending: scenario === "pending" });
    if (scenario === "current") {
      context.player.currentId = "one";
      context.player.order = ["one", "two"];
      context.player.cursor = 0;
    } else if (scenario === "multiple") {
      list.dispatch("click", rows[0]);
      list.dispatch("click", rows[1], { ctrlKey: true });
    } else if (scenario === "audiobook") {
      context.state.tracksById.get("one").path = "book.m4b";
      context.state.settings.audiobookChaptersEnabled = true;
    }
    rightClick(list, rows[scenario === "pending" ? 3 : 0]);
    return context.menu.items.map(({ label }) => label);
  };

  assert.deepEqual(labels(false, "single"), [
    "Like", "Play", "Add to playlist", "Edit",
    "Remove from this playlist", "Select all", "Clear selection", "Share", "Delete song",
  ]);
  for (const scenario of ["single", "current", "multiple", "pending", "audiobook"]) {
    assert.deepEqual(labels(true, scenario), labels(false, scenario), scenario);
    if (scenario !== "pending") assert.match(labels(false, scenario)[0], /^Like/);
  }
});

for (const touch of [false, true]) {
  test(`${touch ? "touch" : "desktop"} song menus play other songs but not the current song`, () => {
    const { list, rows } = setup({ touch });
    context.player.currentId = "one";
    context.player.order = ["one", "two"];
    context.player.cursor = 0;
    context.player.playing = true;

    rightClick(list, rows[0]);
    assert.equal(context.menu.items.some(({ label }) => label === "Play"), false);
    assert.ok(context.menu.items.some(({ label }) => label === "Like"));

    rightClick(list, rows[1]);
    context.menu.items.find(({ label }) => label === "Play").action();
    assert.deepEqual(context.played, [{ collectionId: "playlist", id: "two" }]);

    context.player.playing = false;
    rightClick(list, rows[0]);
    assert.equal(context.menu.items.some(({ label }) => label === "Play"), false);
  });
}

test("long pressing an unselected song never acts on a previous selection", async () => {
  const { list, rows } = setup({ touch: true });
  list.dispatch("click", rows[0]);
  rightClick(list, rows[1]);

  assert.equal(rows[0].classes.has("is-selected"), false);
  assert.equal(rows[1].classes.has("is-selected"), true);
  assert.equal(context.menu.items.length, 9);
  assert.ok(!context.menu.items.find(({ label }) => label === "Edit").submenu()
    .some(({ label }) => label === "Automix override"));
  assert.deepEqual(context.menu.options, { fitViewport: true, phoneSheet: true, wrap: true });

  context.state.settings.automix = { enabled: true };
  rightClick(list, rows[1]);
  assert.ok(context.menu.items.find(({ label }) => label === "Edit").submenu()
    .some(({ label }) => label === "Automix override"));

  context.menu.items.find(({ label }) => label === "Like").action();
  context.menu.items.find(({ label }) => label === "Remove from this playlist").action();
  context.menu.items.find(({ label }) => label === "Delete song").action();
  await Promise.resolve();
  assert.deepEqual(context.liked, [{ ids: ["two"], liked: true }]);
  assert.deepEqual(context.removed, [{ id: "playlist", ids: ["two"] }]);
  assert.deepEqual(context.deleted, [["two"]]);
  assert.match(context.confirmed[0].message, /"two"/);
});

test("long pressing a selected song keeps the whole touch selection", () => {
  const { list, rows } = setup({ touch: true });
  list.dispatch("click", rows[0]);
  list.dispatch("click", rows[1]);
  rightClick(list, rows[1]);
  context.menu.items.find(({ label }) => label === "Like 2 songs").action();
  assert.deepEqual(context.liked, [{ ids: ["one", "two"], liked: true }]);
});

test("off-screen selections persist until the collection changes", () => {
  const { list, rows } = setup();
  rightClick(list, rows[0]);
  list.dispatch("click", rows[1], { ctrlKey: true });
  list.querySelectorAll = (selector) => selector === "[data-track]" ? [rows[0]] : [];
  context.render();
  rightClick(list, rows[0]);
  assert.equal(context.menu.items[0].label, "Like 2 songs");

  const collection = context.state.collections[0];
  collection.entries = ["one", "three"];
  collection.trackIds = ["one", "three"];
  context.state.collectionsRevision += 1;
  context.render();
  rightClick(list, rows[0]);
  assert.equal(context.menu.items[0].label, "Like");
  assert.ok(context.menu.items.some(({ label }) => label === "Play"));
});

test("playlist detail rename focuses its visible editor and saves or cancels", () => {
  const { list, pane, renameInput } = setup({ touch: true });
  const menu = new FakeElement({ menu: "playlist" });
  list.dispatch("click", menu);
  context.menu.items.find(({ label }) => label === "Rename").action();
  assert.match(pane.innerHTML, /class="search detail-rename"/);
  assert.equal(renameInput.focused, true);
  assert.equal(renameInput.selected, true);
  renameInput.value = "  Renamed  ";
  list.dispatch("keydown", renameInput, { key: "Enter" });
  assert.deepEqual(context.renamed, [{ id: "playlist", name: "Renamed" }]);
  assert.doesNotMatch(pane.innerHTML, /class="search detail-rename"/);

  list.dispatch("click", menu);
  context.menu.items.find(({ label }) => label === "Rename").action();
  list.dispatch("keydown", renameInput, { key: "Escape" });
  assert.equal(context.renamed.length, 1);
  assert.doesNotMatch(pane.innerHTML, /class="search detail-rename"/);
});
