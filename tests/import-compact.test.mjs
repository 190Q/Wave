import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const mocks = {
  "@tauri-apps/plugin-opener": `
    export const openUrl = async (url) => {
      globalThis.__importTest.actions.push(["open-url", url]);
      if (globalThis.__importTest.openError) throw new Error("Browser unavailable");
    };
  `,
  "../lib/device": "export const device = () => globalThis.__importTest.device;",
  "../lib/format": "export const escapeHtml = (value) => value; export const formatTotalDuration = (ms) => `${Math.round(ms / 60000)} min`;",
  "../lib/search": "export const scoreItems = () => [];",
  "../lib/state": `
    const context = () => globalThis.__importTest;
    export const getState = () => context().state;
    export const importLogPath = async () => context().logPath ?? "";
    export const importFolder = (choose) => { context().actions.push("folder"); context().chooseFolder = choose; };
    export const importWaveList = (choose) => { context().actions.push("wavelist"); context().chooseWave = choose; };
    export const collectionById = () => undefined;
    export const fetchCovers = () => {}, fetchGenres = () => {}, fetchLyrics = () => {};
    export const fixTagsAndCovers = () => {};
    export const importPhoneFolder = () => { context().actions.push("phone-folder"); };
    export const importPhoneMusic = () => { context().actions.push("phone"); };
    export const importPickedFiles = () => { context().actions.push("files"); };
    export const importLink = async (url, duplicates) => {
      context().actions.push(["importLink", url, duplicates]);
      if (context().onImport) await context().onImport(url);
    };
    export const playlistImportActions = async (service, playlists) => context().checkPlaylistActions
      ? context().checkPlaylistActions(service, playlists)
      : playlists.map((playlist) => context().playlistActions?.[service]?.[playlist.id] ?? "download");
    export const planPlaylistRefresh = async (service, id, accountId) => {
      context().actions.push(accountId ? ["planPlaylistRefresh", service, id, accountId] : ["planPlaylistRefresh", service, id]);
      return context().loadRefreshPlan ? context().loadRefreshPlan(service, id) : context().refreshPlan ?? null;
    };
    export const applyPlaylistRefresh = async (token) => { context().actions.push(["applyPlaylistRefresh", token]); };
    export const openImportLog = () => { context().actions.push("log"); }, openSpotifyConfig = () => {};
    export const planLink = async (url) => { context().actions.push(["planLink", url]); return context().plan ?? { duplicates: 0 }; };
    export const refreshDeezerStatus = () => {};
    export const refreshSpotifyStatus = () => { context().actions.push("spotify-check"); }, refreshYoutubeStatus = () => {};
    export const refreshTidalStatus = () => { context().actions.push("tidal-check"); };
    export const refreshTidalAuthStatus = () => {};
    export const loadTidalAccount = async () => {
      context().actions.push("tidal-account");
      if (context().tidalAccountError) throw new Error(context().tidalAccountError);
      return context().loadTidalAccount ? context().loadTidalAccount() : context().tidalAccount;
    };
    export const startTidalAuth = async () => {
      context().actions.push("tidal-auth-start");
      if (context().startError) throw new Error(context().startError);
      return "https://example.com/authorise";
    };
    export const finishTidalAuth = async (redirect) => {
      context().actions.push(["tidal-auth-finish", redirect]);
      if (context().finishError) throw new Error(context().finishError);
      context().state.tidalAuth = context().finishResult ?? true;
      context().subscribers.forEach((handler) => handler());
      return context().state.tidalAuth;
    };
    export const signOutTidal = async () => {
      context().actions.push("tidal-auth-sign-out");
      if (context().signOutError) throw new Error(context().signOutError);
      context().state.tidalAuth = false;
      context().subscribers.forEach((handler) => handler());
    };
    export const loadImportCredentials = (service) => context().loadCredentials
      ? context().loadCredentials(service)
      : Promise.resolve(context().credentials?.[service] ?? { clientId: "", clientSecret: "", countryCode: "" });
    export const loadCachedSpotifyAccount = async () => context().cachedAccount ?? null;
    export const loadSpotifyAccount = async (connect) => {
      context().actions.push(["spotify-account", connect]);
      if (context().accountError) throw new Error(context().accountError);
      const revision = context().cacheRevision ?? 0;
      const account = context().loadAccount ? await context().loadAccount(connect)
        : connect ? context().connectedAccount : context().account ?? null;
      if (account && revision === (context().cacheRevision ?? 0)) context().cachedAccount = account;
      return account;
    };
    export const connectSpotify = async () => {
      context().actions.push("spotify-connect");
      const connected = context().connectAccount ? await context().connectAccount() : true;
      if (connected) context().account = context().connectedAccount;
      return connected;
    };
    export const cancelSpotifySignIn = async () => { context().actions.push("spotify-cancel"); };
    export const signOutSpotify = async () => {
      context().actions.push("spotify-sign-out");
      context().cacheRevision = (context().cacheRevision ?? 0) + 1;
      context().cachedAccount = null;
    };
    export const saveImportCredentials = async (...args) => {
      context().actions.push(["save-credentials", ...args]);
      if (context().saveError) throw new Error(context().saveError);
      if (context().saveCredentials) await context().saveCredentials();
      const [service, clientId, clientSecret, countryCode] = args;
      context().credentials ??= {};
      context().credentials[service] = { clientId, clientSecret, countryCode: countryCode ?? "" };
    };
    export const jobRunning = (progress) => !!progress && progress.phase !== "done" && progress.phase !== "failed";
    export const serviceOf = () => context().service ?? "youtube";
    export const setNotice = (notice) => { context().notice = notice; }, subscribe = (handler) => { context().subscribers.push(handler); };
    export const updateSettings = async (patch) => {
      context().actions.push(["settings", patch]);
      if (context().saveQuality) return context().saveQuality(patch);
      Object.assign(context().state.settings, patch);
      context().subscribers.forEach((handler) => handler());
      return true;
    };
  `,
  "./highlight": "export const highlightHtml = (value) => value;",
  "./icons": "export const fillIcons = () => {};",
  "./modal-navigation": `
    export const onHorizontalSwipe = (root, handler, enabled) => {
      globalThis.__importTest.swipe = (direction) => { if (enabled()) handler(direction); };
      return () => {};
    };
    export const animateNavigation = () => {};
  `,
  "./picker": "export const placePicker = () => {}; export const windowFrame = () => {};",
  "./selector": `
    export const createSelector = () => {
      let owner = null;
      return {
        open(trigger, selected, choices, choose) {
          owner = trigger;
          globalThis.__importTest.chooseBitrate = (value) => { owner = null; choose(value); };
        },
        close() { owner = null; },
        get owner() { return owner; },
      };
    };
  `,
  "./path-links": "export const pathLinkHtml = (path) => `<button>${path}</button>`;",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "import-compact-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (source === "./overlay-coordinator" && importer && /[\\/]src[\\/]ui[\\/]drop\.ts$/.test(importer)) {
        return;
      }
      if (importer && /[\\/]src[\\/]ui[\\/](modal-import|drop)\.ts$/.test(importer) && source in mocks) {
        return `\0import-compact-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0import-compact-test:")) return mocks[id.slice("\0import-compact-test:".length)];
    },
  }],
});

after(() => vite.close());

class Events {
  listeners = new Map();
  addEventListener(type, handler) {
    const handlers = this.listeners.get(type) ?? new Set();
    handlers.add(handler);
    this.listeners.set(type, handlers);
  }
  removeEventListener(type, handler) { this.listeners.get(type)?.delete(handler); }
  dispatch(type, event = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler({ type, ...event });
  }
}

function accountContent() {
  const content = new Element();
  const status = new Element();
  const refreshing = new Element();
  const controls = Object.fromEntries(["refresh", "connect", "cancel", "sign-out"].map((action) => [action, new Element()]));
  content.querySelector = (selector) => selector === "[data-spotify-account-status]" ? status
    : selector === "[data-spotify-account-refreshing]" ? refreshing
    : controls[selector.match(/spotify-account-(refresh|connect|cancel|sign-out)/)?.[1]] ?? null;
  return { content, status, refreshing, controls };
}

class Element extends Events {
  constructor() {
    super();
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force = !classes.has(name)) => {
        if (force) classes.add(name);
        else classes.delete(name);
        return force;
      },
    };
    this.style = { setProperty() {} };
    this.innerHTML = "";
    this.offsetWidth = 100;
  }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
  contains(node) { return node === this; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() {
    return { left: 20, right: 120, top: 20, bottom: 60, width: 100, height: 40 };
  }
}

function setup(device, height, collections = [{ id: "library", name: "Library" }]) {
  const context = {
    device,
    actions: [],
    subscribers: [],
    state: {
      collections, playlists: [], recentImports: [], settings: { searchAlgorithm: "substring", showAutomaticCollections: true },
      tidalAuth: false, tidalAuthChecking: false, tidalAuthError: null,
    },
  };
  globalThis.__importTest = context;
  const ids = [
    "import-dialog", "import-open", "import-close", "import-body", "import-toggle", "import-drop-list",
    "confirm-dialog", "confirm-title", "confirm-message", "confirm-cancel", "confirm-accept",
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, new Element()]));
  const dialog = elements["import-dialog"];
  for (const modal of [dialog, elements["confirm-dialog"]]) {
    modal.open = false;
    modal.showModal = () => { modal.open = true; };
    modal.close = () => { modal.open = false; };
  }
  globalThis.document = Object.assign(new Events(), {
    documentElement: new Element(),
    getElementById: (id) => elements[id] ?? null,
  });
  globalThis.window = Object.assign(new Events(), { innerHeight: height, setTimeout, clearTimeout });
  globalThis.getComputedStyle = () => ({ fontSize: "16px", paddingLeft: "0px" });
  mountConfirm();
  return { context, elements, dialog };
}

function actions(html) {
  return [...html.matchAll(/data-import="([^"]+)"/g)].map((match) => match[1]);
}

function clickImport(elements, action) {
  elements["import-body"].dispatch("click", {
    target: { closest: (selector) => selector === "[data-import]" ? { dataset: { import: action } } : null },
  });
}

const { mountImportDialog } = await vite.ssrLoadModule("/src/ui/modal-import.ts");
const { mountConfirm } = await vite.ssrLoadModule("/src/ui/popup-confirm.ts");
const { claimOverlay, releaseOverlay } = await vite.ssrLoadModule("/src/ui/overlay-coordinator.ts");

test("credential forms survive status updates, save and report errors", async () => {
  for (const service of ["spotify", "tidal"]) {
    const { context, elements } = setup("android", 800);
    context.credentials = { [service]: { clientId: "client-id", clientSecret: "client-secret", countryCode: "GB" } };
    const guide = { innerHTML: "" };
    const id = { value: "", disabled: false };
    const secret = { value: "", disabled: false };
    const country = { value: "", disabled: false };
    const result = { textContent: "" };
    const button = { disabled: false };
    elements["import-body"].querySelector = (selector) => ({
      [`#import-setup-${service}`]: guide,
      "#import-client-id": id,
      "#import-client-secret": secret,
      "#import-country-code": service === "tidal" ? country : null,
      "[data-setup-result]": result,
      '[data-import="save-setup"]': button,
    })[selector] ?? null;
    mountImportDialog();
    elements["import-open"].dispatch("click");
    clickImport(elements, `setup-${service}`);
    assert.equal(id.disabled, true);
    await Promise.resolve();
    assert.equal(id.disabled, false);
    assert.equal(id.value, "client-id");
    assert.equal(secret.value, "client-secret");
    if (service === "tidal") assert.equal(country.value, "GB");
    assert.match(guide.innerHTML, /type="password"/);
    assert.match(guide.innerHTML, /class="import-secret-toggle"/);
    assert.match(guide.innerHTML, /class="eye-slash"/);
    assert.doesNotMatch(guide.innerHTML, /data-import="config"/);
    const original = guide.innerHTML;
    context.subscribers.forEach((handler) => handler());
    assert.equal(guide.innerHTML, original);
    assert.equal(secret.value, "client-secret");

    context.saveError = "Unable to save";
    clickImport(elements, "save-setup");
    await Promise.resolve();
    assert.match(result.textContent, /Unable to save/);
    assert.equal(secret.value, "client-secret");

    context.saveError = null;
    clickImport(elements, "save-setup");
    await Promise.resolve();
    assert.equal(id.value, "client-id");
    assert.equal(secret.value, "client-secret");
    assert.match(result.textContent, /Credentials saved/);
    assert.deepEqual(context.actions.at(-1), [
      "save-credentials", service, "client-id", "client-secret", service === "tidal" ? "GB" : null,
    ]);
  }
});

test("Android offers Spotify account sign-in without automatically fetching", async () => {
  const { context, elements } = setup("android", 800);
  const nav = elements["import-nav"] = new Element();
  const content = { innerHTML: "" };
  elements["import-body"].querySelector = (selector) => selector === "#spotify-account-content" ? content : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "spotify-account" } }) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /aria-label="Connect Spotify"/);
  assert.match(content.innerHTML, /aria-label="Load playlists"/);
  assert.equal(context.actions.some((action) => Array.isArray(action) && action[0] === "spotify-account"), false);
});

test("late credential loads cannot fill a different service's form", async () => {
  const { context, elements } = setup("desktop", 800);
  const requests = {};
  context.loadCredentials = (service) => new Promise((resolve) => { requests[service] = resolve; });
  const guides = { spotify: { innerHTML: "" }, tidal: { innerHTML: "" } };
  const id = { value: "", disabled: false };
  const secret = { value: "", disabled: false };
  const result = { textContent: "" };
  const button = { disabled: false };
  elements["import-body"].querySelector = (selector) => ({
    "#import-setup-spotify": guides.spotify,
    "#import-setup-tidal": guides.tidal,
    "#import-client-id": id,
    "#import-client-secret": secret,
    "[data-setup-result]": result,
    '[data-import="save-setup"]': button,
  })[selector] ?? null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  clickImport(elements, "setup-spotify");
  clickImport(elements, "setup-tidal");
  requests.spotify({ clientId: "spotify-id", clientSecret: "spotify-secret", countryCode: "" });
  await Promise.resolve();
  assert.equal(id.value, "");
  requests.tidal({ clientId: "tidal-id", clientSecret: "tidal-secret", countryCode: "" });
  await Promise.resolve();
  assert.equal(id.value, "tidal-id");
  assert.equal(secret.value, "tidal-secret");
});

test("checking saves edited credentials and leaves unchanged credentials alone", async () => {
  for (const service of ["spotify", "tidal"]) {
    const { context, elements } = setup("android", 800);
    const guide = { innerHTML: "" };
    const id = { value: "", disabled: false };
    const secret = { value: "", disabled: false };
    const country = { value: "", disabled: false };
    const result = { textContent: "" };
    const status = { textContent: "" };
    const button = { disabled: false };
    const check = { disabled: false };
    elements["import-body"].querySelector = (selector) => ({
      [`#import-setup-${service}`]: guide,
      "#import-client-id": id,
      "#import-client-secret": secret,
      "#import-country-code": service === "tidal" ? country : null,
      "[data-setup-result]": result,
      "[data-setup-status]": status,
      '[data-import="save-setup"]': button,
      '[data-import="recheck-setup"]': check,
    })[selector] ?? null;
    mountImportDialog();
    elements["import-open"].dispatch("click");
    clickImport(elements, `setup-${service}`);
    assert.equal(check.disabled, true);
    await Promise.resolve();
    assert.equal(check.disabled, false);

    id.value = "new-id";
    clickImport(elements, "recheck-setup");
    assert.match(result.textContent, /Enter both/);
    assert.deepEqual(context.actions, [`${service}-check`]);

    secret.value = "new-secret";
    if (service === "tidal") country.value = "GB";
    context.saveError = "Unable to save";
    clickImport(elements, "recheck-setup");
    await Promise.resolve();
    assert.match(result.textContent, /Unable to save/);
    assert.equal(secret.value, "new-secret");

    context.saveError = null;
    let finishSave;
    context.saveCredentials = () => new Promise((resolve) => { finishSave = resolve; });
    clickImport(elements, "recheck-setup");
    assert.equal(check.disabled, true);
    clickImport(elements, "recheck-setup");
    assert.equal(context.actions.filter((action) => Array.isArray(action)).length, 2);
    finishSave();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(result.textContent, "Credentials saved.");
    assert.equal(check.disabled, false);

    clickImport(elements, "recheck-setup");
    assert.equal(context.actions.at(-1), `${service}-check`);
    assert.equal(context.actions.filter((action) => Array.isArray(action)).length, 2);

    context.state[`${service}Checking`] = true;
    context.state[service] = { message: "Old status" };
    context.subscribers.forEach((handler) => handler());
    assert.equal(status.textContent, "Checking the setup...");
    context.state[`${service}Checking`] = false;
    context.state[service] = { message: "Credentials refused" };
    context.subscribers.forEach((handler) => handler());
    assert.equal(status.textContent, "Credentials refused");
  }
});

test("Wave playlist import offers a playlist or songs only", async () => {
  const { context, elements } = setup("desktop", 350);
  mountImportDialog();
  elements["import-open"].dispatch("click");
  elements["import-drop-list"].dispatch("click", {
    target: { closest: () => ({ dataset: { import: "wavelist" } }) },
  });
  const answer = context.chooseWave();
  assert.equal(elements["confirm-accept"].textContent, "As a playlist");
  assert.equal(elements["confirm-cancel"].textContent, "Songs only");
  elements["confirm-cancel"].dispatch("click");
  assert.equal(await answer, false);
});

test("desktop compact import shows local actions and a link panel", () => {
  for (const action of ["folder", "files", "wavelist"]) {
    const { context, elements, dialog } = setup("desktop", 350);
    mountImportDialog();
    elements["import-open"].dispatch("click");
    assert.equal(dialog.open, false);
    assert.equal(elements["import-toggle"].classList.contains("is-open"), true);
    assert.deepEqual(actions(elements["import-drop-list"].innerHTML), ["folder", "files", "wavelist", "link-panel", "all-imports"]);
    elements["import-drop-list"].dispatch("click", {
      target: { closest: () => ({ dataset: { import: action } }) },
    });
    assert.equal(elements["import-toggle"].classList.contains("is-open"), false);
    assert.equal(dialog.open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
    assert.deepEqual(context.actions, [action]);
  }
});

test("desktop import places file selection beside folders and the log in recent imports", async () => {
  const { context, elements } = setup("desktop", 800);
  context.logPath = "D:\\Wave\\import.log";
  context.state.recentImports = [{ source: "files", name: "Picked files", detail: "2 songs" }];
  const history = { innerHTML: "" };
  const hint = { innerHTML: "" };
  elements["import-body"].querySelector = (selector) =>
    selector === "#import-history" ? history : selector === "#import-log-hint" ? hint : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  await Promise.resolve();

  const sections = elements["import-body"].innerHTML.match(/<section class="import-section">[\s\S]*?<\/section>/g);
  const local = sections.find((section) => section.includes("Local import"));
  const recent = sections.find((section) => section.includes("Recent imports"));
  assert.deepEqual(actions(local), ["folder", "files", "wavelist"]);
  assert.match(local, /Wave playlist to search YouTube for missing songs/);
  assert.doesNotMatch(local, /Spotify/);
  assert.deepEqual(actions(recent), ["log"]);
  assert.match(hint.innerHTML, /D:\\Wave\\import\.log/);
  assert.match(history.innerHTML, /import-history-source">Files<\/span>/);

  for (const action of ["log", "files"]) {
    elements["import-body"].dispatch("click", {
      target: { closest: (selector) => selector === "[data-import]" ? { dataset: { import: action } } : null },
    });
  }
  assert.deepEqual(context.actions, ["log", "files"]);
});

test("the full desktop import panel still offers all fetch sections", () => {
  const { elements, dialog } = setup("desktop", 800);
  mountImportDialog();
  elements["import-open"].dispatch("click");

  assert.equal(dialog.open, true);
  for (const action of ["lyrics", "covers", "genres"]) {
    assert.ok(actions(elements["import-body"].innerHTML).includes(action));
  }
  assert.doesNotMatch(elements["import-body"].innerHTML, /playlists import up to 500 videos/i);
  assert.match(elements["import-body"].innerHTML, /YouTube mixes import up to 50 videos/);
  assert.match(elements["import-body"].innerHTML, /Public Spotify links need no sign-in or developer credentials/);
});

test("phone back navigation keeps link and credential fields mounted", async () => {
  const { context, elements, dialog } = setup("android", 800);
  const names = ["local", "link", "spotify-setup", "tools"];
  const panels = Object.fromEntries(names.map((name) => [name, { hidden: true }]));
  const nav = elements["import-nav"] = new Element();
  const back = elements["import-back"] = new Element();
  back.focus = () => {};
  elements["import-section-heading"] = new Element();
  const buttons = names.map((name) => Object.assign(new Element(), { dataset: { importTab: name } }));
  nav.querySelectorAll = (selector) => selector === "[data-import-tab]" ? buttons : [];
  const select = (name) => nav.dispatch("click", {
    target: { closest: () => buttons.find((button) => button.dataset.importTab === name) },
  });
  const body = elements["import-body"];
  const field = { value: "" };
  const guide = { innerHTML: "" };
  const id = { value: "", disabled: false };
  const secret = { value: "", disabled: false };
  const result = { textContent: "" };
  const button = { disabled: false };
  let markup = "";
  let renders = 0;
  Object.defineProperty(body, "innerHTML", {
    get: () => markup,
    set(value) {
      markup = value;
      renders += 1;
      field.value = "";
      secret.value = "";
    },
  });
  body.querySelector = (selector) => ({
    '[data-import-panel="local"]': panels.local,
    '[data-import-panel="link"]': panels.link,
    '[data-import-panel="spotify-setup"]': panels["spotify-setup"],
    '[data-import-panel="tools"]': panels.tools,
    "#import-link-url": field,
    "#import-setup-spotify": guide,
    "#import-client-id": id,
    "#import-client-secret": secret,
    "[data-setup-result]": result,
    '[data-import="save-setup"]': button,
  })[selector] ?? null;

  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.equal(dialog.classList.contains("is-detail"), false);
  select("local");
  assert.equal(panels.local.hidden, false);
  assert.equal(panels.link.hidden, true);
  body.scrollTop = 120;
  context.swipe("left");
  assert.equal(panels.local.hidden, false);
  context.swipe("right");
  assert.equal(dialog.classList.contains("is-detail"), false);
  select("link");
  field.value = "https://youtu.be/example";
  body.scrollTop = 83;
  clickImport(elements, "setup-spotify");
  await Promise.resolve();
  secret.value = "unsaved-secret";

  context.swipe("right");
  select("tools");
  assert.equal(panels.tools.hidden, false);
  context.swipe("right");
  select("link");
  assert.equal(panels.link.hidden, false);
  assert.equal(body.scrollTop, 83);
  assert.equal(field.value, "https://youtu.be/example");
  assert.equal(secret.value, "unsaved-secret");
  assert.equal(renders, 1);
  context.swipe("right");
  select("local");
  assert.equal(panels.local.hidden, false);
  assert.equal(body.scrollTop, 120);
});

test("compact link imports do not overwrite the full dialog's section or scroll", () => {
  const { elements } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const body = elements["import-body"];
  const panels = { local: { hidden: true }, "spotify-setup": { hidden: true } };
  body.querySelector = (selector) => {
    const match = /^\[data-import-panel="([^"]+)"\]$/.exec(selector);
    return match ? panels[match[1]] ?? null : null;
  };
  mountImportDialog();
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "spotify-setup" } }) } });
  body.scrollTop = 120;
  elements["import-close"].dispatch("click");

  window.innerHeight = 350;
  elements["import-open"].dispatch("click");
  elements["import-drop-list"].dispatch("click", {
    target: { closest: () => ({ dataset: { import: "link-panel" } }) },
  });
  body.scrollTop = 45;
  elements["import-close"].dispatch("click");

  window.innerHeight = 800;
  elements["import-open"].dispatch("click");
  assert.equal(panels["spotify-setup"].hidden, false);
  assert.equal(panels.local.hidden, true);
  assert.equal(body.scrollTop, 120);
});

test("Linux phone import dialog follows folder progress", () => {
  const { context, elements, dialog } = setup("linuxPhone", 800);
  const status = { textContent: "" };
  elements["import-body"].querySelector = (selector) => selector === "#import-folder-state" ? status : null;
  context.state.folderImport = "Importing 1 of 50: Book.m4b";
  mountImportDialog();
  elements["import-open"].dispatch("click");

  assert.equal(dialog.open, true);
  assert.match(elements["import-body"].innerHTML, /id="import-folder-state"/);
  const local = elements["import-body"].innerHTML.match(/<section class="import-section">[\s\S]*?<\/section>/)[0];
  assert.match(local, /Wave playlist to search YouTube for missing songs/);
  assert.doesNotMatch(local, /Spotify/);
  assert.equal(status.textContent, "Importing 1 of 50: Book.m4b");
  context.state.folderImport = "Importing 2 of 50: Book 2.m4b (50%)";
  context.subscribers.forEach((handler) => handler());
  assert.equal(status.textContent, "Importing 2 of 50: Book 2.m4b (50%)");
});

test("Spotify and Tidal setup are available without a link", () => {
  const { context, elements } = setup("desktop", 800);
  const status = { innerHTML: "" };
  const guides = { spotify: { innerHTML: "" }, tidal: { innerHTML: "" } };
  context.service = "spotify";
  context.state.spotify = null;
  elements["import-body"].querySelector = (selector) =>
    selector === "#import-link-state" ? status
      : selector === "#import-setup-spotify" ? guides.spotify
        : selector === "#import-setup-tidal" ? guides.tidal : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.match(elements["import-body"].innerHTML, /id="import-setup-spotify"/);
  assert.match(elements["import-body"].innerHTML, /id="import-setup-tidal"/);
  clickImport(elements, "setup-spotify");

  assert.match(guides.spotify.innerHTML, /do not require developer credentials/);
  assert.doesNotMatch(guides.spotify.innerHTML, /app owner to have Premium/);
  assert.match(guides.spotify.innerHTML, /Client ID and Client Secret/);
  assert.match(guides.spotify.innerHTML, /SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET/);
  clickImport(elements, "setup-tidal");
  assert.match(guides.tidal.innerHTML, /Tidal links require your own developer app/);
  assert.match(guides.tidal.innerHTML, /TIDAL_CLIENT_ID and TIDAL_CLIENT_SECRET/);
  assert.match(guides.tidal.innerHTML, /id="import-country-code"/);
  assert.deepEqual(context.actions, ["spotify-check", "tidal-check"]);
});

test("service setup replaces the controls in the link section on desktop and phone", () => {
  for (const device of ["desktop", "android"]) {
    const { elements } = setup(device, 800);
    elements["import-nav"] = new Element();
    mountImportDialog();
    elements["import-open"].dispatch("click");
    const html = elements["import-body"].innerHTML;
    const link = html.match(/data-import-panel="link"[\s\S]*?<\/section>/)[0];
    assert.doesNotMatch(link, /import-setup|tidal-auth|setup-spotify|setup-tidal|phone-spotify|phone-tidal/);
    assert.match(html, /data-import-panel="spotify-account"/);
    assert.match(html, /data-import-panel="tidal-account"/);
    assert.match(html, /data-import-panel="spotify-setup"/);
    assert.match(html, /data-import-panel="tidal-setup"/);
    assert.match(html, /data-tidal-auth-status/);
  }
});

test("Spotify account imports playlists and liked songs without developer setup", async () => {
  for (const device of ["desktop", "linuxPhone", "android"]) {
    const { context, elements } = setup(device, 800);
    const nav = elements["import-nav"] = new Element();
    const { content, status, controls } = accountContent();
    const progress = { innerHTML: "" };
    const setupPanel = { hidden: true };
    const accountPanel = { hidden: true };
    const body = elements["import-body"];
    body.querySelector = (selector) => ({
      "#spotify-account-content": content,
      "#spotify-account-progress": progress,
      '[data-import-panel="spotify-setup"]': setupPanel,
      '[data-import-panel="spotify-account"]': accountPanel,
    })[selector] ?? null;
    const select = (tab) => nav.dispatch("click", {
      target: { closest: () => ({ dataset: { importTab: tab } }) },
    });
    context.state.spotify = { configured: false, accepted: false };
    context.connectedAccount = {
      id: "listener", name: "Listener", avatarUrl: "https://example.com/avatar.jpg",
      likedSongs: { tracks: 3, durationMs: 600000 },
      playlists: [{ id: "abc123", name: "Favourites", owner: "Listener", tracks: 2, durationMs: 420000 }],
    };
    context.plan = { name: "Favourites", total: 2, duplicates: 1, examples: ["Song"] };
    mountImportDialog();
    elements["import-open"].dispatch("click");
    select("spotify-account");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /Connect your Spotify account/);
    assert.doesNotMatch(content.innerHTML, /class="pill/);
    assert.ok(!context.actions.some((action) => Array.isArray(action) && action[0] === "spotify-account"));
    clickImport(elements, "spotify-account-connect");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /Listener/);
    assert.match(content.innerHTML, /Account: listener · 1 playlist/);
    assert.match(content.innerHTML, /Favourites/);
    assert.match(content.innerHTML, /Liked Songs/);
    assert.match(content.innerHTML, /Liked Songs<\/span><span class="import-row-hint">3 songs · 10 min/);
    assert.match(content.innerHTML, /2 songs · 7 min/);
    assert.match(content.innerHTML, /src="https:\/\/example\.com\/avatar\.jpg"/);
    assert.match(content.innerHTML, /aria-label="Refresh playlists"/);
    assert.match(content.innerHTML, /aria-label="Download Favourites"/);
    assert.match(content.innerHTML, /<svg/);
    assert.doesNotMatch(content.innerHTML, /class="pill/);

    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-spotify-playlist]"
        ? { dataset: { spotifyPlaylist: "abc123" }, disabled: false } : null },
    });
    await Promise.resolve();
    assert.equal(elements["confirm-dialog"].open, false);
    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-playlist-action]"
        ? { dataset: { playlistAction: "spotify", playlistId: "abc123" }, disabled: false } : null },
    });
    await Promise.resolve();
    assert.equal(elements["confirm-dialog"].open, true);
    elements["confirm-accept"].dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 230));
    assert.deepEqual(context.actions.slice(-2), [
      ["planLink", "https://open.spotify.com/playlist/abc123"],
      ["importLink", "https://open.spotify.com/playlist/abc123", true],
    ]);
    context.plan = { name: "Liked Songs", total: 2, duplicates: 1, examples: ["Song"] };
    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-spotify-liked]" ? { disabled: false } : null },
    });
    await Promise.resolve();
    assert.equal(elements["confirm-dialog"].open, false);
    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-playlist-action]"
        ? { dataset: { playlistAction: "spotify", playlistId: "liked-songs" }, disabled: false } : null },
    });
    await Promise.resolve();
    assert.equal(elements["confirm-dialog"].open, true);
    elements["confirm-cancel"].dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 230));
    assert.deepEqual(context.actions.slice(-2), [
      ["planLink", "spotify:collection:tracks"],
      ["importLink", "spotify:collection:tracks", false],
    ]);
    context.state.importing = {
      phase: "downloading", done: 1, total: 2, label: "Song",
      message: "Downloading songs.", failures: [], reused: 0, startedAt: Date.now(),
    };
    context.subscribers.forEach((handler) => handler());
    assert.match(progress.innerHTML, /1 of 2 - Song/);
    context.accountError = "Spotify is unavailable.";
    clickImport(elements, "spotify-account-refresh");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(status.textContent, /Spotify is unavailable/);
    assert.match(content.innerHTML, /Favourites/);
    assert.equal(controls.connect.hidden, false);
    context.accountError = null;
    clickImport(elements, "spotify-account-connect");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /Favourites/);
    clickImport(elements, "spotify-account-sign-out");
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /Connect your Spotify account/);
    assert.ok(context.actions.includes("spotify-sign-out"));
  }
});

test("Spotify shows playlist fetching after sign-in and skips it when cancelled", async () => {
  const { context, elements } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const { content } = accountContent();
  elements["import-body"].querySelector = (selector) => selector === "#spotify-account-content" ? content : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "spotify-account" } }) } });
  await new Promise((resolve) => setImmediate(resolve));

  let finishSignIn;
  let finishLoading;
  context.connectAccount = () => new Promise((resolve) => { finishSignIn = resolve; });
  context.loadAccount = () => new Promise((resolve) => { finishLoading = resolve; });
  clickImport(elements, "spotify-account-connect");
  assert.match(content.innerHTML, /Sign in in the Spotify window/);
  assert.match(content.innerHTML, /Cancel sign-in/);
  finishSignIn(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /Fetching your Spotify account and playlists/);
  assert.doesNotMatch(content.innerHTML, /Cancel sign-in/);
  assert.deepEqual(context.actions.at(-1), ["spotify-account", false]);
  finishLoading({ id: "listener", name: "Listener", playlists: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /Listener/);
  assert.match(content.innerHTML, /Liked Songs/);

  clickImport(elements, "spotify-account-connect");
  clickImport(elements, "spotify-account-cancel");
  const requests = context.actions.filter((action) => Array.isArray(action) && action[0] === "spotify-account").length;
  finishSignIn(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.actions.filter((action) => Array.isArray(action) && action[0] === "spotify-account").length, requests);
});

test("an existing Spotify sign-in can load playlists without reconnecting", async () => {
  const { context, elements } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const { content } = accountContent();
  elements["import-body"].querySelector = (selector) => selector === "#spotify-account-content" ? content : null;
  context.account = { id: "listener", name: "Listener", playlists: [] };
  mountImportDialog();
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "spotify-account" } }) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /aria-label="Load playlists"/);
  assert.equal(context.actions.filter((action) => Array.isArray(action) && action[0] === "spotify-account").length, 0);
  clickImport(elements, "spotify-account-refresh");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /Listener/);
  assert.ok(!context.actions.includes("spotify-connect"));
});

test("Spotify keeps saved playlists visible until a manual refresh completes or fails", async () => {
  const { context, elements } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const { content, status, refreshing, controls } = accountContent();
  elements["import-body"].querySelector = (selector) => selector === "#spotify-account-content" ? content : null;
  const select = (tab) => nav.dispatch("click", {
    target: { closest: () => ({ dataset: { importTab: tab } }) },
  });
  context.cachedAccount = {
    id: "listener", name: "Listener",
    playlists: [{ id: "old", name: "Saved playlist", owner: "Listener", tracks: 1 }],
  };
  mountImportDialog();
  await new Promise((resolve) => setImmediate(resolve));
  elements["import-open"].dispatch("click");
  select("spotify-account");
  assert.match(content.innerHTML, /Saved playlist/);
  assert.match(content.innerHTML, /Liked Songs<\/span><span class="import-row-hint">Song count unavailable · Duration unavailable/);
  assert.match(content.innerHTML, /1 song · Duration unavailable/);
  select("local");
  select("spotify-account");
  assert.equal(context.actions.filter((action) => Array.isArray(action) && action[0] === "spotify-account").length, 0);

  let finishRefresh;
  context.loadAccount = () => new Promise((resolve) => { finishRefresh = resolve; });
  const oldMarkup = content.innerHTML;
  clickImport(elements, "spotify-account-refresh");
  assert.equal(content.innerHTML, oldMarkup);
  assert.equal(status.textContent, "");
  assert.equal(refreshing.hidden, false);
  assert.equal(controls.refresh.disabled, true);
  clickImport(elements, "spotify-account-refresh");
  assert.equal(context.actions.filter((action) => Array.isArray(action) && action[0] === "spotify-account").length, 1);
  elements["import-close"].dispatch("click");
  finishRefresh({ id: "listener", name: "Listener", likedSongs: { tracks: 1, durationMs: null }, playlists: [
    { id: "new", name: "Updated playlist", owner: "Listener", tracks: 2 },
  ] });
  await new Promise((resolve) => setImmediate(resolve));
  elements["import-open"].dispatch("click");
  select("spotify-account");
  assert.match(content.innerHTML, /Updated playlist/);
  assert.match(content.innerHTML, /Liked Songs<\/span><span class="import-row-hint">1 song · Duration unavailable/);
  assert.equal(refreshing.hidden, true);
  assert.equal(context.cachedAccount.playlists[0].name, "Updated playlist");
  assert.equal(context.actions.filter((action) => Array.isArray(action) && action[0] === "spotify-account").length, 1);

  context.accountError = "Offline";
  clickImport(elements, "spotify-account-refresh");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /Updated playlist/);
  assert.match(status.textContent, /Offline/);
  assert.equal(refreshing.hidden, true);
  context.accountError = null;
  clickImport(elements, "spotify-account-refresh");
  clickImport(elements, "spotify-account-sign-out");
  await new Promise((resolve) => setImmediate(resolve));
  finishRefresh({ id: "listener", name: "Listener", playlists: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /Connect your Spotify account/);
  assert.equal(context.cachedAccount, null);
});

test("pasting a Tidal link repaints its status independently of setup", () => {
  const { context, elements } = setup("desktop", 800);
  const status = { innerHTML: "" };
  globalThis.HTMLInputElement = class extends Element {};
  const field = new HTMLInputElement();
  field.id = "import-link-url";
  field.value = "";
  context.service = "spotify";
  context.state.spotify = null;
  context.state.tidal = null;
  elements["import-body"].querySelector = (selector) =>
    selector === "#import-link-state" ? status : selector === "#import-link-url" ? field : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.match(status.innerHTML, /Spotify: Download tools have not been checked/);
  assert.match(status.innerHTML, /Tidal: Developer credentials have not been checked/);

  field.value = "https://tidal.com/browse/playlist/example";
  context.service = "tidal";
  elements["import-body"].dispatch("input", { target: field });
  assert.match(status.innerHTML, /Tidal: Developer credentials have not been checked/);
  assert.doesNotMatch(status.innerHTML, /Spotify: Download tools have not been checked/);
  clickImport(elements, "recheck");
  assert.deepEqual(context.actions, ["tidal-check"]);
});

test("Tidal quality is shown only for Tidal links and saved before importing", async () => {
  for (const device of ["desktop", "android"]) {
    const { context, elements } = setup(device, 800);
    globalThis.HTMLInputElement = class extends Element {};
    const field = new HTMLInputElement();
    field.id = "import-link-url";
    field.value = "https://youtu.be/example";
    const options = Object.fromEntries(["low", "high", "max"].map((value) => {
      const radio = new HTMLInputElement();
      Object.assign(radio, { name: "tidal-quality", value, checked: false });
      return [value, radio];
    }));
    const bitrate = new Element();
    const bitrateLabel = { textContent: "" };
    bitrate.querySelector = (selector) => selector === ".selector-label" ? bitrateLabel : null;
    bitrate.closest = (selector) => selector === "#tidal-quality-bitrate" ? bitrate : null;
    const quality = {
      hidden: true,
      querySelector: (selector) => selector === "#tidal-quality-bitrate" ? bitrate
        : options[selector.match(/input\[value="(\w+)"\]/)?.[1]] ?? null,
    };
    elements["import-body"].querySelector = (selector) => {
      if (selector === "#import-link-url") return field;
      if (selector === "[data-tidal-quality]") return quality;
      if (selector === 'input[name="tidal-quality"][value="low"]') return options.low;
      if (selector === 'input[name="tidal-quality"]:checked') return Object.values(options).find((item) => item.checked);
      return null;
    };
    mountImportDialog();
    elements["import-open"].dispatch("click");
    assert.equal(quality.hidden, true);
    assert.match(elements["import-body"].innerHTML, /16-bit, 44\.1 kHz/);

    context.service = "tidal";
    field.value = "https://tidal.com/browse/track/123";
    elements["import-body"].dispatch("input", { target: field });
    assert.equal(quality.hidden, false);
    assert.equal(options.max.checked, true);

    const finishSaves = [];
    context.saveQuality = (patch) => new Promise((resolve) => {
      finishSaves.push(() => {
        Object.assign(context.state.settings, patch);
        resolve(true);
      });
    });
    options.max.checked = false;
    options.low.checked = true;
    elements["import-body"].dispatch("click", { target: bitrate });
    context.chooseBitrate("96");
    clickImport(elements, "link");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(context.actions.at(-1), ["settings", { tidalQuality: "low96" }]);
    assert.equal(context.actions.some((action) => Array.isArray(action) && action[0] === "planLink"), false);

    elements["import-body"].dispatch("click", { target: bitrate });
    context.chooseBitrate("320");
    finishSaves[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.actions.some((action) => Array.isArray(action) && action[0] === "planLink"), false);

    finishSaves[1]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(context.actions.slice(-2), [
      ["planLink", field.value], ["importLink", field.value, false],
    ]);
    assert.equal(options.low.checked, true);
    assert.equal(bitrateLabel.textContent, "320 kbps");
  }
});

test("an empty link shows both service statuses and keeps import progress separate", () => {
  const { context, elements } = setup("android", 800);
  const status = { innerHTML: "" };
  context.state.spotify = { configured: true, accepted: true, message: "Spotify is set up." };
  context.state.tidal = { configured: true, accepted: true, message: "Tidal credentials are configured." };
  context.state.tidalAuth = true;
  elements["import-body"].querySelector = (selector) => selector === "#import-link-state" ? status : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.match(status.innerHTML, /Public Spotify links do not require sign-in/);
  assert.match(status.innerHTML, /Tidal developer credentials accepted/);
  assert.equal((status.innerHTML.match(/import-dot is-ok/g) ?? []).length, 2);

  context.state.tidalAuth = null;
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /subscriber status is not known/);
  assert.equal((status.innerHTML.match(/import-dot is-ok/g) ?? []).length, 1);

  context.state.tidalAuth = false;
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /Tidal subscriber sign-in is needed for audio/);
  assert.equal((status.innerHTML.match(/import-dot is-ok/g) ?? []).length, 1);
  assert.equal((status.innerHTML.match(/import-dot is-warn/g) ?? []).length, 1);

  context.state.tidalAuth = true;
  context.state.tidal = { configured: true, accepted: false, message: "Tidal refused the credentials." };
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /Tidal refused the credentials/);
  assert.equal((status.innerHTML.match(/import-dot is-warn/g) ?? []).length, 1);

  context.state.tidal = { configured: false, message: "Credentials are missing." };
  context.state.importing = {
    phase: "failed", done: 0, total: 0, label: "", message: "Import failed.", failures: [], reused: 0, startedAt: Date.now(),
  };
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /Public Spotify links do not require sign-in/);
  assert.match(status.innerHTML, /Tidal: Credentials are missing/);
  assert.equal((status.innerHTML.match(/Import failed/g) ?? []).length, 1);

  context.state.importing.phase = "resolving";
  context.subscribers.forEach((handler) => handler());
  assert.doesNotMatch(status.innerHTML, /Public Spotify links do not require sign-in|Tidal: Credentials are missing/);
  assert.equal((status.innerHTML.match(/Import failed/g) ?? []).length, 1);
});

test("Tidal subscriber sign-in accepts the redirect and handles failures and sign-out", async () => {
  const { context, elements } = setup("desktop", 800);
  const status = { textContent: "" };
  const dot = { className: "" };
  const start = { hidden: false, disabled: false, textContent: "" };
  const signOut = { hidden: true, disabled: false };
  const check = { disabled: false };
  const form = { hidden: true };
  const authUrl = { value: "" };
  const redirect = { value: "" };
  const finish = { disabled: false };
  const result = { textContent: "" };
  elements["import-body"].querySelector = (selector) => ({
    "[data-tidal-auth-status]": status,
    "[data-tidal-auth-dot]": dot,
    '[data-import="tidal-auth-start"]': start,
    '[data-import="tidal-auth-sign-out"]': signOut,
    '[data-import="tidal-auth-check"]': check,
    "[data-tidal-auth-form]": form,
    "#tidal-auth-url": authUrl,
    "#tidal-auth-redirect": redirect,
    '[data-import="tidal-auth-finish"]': finish,
    "[data-tidal-auth-result]": result,
  })[selector] ?? null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.match(status.textContent, /not signed in/);

  context.openError = true;
  clickImport(elements, "tidal-auth-start");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(authUrl.value, "https://example.com/authorise");
  assert.equal(form.hidden, false);
  assert.match(result.textContent, /browser could not be opened/i);

  clickImport(elements, "tidal-auth-finish");
  assert.match(result.textContent, /Paste the final redirect URL/);
  redirect.value = "  https://example.com/redirect?code=test  ";
  context.finishResult = false;
  clickImport(elements, "tidal-auth-finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(result.textContent, /not completed/);
  assert.match(result.textContent, /Start sign-in again/);
  assert.equal(form.hidden, true);
  assert.deepEqual(context.actions.at(-1), ["tidal-auth-finish", "https://example.com/redirect?code=test"]);

  clickImport(elements, "tidal-auth-start");
  await new Promise((resolve) => setImmediate(resolve));
  redirect.value = "https://example.com/redirect?code=test";
  context.finishError = "Invalid redirect.";
  clickImport(elements, "tidal-auth-finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(result.textContent, /Invalid redirect\. Start sign-in again/);
  assert.equal(form.hidden, true);

  context.finishError = null;
  context.finishResult = true;
  clickImport(elements, "tidal-auth-start");
  await new Promise((resolve) => setImmediate(resolve));
  redirect.value = "https://example.com/redirect?code=test";
  clickImport(elements, "tidal-auth-finish");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(status.textContent, /subscriber signed in/);
  assert.equal(redirect.value, "");
  assert.equal(form.hidden, true);
  assert.equal(signOut.hidden, false);

  context.signOutError = "Could not sign out.";
  clickImport(elements, "tidal-auth-sign-out");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.textContent, "Could not sign out.");
  assert.equal(signOut.hidden, false);

  context.signOutError = null;
  clickImport(elements, "tidal-auth-sign-out");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(status.textContent, /not signed in/);
  assert.equal(start.hidden, false);
});

test("Tidal account imports private playlists and clears them on sign-out", async () => {
  for (const device of ["desktop", "linuxPhone", "android"]) {
    const { context, elements } = setup(device, 800);
    const nav = elements["import-nav"] = new Element();
    const content = new Element();
    const progress = { innerHTML: "" };
    const body = elements["import-body"];
    body.querySelector = (selector) => selector === "#tidal-account-content" ? content
      : selector === "#tidal-account-progress" ? progress : null;
    context.state.tidalAuth = true;
    context.service = "tidal";
    context.tidalAccount = {
      id: "42", name: "Listener",
      playlists: [{ id: "private-1", name: "Private", owner: "You", tracks: 2, durationMs: 420000 }],
    };
    mountImportDialog();
    elements["import-open"].dispatch("click");
    nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "tidal-account" } }) } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /Private/);
    assert.match(content.innerHTML, /2 songs · 7 min/);
    assert.match(content.innerHTML, /aria-label="Download Private"/);
    assert.ok(context.actions.includes("tidal-account"));
    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-tidal-playlist]"
        ? { dataset: { tidalPlaylist: "private-1" }, disabled: false } : null },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!context.actions.some((action) => Array.isArray(action) && action[0] === "planLink"));
    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-playlist-action]"
        ? { dataset: { playlistAction: "tidal", playlistId: "private-1" }, disabled: false } : null },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(context.actions.slice(-2), [
      ["planLink", "tidal:account-playlist:private-1"],
      ["importLink", "tidal:account-playlist:private-1", false],
    ]);
    let finishRefresh;
    context.loadTidalAccount = () => new Promise((resolve) => { finishRefresh = resolve; });
    clickImport(elements, "tidal-account-refresh");
    clickImport(elements, "tidal-auth-sign-out");
    await new Promise((resolve) => setImmediate(resolve));
    finishRefresh(context.tidalAccount);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /Sign in above/);
    assert.doesNotMatch(content.innerHTML, /data-playlist-action="tidal"/);
  }
});

test("account playlist refresh asks before applying changes", async () => {
  for (const service of ["spotify", "tidal"]) {
    const { context, elements } = setup("desktop", 800);
    const nav = elements["import-nav"] = new Element();
    const { content } = accountContent();
    const body = elements["import-body"];
    body.querySelector = (selector) => selector === `#${service}-account-content` ? content : null;
    const account = {
      id: "listener", name: "Listener",
      playlists: [{ id: "playlist1", name: "Favourites", owner: "Listener", tracks: 2 }],
    };
    context.playlistActions = { [service]: { playlist1: "refresh" } };
    if (service === "spotify") context.cachedAccount = account;
    else {
      context.state.tidalAuth = true;
      context.tidalAccount = account;
    }
    context.refreshPlan = {
      token: "checked", playlistName: "Favourites", legacyMatch: true,
      added: ["Artist - New"], removed: ["Artist - Old"], reordered: false, waiting: 0,
    };
    mountImportDialog();
    await new Promise((resolve) => setImmediate(resolve));
    elements["import-open"].dispatch("click");
    nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: `${service}-account` } }) } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, new RegExp(`data-playlist-action="${service}"`));
    assert.match(content.innerHTML, /aria-label="Refresh Favourites"/);
    const clickRefresh = () => body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-playlist-action]"
        ? { disabled: false, dataset: { playlistAction: service, playlistId: "playlist1" } } : null },
    });
    clickRefresh();
    await Promise.resolve();
    assert.equal(elements["confirm-dialog"].open, true);
    assert.match(elements["confirm-message"].textContent, /Artist - New/);
    assert.match(elements["confirm-message"].textContent, /Artist - Old/);
    assert.match(elements["confirm-message"].textContent, /stay in your library/);
    elements["confirm-cancel"].dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 230));
    assert.ok(!context.actions.some((action) => Array.isArray(action) && action[0] === "applyPlaylistRefresh"));

    clickRefresh();
    await Promise.resolve();
    elements["confirm-accept"].dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 230));
    assert.deepEqual(context.actions.at(-1), ["applyPlaylistRefresh", "checked"]);

    context.refreshPlan = { ...context.refreshPlan, legacyMatch: false, added: [], removed: [] };
    clickRefresh();
    await Promise.resolve();
    assert.equal(context.notice, '"Favourites" is already up to date.');
    assert.equal(elements["confirm-dialog"].open, false);
  }
});

test("the active refresh action shows a loading state on its icon", async () => {
  for (const service of ["spotify", "tidal"]) {
    const { context, elements } = setup("desktop", 800);
    const nav = elements["import-nav"] = new Element();
    const { content } = accountContent();
    const body = elements["import-body"];
    body.querySelector = (selector) => selector === `#${service}-account-content` ? content : null;
    const button = new Element();
    button.dataset = { playlistAction: service, playlistId: "one", playlistActionState: "refresh" };
    body.querySelectorAll = (selector) => selector === "[data-playlist-action]" ? [button] : [];
    const account = {
      id: "listener", name: "Listener",
      playlists: [{ id: "one", name: "Mix", owner: "", tracks: 1 }],
    };
    context.playlistActions = { [service]: { one: "refresh" } };
    if (service === "spotify") context.cachedAccount = account;
    else {
      context.state.tidalAuth = true;
      context.tidalAccount = account;
    }
    let finish;
    context.loadRefreshPlan = () => new Promise((resolve) => { finish = resolve; });
    mountImportDialog();
    await new Promise((resolve) => setImmediate(resolve));
    elements["import-open"].dispatch("click");
    nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: `${service}-account` } }) } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /aria-label="Refresh Mix"/);
    body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-playlist-action]" ? button : null },
    });
    assert.equal(button.classList.contains("is-refreshing"), true);
    assert.equal(button["aria-busy"], "true");
    assert.equal(button.disabled, true);
    finish(null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(button.classList.contains("is-refreshing"), false);
    assert.equal(button["aria-busy"], undefined);
    assert.equal(button.disabled, false);
  }
});

test("account playlist actions follow imports, deletions and ambiguous matches", async () => {
  for (const service of ["spotify", "tidal"]) {
    const { context, elements } = setup("desktop", 800);
    const nav = elements["import-nav"] = new Element();
    const { content } = accountContent();
    const body = elements["import-body"];
    body.querySelector = (selector) => selector === `#${service}-account-content` ? content : null;
    const account = {
      id: "listener", name: "Listener", playlists: [
        { id: "new", name: "New", owner: "Listener", tracks: 1 },
        { id: "old", name: "Old", owner: "Listener", tracks: 1 },
        { id: "unclear", name: "Unclear", owner: "Listener", tracks: 1 },
      ],
    };
    const statuses = { new: "download", old: "refresh", unclear: "ambiguous" };
    context.playlistActions = { [service]: statuses };
    context.service = service;
    if (service === "spotify") context.cachedAccount = account;
    else {
      context.state.tidalAuth = true;
      context.tidalAccount = account;
    }
    let finishImport;
    context.onImport = () => new Promise((resolve) => {
      finishImport = () => {
        statuses.new = "refresh";
        context.state.playlists = [{ id: "new" }];
        context.subscribers.forEach((handler) => handler());
        resolve();
      };
    });
    mountImportDialog();
    await new Promise((resolve) => setImmediate(resolve));
    elements["import-open"].dispatch("click");
    nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: `${service}-account` } }) } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /aria-label="Download New"/);
    assert.match(content.innerHTML, /aria-label="Refresh Old"/);
    assert.match(content.innerHTML, /Multiple Wave playlists match/);
    assert.match(content.innerHTML, /data-playlist-action-state="ambiguous"[^>]+ disabled/);
    assert.doesNotMatch(content.innerHTML, /<button class="import-row"[^>]+data-(spotify|tidal)-playlist/);

    const click = (id) => body.dispatch("click", {
      target: { closest: (selector) => selector === "[data-playlist-action]"
        ? { disabled: false, dataset: { playlistAction: service, playlistId: id } } : null },
    });
    click("unclear");
    assert.ok(!context.actions.some((action) => Array.isArray(action) && action[0] === "planLink"));
    click("new");
    click("new");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.actions.filter((action) => Array.isArray(action) && action[0] === "planLink").length, 1);
    finishImport();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /aria-label="Refresh New"/);

    statuses.old = "download";
    context.state.playlists = [];
    context.subscribers.forEach((handler) => handler());
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /aria-label="Download Old"/);
  }
});

test("linking a legacy playlist rechecks both account views", async () => {
  const { context, elements } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const spotifyContent = accountContent().content;
  const tidalContent = accountContent().content;
  const body = elements["import-body"];
  body.querySelector = (selector) => selector === "#spotify-account-content" ? spotifyContent
    : selector === "#tidal-account-content" ? tidalContent : null;
  context.cachedAccount = {
    id: "listener", name: "Listener", playlists: [{ id: "one", name: "Mix", owner: "", tracks: 1 }],
  };
  context.state.tidalAuth = true;
  context.tidalAccount = {
    id: "listener", name: "Listener", playlists: [{ id: "two", name: "Mix", owner: "", tracks: 1 }],
  };
  let linked = false;
  context.checkPlaylistActions = (service, playlists) => playlists.map((playlist) =>
    playlist.id === "liked-songs" || (service === "tidal" && linked) ? "download" : "refresh");
  context.refreshPlan = {
    token: "legacy", playlistName: "Mix", legacyMatch: true,
    added: [], removed: [], reordered: false, waiting: 0,
  };
  mountImportDialog();
  await new Promise((resolve) => setImmediate(resolve));
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "tidal-account" } }) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(tidalContent.innerHTML, /aria-label="Refresh Mix"/);
  body.dispatch("click", {
    target: { closest: (selector) => selector === "[data-playlist-action]"
      ? { disabled: false, dataset: { playlistAction: "spotify", playlistId: "one" } } : null },
  });
  await Promise.resolve();
  linked = true;
  elements["confirm-accept"].dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.match(tidalContent.innerHTML, /aria-label="Download Mix"/);
});

test("Liked Songs changes from download to refresh for the signed-in account", async () => {
  const { context, elements } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const { content } = accountContent();
  const body = elements["import-body"];
  body.querySelector = (selector) => selector === "#spotify-account-content" ? content : null;
  context.cachedAccount = { id: "first", name: "First", playlists: [] };
  context.service = "spotify";
  let downloaded = false;
  context.checkPlaylistActions = (_service, playlists) => playlists.map((playlist) =>
    playlist.accountId === "first" && downloaded ? "refresh" : "download");
  context.onImport = () => {
    downloaded = true;
    context.state.playlists = [{ id: "liked" }];
    context.subscribers.forEach((handler) => handler());
  };
  context.refreshPlan = {
    token: "liked-refresh", playlistName: "Liked Songs", legacyMatch: false,
    added: ["Artist - New"], removed: ["Artist - Old"], reordered: false, waiting: 0,
  };
  mountImportDialog();
  await new Promise((resolve) => setImmediate(resolve));
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "spotify-account" } }) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /aria-label="Download Liked Songs"/);
  const click = () => body.dispatch("click", {
    target: { closest: (selector) => selector === "[data-playlist-action]"
      ? { disabled: false, dataset: { playlistAction: "spotify", playlistId: "liked-songs" } } : null },
  });
  click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.actions.slice(-2), [
    ["planLink", "spotify:collection:tracks"], ["importLink", "spotify:collection:tracks", false],
  ]);
  assert.match(content.innerHTML, /aria-label="Refresh Liked Songs"/);
  click();
  await Promise.resolve();
  assert.deepEqual(context.actions.at(-1), ["planPlaylistRefresh", "spotify", "liked-songs", "first"]);
  assert.match(elements["confirm-message"].textContent, /Artist - Old/);
  elements["confirm-accept"].dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.deepEqual(context.actions.at(-1), ["applyPlaylistRefresh", "liked-refresh"]);

  context.account = { id: "second", name: "Second", playlists: [] };
  clickImport(elements, "spotify-account-refresh");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /aria-label="Download Liked Songs"/);
});

test("outdated playlist status checks cannot overwrite newer results", async () => {
  for (const service of ["spotify", "tidal"]) {
    const { context, elements } = setup("desktop", 800);
    const nav = elements["import-nav"] = new Element();
    const { content } = accountContent();
    elements["import-body"].querySelector = (selector) => selector === `#${service}-account-content` ? content : null;
    const account = {
      id: "listener", name: "Listener",
      playlists: [{ id: "one", name: "Mix", owner: "Listener", tracks: 1 }],
    };
    const pending = [];
    context.checkPlaylistActions = (_service, playlists) => new Promise((resolve) => pending.push({ resolve, count: playlists.length }));
    if (service === "spotify") context.cachedAccount = account;
    else {
      context.state.tidalAuth = true;
      context.tidalAccount = account;
    }
    mountImportDialog();
    await new Promise((resolve) => setImmediate(resolve));
    elements["import-open"].dispatch("click");
    nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: `${service}-account` } }) } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /data-playlist-action-state="checking"[^>]+ disabled/);
    const older = pending.at(-1);
    context.state.playlists = [{ id: "local" }];
    context.subscribers.forEach((handler) => handler());
    const newer = pending.at(-1);
    assert.notEqual(newer, older);
    newer.resolve(Array(newer.count).fill("refresh"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /aria-label="Refresh Mix"/);
    older.resolve(Array(older.count).fill("download"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(content.innerHTML, /aria-label="Refresh Mix"/);
  }
});

test("Tidal account data is replaced when the sign-in changes while the dialog is closed", async () => {
  const { context, elements, dialog } = setup("desktop", 800);
  const nav = elements["import-nav"] = new Element();
  const content = new Element();
  elements["import-body"].querySelector = (selector) => selector === "#tidal-account-content" ? content : null;
  context.state.tidalAuth = true;
  context.tidalAccount = { id: "42", name: "First", playlists: [] };
  mountImportDialog();
  elements["import-open"].dispatch("click");
  nav.dispatch("click", { target: { closest: () => ({ dataset: { importTab: "tidal-account" } }) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /First/);

  dialog.classList.add("is-closed");
  context.state.tidalAuth = false;
  context.subscribers.forEach((handler) => handler());
  context.tidalAccount = { id: "43", name: "Second", playlists: [] };
  context.state.tidalAuth = true;
  context.subscribers.forEach((handler) => handler());
  dialog.classList.remove("is-closed");
  context.subscribers.forEach((handler) => handler());
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(content.innerHTML, /Second/);
  assert.doesNotMatch(content.innerHTML, /First/);
});

test("direct YouTube readiness does not depend on Tidal subscriber sign-in", () => {
  const { context, elements } = setup("desktop", 800);
  const status = { innerHTML: "" };
  const field = { value: "https://youtu.be/example" };
  context.service = "youtube";
  context.state.youtube = {
    ytDlp: true, ytDlpSource: "bundled", ffmpeg: true, deno: true,
    denoSource: "bundled", message: "YouTube tools are ready.",
  };
  elements["import-body"].querySelector = (selector) =>
    selector === "#import-link-state" ? status : selector === "#import-link-url" ? field : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.match(status.innerHTML, /YouTube tools are ready/);
  assert.match(status.innerHTML, /import-dot is-ok/);
  assert.doesNotMatch(status.innerHTML, /Tidal/);
});

test("desktop Spotify and Deezer readiness depends on YouTube tools, not Tidal sign-in", () => {
  const { context, elements } = setup("desktop", 800);
  const status = { innerHTML: "" };
  const field = { value: "https://open.spotify.com/track/example" };
  context.service = "spotify";
  context.state.spotify = {
    configured: true, accepted: true, ytDlp: true, ffmpeg: true, deno: false, message: "Deno not found.",
  };
  context.state.deezer = {
    ytDlp: false, ytDlpSource: "", ffmpeg: true, deno: true,
    denoSource: "bundled", message: "yt-dlp not found.",
  };
  elements["import-body"].querySelector = (selector) =>
    selector === "#import-link-state" ? status : selector === "#import-link-url" ? field : null;
  mountImportDialog();
  elements["import-open"].dispatch("click");
  assert.match(status.innerHTML, /Deno was not found/);
  assert.match(status.innerHTML, /import-dot is-warn/);

  context.state.spotify.deno = true;
  context.state.spotify.message = "Spotify is set up.";
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /import-dot is-ok/);
  assert.doesNotMatch(status.innerHTML, /Tidal/);

  context.service = "deezer";
  field.value = "https://www.deezer.com/track/example";
  context.state.tidalAuth = true;
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /yt-dlp not found/);
  assert.match(status.innerHTML, /import-dot is-warn/);

  context.state.deezer.ytDlp = true;
  context.state.deezer.message = "Deezer tools are ready.";
  context.state.tidalAuth = false;
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /import-dot is-ok/);
  assert.doesNotMatch(status.innerHTML, /Tidal/);
});

test("local imports keep the panel open and display progress, completion, and loudness", () => {
  const { context, elements, dialog } = setup("android", 800);
  const folder = { textContent: "" };
  const loudness = { textContent: "" };
  const transfer = { innerHTML: "" };
  elements["import-body"].querySelector = (selector) => ({
    "#import-folder-state": folder,
    "#import-loudness-state": loudness,
    "#import-transfer-state": transfer,
  })[selector] ?? null;
  mountImportDialog();
  elements["import-open"].dispatch("click");

  for (const action of ["files", "phone-folder", "phone", "wavelist"]) {
    clickImport(elements, action);
    assert.equal(dialog.classList.contains("is-closed"), false);
  }
  context.state.folderImport = "Importing song 2 of 5: Track.mp3";
  context.state.analysing = { done: 3, total: 5 };
  context.state.transferProgress = {
    phase: "downloading", done: 2, total: 5, label: "Track",
    message: "Downloading missing songs.", failures: [], reused: 0, startedAt: Date.now(),
  };
  context.state.downloadProgress = {
    phase: "downloading", done: 3, total: 5, label: "Next track",
    message: "Downloading playlist.", failures: [], reused: 0, startedAt: Date.now(),
  };
  context.subscribers.forEach((handler) => handler());
  assert.equal(folder.textContent, "Importing song 2 of 5: Track.mp3");
  assert.equal(loudness.textContent, "Analysing song loudness: 3 of 5.");
  assert.match(transfer.innerHTML, /2 of 5 - Track/);
  assert.match(transfer.innerHTML, /Downloading missing songs/);
  assert.match(transfer.innerHTML, /3 of 5 - Next track/);
  assert.match(transfer.innerHTML, /Downloading playlist/);

  context.state.folderImport = null;
  context.state.localImportResult = "5 songs imported";
  context.state.analysing = null;
  context.subscribers.forEach((handler) => handler());
  assert.equal(folder.textContent, "5 songs imported");
  assert.equal(loudness.textContent, "");
});

test("folder and Wave playlist choices leave the import panel open", async () => {
  const { context, elements, dialog } = setup("desktop", 800);
  mountImportDialog();
  elements["import-open"].dispatch("click");
  for (const [action, choose] of [["folder", "chooseFolder"], ["wavelist", "chooseWave"]]) {
    clickImport(elements, action);
    const answer = context[choose]();
    assert.equal(elements["confirm-dialog"].open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
    elements["confirm-cancel"].dispatch("click");
    assert.equal(await answer, false);
    assert.equal(dialog.open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
  }
});

test("dismissing an import choice leaves the import panel open", async () => {
  const { context, elements, dialog } = setup("desktop", 800);
  mountImportDialog();
  elements["import-open"].dispatch("click");
  clickImport(elements, "folder");
  const answer = context.chooseFolder();
  elements["confirm-dialog"].dispatch("cancel", { preventDefault() {} });
  assert.equal(await answer, null);
  assert.equal(dialog.open, true);
  assert.equal(dialog.classList.contains("is-closed"), false);
});

test("link imports keep the panel and duplicate confirmation open while progress updates", async () => {
  const { context, elements, dialog } = setup("android", 800);
  const field = { value: "https://youtu.be/example" };
  const status = { innerHTML: "" };
  elements["import-body"].querySelector = (selector) =>
    selector === "#import-link-url" ? field : selector === "#import-link-state" ? status : null;
  context.plan = { name: "Example", total: 2, duplicates: 1, examples: ["Song"] };
  mountImportDialog();
  elements["import-open"].dispatch("click");
  clickImport(elements, "link");
  await Promise.resolve();
  assert.equal(elements["confirm-dialog"].open, true);
  assert.equal(dialog.classList.contains("is-closed"), false);
  elements["confirm-accept"].dispatch("click");
  await new Promise((resolve) => setTimeout(resolve, 230));
  assert.deepEqual(context.actions, [
    ["planLink", field.value],
    ["importLink", field.value, true],
  ]);
  context.state.importing = {
    phase: "downloading", done: 1, total: 2, label: "Song",
    message: "Downloading songs.", failures: [], reused: 0, startedAt: Date.now(),
  };
  context.subscribers.forEach((handler) => handler());
  assert.match(status.innerHTML, /1 of 2 - Song/);
  assert.match(status.innerHTML, /Downloading songs/);
  assert.equal(dialog.classList.contains("is-closed"), false);
  elements["import-close"].dispatch("click");
  assert.equal(dialog.classList.contains("is-closed"), true);
  context.subscribers.forEach((handler) => handler());
  assert.equal(dialog.classList.contains("is-closed"), true);
});

test("a different modal dismisses both the confirmation and the import panel", async () => {
  const { context, elements, dialog } = setup("desktop", 800);
  mountImportDialog();
  elements["import-open"].dispatch("click");
  clickImport(elements, "folder");
  const answer = context.chooseFolder();
  const otherModal = () => {};
  claimOverlay(otherModal, "modal");
  assert.equal(await answer, null);
  assert.equal(dialog.classList.contains("is-closed"), true);
  releaseOverlay(otherModal, "modal");
});

test("Android full import offers Spotify and Tidal without desktop tools", () => {
  const { elements, dialog } = setup("android", 800);
  mountImportDialog();
  elements["import-open"].dispatch("click");

  assert.equal(dialog.open, true);
  const html = elements["import-body"].innerHTML;
  assert.match(html, /aria-label="Spotify, Tidal or YouTube link"/);
  assert.match(html, /id="import-setup-spotify"/);
  assert.match(html, /id="import-setup-tidal"/);
  assert.doesNotMatch(html, /playlists import up to 500 videos/i);
  assert.match(html, /mixes import up to 50 videos/);
  assert.doesNotMatch(html, /without signing in/);
  assert.doesNotMatch(html, /Deezer|yt-dlp|data-import="config"/);
  assert.doesNotMatch(html, /data-import="log"/);
});

test("Android compact import opens the link field and keeps it open when the keyboard resizes", async () => {
  const { context, elements, dialog } = setup("android", 350);
  mountImportDialog();
  elements["import-open"].dispatch("click");
  elements["import-drop-list"].dispatch("click", {
    target: { closest: () => ({ dataset: { import: "link-panel" } }) },
  });

  assert.equal(dialog.open, true);
  assert.match(elements["import-body"].innerHTML, /aria-label="Spotify, Tidal or YouTube link"/);
  window.innerHeight = 250;
  window.dispatch("resize");
  assert.equal(dialog.classList.contains("is-closed"), false);

  elements["import-body"].querySelector = (selector) =>
    selector === "#import-link-url" ? { value: "https://youtu.be/dQw4w9WgXcQ" } : null;
  elements["import-body"].dispatch("click", {
    target: { closest: (selector) => selector === "[data-import]" ? { dataset: { import: "link" } } : null },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(dialog.classList.contains("is-closed"), false);
  assert.deepEqual(context.actions, [
    ["planLink", "https://youtu.be/dQw4w9WgXcQ"],
    ["importLink", "https://youtu.be/dQw4w9WgXcQ", false],
  ]);
});

test("Android compact import keeps the fetch actions and disables them without collections", () => {
  const { elements } = setup("android", 350, []);
  mountImportDialog();
  elements["import-open"].dispatch("click");

  const html = elements["import-drop-list"].innerHTML;
  assert.deepEqual(actions(html), ["files", "phone-folder", "wavelist", "link-panel", "phone", "fix", "all-imports", "lyrics", "covers", "genres"]);
  for (const action of ["lyrics", "covers", "genres"]) {
    assert.match(html, new RegExp(`data-import="${action}"[^>]* disabled`));
  }
});

test("Android compact local imports open a panel that follows progress", () => {
  for (const action of ["files", "phone-folder", "phone", "wavelist"]) {
    const { context, elements, dialog } = setup("android", 350);
    const status = { textContent: "" };
    elements["import-body"].querySelector = (selector) =>
      selector === "#import-folder-state" ? status : null;
    mountImportDialog();
    elements["import-open"].dispatch("click");
    elements["import-drop-list"].dispatch("click", {
      target: { closest: () => ({ dataset: { import: action } }) },
    });
    assert.equal(dialog.open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
    context.state.folderImport = "Importing song 1 of 3: Track.mp3";
    context.subscribers.forEach((handler) => handler());
    assert.equal(status.textContent, "Importing song 1 of 3: Track.mp3");
  }
});
