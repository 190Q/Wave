import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const mocks = {
  "../lib/analytics": "export const forgetCaptured = () => {}; export const prepareAnalyticsTransfer = async () => globalThis.__settingsTest.transfer.push('prepare');",
  "../lib/device": `
    export const device = () => globalThis.__settingsTest.device;
    export let isAndroidPlatform = false;
    export const setAndroidPlatform = (value) => { isAndroidPlatform = value; };
    export const titlebarVisible = (value) => value ?? true;
  `,
  "../lib/profiles": `
    export const currentProfiles = () => null;
    export const subscribeProfiles = () => {};
    export const createProfile = async () => {};
    export const renameProfile = async () => {};
  `,
  "../lib/fonts": `
    export const FONT_OPTIONS = [];
    export const importedFontName = () => null;
    export const subscribeFonts = () => {};
    export const fontCandidates = async () => [];
    export const importFont = async () => {};
  `,
  "../lib/diagnostics": `
    const context = () => globalThis.__settingsTest;
    export const diagnosticView = () => context().diagnostics;
    export const subscribeDiagnostics = (listener) => { context().notifyDiagnostics = listener; };
    export const refreshDiagnosticStatus = async () => {};
    export const changeDiagnostics = async (action) => {
      context().diagnosticActions.push(action);
      if (context().realDialogs && action === "delete") {
        context().diagnostics.status = { ...context().diagnostics.status, available: false, bytes: 0 };
        context().notifyDiagnostics();
      }
    };
    export const exportDiagnostics = async () => { context().diagnosticActions.push("export"); return true; };
  `,
  "./popup-confirm": `
    import { confirmDialog as realConfirm } from "/src/ui/popup-confirm.ts";
    export const confirmDialog = (options) => globalThis.__settingsTest.realDialogs
      ? realConfirm(options) : Promise.resolve(globalThis.__settingsTest.confirm);
    export const promptDialog = async () => null;
  `,
  "../lib/format": `
    export const escapeHtml = (value) => String(value);
    export const formatTotalDuration = (value) => String(value);
    export const plural = (count, name) => count + " " + name;
  `,
  "../lib/ipc": `
    export const analyticsStats = () => globalThis.__settingsTest.analytics;
    export const analyticsSwell = () => globalThis.__settingsTest.analytics;
    export const clearAnalytics = async () => {};
    export const pickAnalyticsImport = async () => globalThis.__settingsTest.importPath;
    export const pickAnalyticsExport = async () => globalThis.__settingsTest.exportPath;
    export const importAnalytics = async (path) => globalThis.__settingsTest.transfer.push(['import', path]);
    export const exportAnalytics = async (path) => globalThis.__settingsTest.transfer.push(['export', path]);
    export const openLibraryFolder = async () => {};
    export const resetWindowGeometry = async () => {};
  `,
  "../lib/swell": 'export const swellWindow = () => ({ from: 0, to: 1, bucket: "year" });',
  "../lib/search": 'export const SEARCH_ALGORITHMS = [{ id: "substring", label: "Substring", description: "" }];',
  "../lib/state": `
    const context = () => globalThis.__settingsTest;
    export const getState = () => context().state;
    export const usesNativePlayback = () => false;
    export const subscribe = (listener) => { context().notify = listener; };
    export const updateSettings = async (patch) => {
      context().saved.push(patch);
      if (context().saveHandler) return context().saveHandler(patch);
      context().state.settings = { ...context().state.settings, ...patch };
      return true;
    };
    export const captureWindowSlot = async (index) => { context().captured.push(index); };
    export const checkForUpdates = async () => {
      context().updateChecks += 1;
      context().state.update = context().checkResult;
      context().notify();
    };
    export const exportCollection = async () => {};
    export const fixTagsAndCovers = async () => {};
    export const jobRunning = () => false;
    export const profileSwitchInProgress = () => false;
    export const switchProfile = async () => {};
    export const refreshAnalytics = async () => context().transfer.push('refresh');
    export const refreshLibraryUpdateStatus = async () => {};
    export const rescanLibrary = async () => {};
    export const updateLibrary = async () => { context().libraryUpdates += 1; };
    export const cancelLibraryUpdate = async () => {
      context().libraryCancels += 1;
      context().state.libraryUpdateCancelling = true;
      context().notify();
    };
    export const setNotice = (value) => { context().notice = value; };
  `,
  "./drop": `
    export const createPanel = ({ show }) => ({
      toggle: () => show(), dismiss() {}, refresh() {}, fit() {}, isOpen: false,
    });
  `,
  "./modal-bookmarks": "export const openBookmarks = () => {};",
  "./modal-duplicates": "export const openDuplicateReview = () => {};",
  "./collection-picker": `
    export const mountCollectionPicker = () => ({ close() {}, isOpen: false });
  `,
  "./suggestion-picker": `
    export const mountSuggestionPicker = () => ({ close() {}, isOpen: false });
  `,
  "./page-equaliser": "export const openEq = () => {};",
  "./modal-theme": "export const openTheme = () => {};",
  "./icons": "export const fillIcons = () => {};",
  "./modal-navigation": "export const onHorizontalSwipe = () => () => {}; export const animateNavigation = () => {};",
  "./picker": `
    export const placePicker = (picker, anchor) => {
      globalThis.__settingsTest.placements.push({ picker, anchor });
    };
  `,
  "./selector": `
    export const createSelector = (_host, options) => {
      let owner = null;
      const close = () => {
        if (!owner) return;
        owner.setAttribute("aria-expanded", "false");
        owner = null;
        globalThis.__settingsTest.body.picker = null;
        options.onClose?.();
      };
      return {
        open(trigger, selected, choices, choose) {
          owner = trigger;
          trigger.setAttribute("aria-expanded", "true");
          const context = globalThis.__settingsTest;
          context.body.picker = { choices, trigger };
          context.placements.push({ anchor: trigger });
          context.chooseSlot = (value) => { close(); choose(value); };
          context.chooseAutomix = (value) => { close(); trigger.focus(); choose(value); };
        },
        close,
        get owner() { return owner; },
      };
    };
  `,
  "./overlay-coordinator": `export * from "/src/ui/overlay-coordinator.ts";`,
  "./modal-update": "export const openUpdate = () => { globalThis.__settingsTest.updateOpens += 1; };",
  "./plugin-settings": "export const mountPluginSettings = () => ({ render() {}, open() {}, dismiss: () => true, profileChanged() {} });",
  "./path-links": "export const pathLinkHtml = () => \"\";",
};

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  appType: "custom",
  logLevel: "silent",
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, watch: null },
  plugins: [{
    name: "settings-test-mocks",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer && /[\\/]src[\\/]ui[\\/]modal-settings\.ts$/.test(importer) && source in mocks) {
        return `\0settings-test:${source}`;
      }
    },
    load(id) {
      if (id.startsWith("\0settings-test:")) return mocks[id.slice("\0settings-test:".length)];
    },
  }],
});
after(() => vite.close());

class Events {
  listeners = new Map();
  addEventListener(type, handler) {
    const handlers = this.listeners.get(type) ?? [];
    handlers.push(handler);
    this.listeners.set(type, handlers);
  }
  dispatch(type, event = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler({ type, target: this, ...event });
  }
}

class Element extends Events {
  constructor() {
    super();
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    };
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.hidden = false;
    this.offsetWidth = 100;
    this.offsetHeight = 30;
  }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  appendChild(child) { return child; }
  getBoundingClientRect() { return { left: 50, top: 50, right: 350, bottom: 400, width: 300, height: 350 }; }
  closest(selector) {
    if (selector === "[data-automix-select], [data-automix-profile-select], [data-automix-rule-profile], [data-automix-rule-kind]" &&
        [this.dataset.automixSelect, this.dataset.automixProfileSelect,
          this.dataset.automixRuleProfile, this.dataset.automixRuleKind].some((value) => value !== undefined)) return this;
    if (selector === "[data-toggle]" && this.dataset.toggle !== undefined) return this;
    if (selector === "[data-shuffle-mode]" && this.dataset.shuffleMode !== undefined) return this;
    if (selector === "[data-motion], [data-audiobook-match], [data-automix-fade-mode]" &&
        (this.dataset.motion || this.dataset.audiobookMatch || this.dataset.automixFadeMode)) return this;
    if (selector === ".segmented") return this.group ?? null;
    if (selector === "[data-slot-open]" && this.dataset.slotOpen !== undefined) return this;
    if (selector === "[data-slot-set]" && this.dataset.slotSet !== undefined) return this;
    if (selector === "[data-command]" && this.dataset.command !== undefined) return this;
    if (selector === ".slot-row") return this.row ?? null;
    return null;
  }
  querySelector(selector) {
    if (selector === ".selector-label") return this.selectorLabel ?? null;
    return null;
  }
  focus() { document.activeElement = this; }
}

class Body extends Element {
  scrollTop = 0;
  renders = 0;
  slots = [];
  picker = null;
  automixRuleProfile = null;
  automixRuleKind = null;
  automixRuleValue = null;
  set innerHTML(html) {
    this.html = html;
    this.renders += 1;
    this.scrollTop = 0;
    this.picker = null;
    this.placement = new Element();
    this.placement.dataset.toggle = "audiobookPercentageOnElapsed";
    this.placement.disabled = /data-toggle="audiobookPercentageOnElapsed"[^>]* disabled/.test(html);
    this.slots = [...html.matchAll(/data-slot-open="(\d+)" aria-expanded="(true|false)"/g)]
      .map((match) => {
        const trigger = new Element();
        trigger.dataset.slotOpen = match[1];
        trigger.setAttribute("aria-expanded", match[2]);
        trigger.row = {
          insertAdjacentHTML: (_position, markup) => {
            const picker = new Element();
            picker.markup = markup;
            picker.remove = () => { if (this.picker === picker) this.picker = null; };
            this.picker = picker;
          },
        };
        return trigger;
      });
    const profileId = /data-automix-rule-profile data-value="([^"]*)"/.exec(html)?.[1];
    this.automixRuleProfile = profileId === undefined ? null : new Element();
    if (this.automixRuleProfile) this.automixRuleProfile.dataset.value = profileId;
    const ruleKind = /data-automix-rule-kind data-value="([^"]*)"/.exec(html)?.[1];
    this.automixRuleKind = ruleKind === undefined ? null : new Element();
    if (this.automixRuleKind) this.automixRuleKind.dataset.value = ruleKind;
    this.automixRuleValue = html.includes("data-automix-rule-value") ? new Element() : null;
    if (this.automixRuleValue) this.automixRuleValue.dataset.automixRuleValue = "";
  }
  get innerHTML() { return this.html; }
  querySelector(selector) {
    if (selector === ".slot-row .slot-picker") return this.picker;
    if (selector === "[data-automix-rule-profile]") return this.automixRuleProfile;
    if (selector === "[data-automix-rule-kind]") return this.automixRuleKind;
    if (selector === "[data-automix-rule-value]") return this.automixRuleValue;
    if (selector === '[data-toggle="audiobookPercentageOnElapsed"]') return this.placement;
    const slot = /^\[data-slot-open="(\d+)"\]$/.exec(selector);
    return slot ? this.slots[Number(slot[1])] ?? null : null;
  }
}

function setup(device = "desktop", androidPlatform = false) {
  setAndroidPlatform(androidPlatform);
  const body = new Body();
  const dialog = new Element();
  dialog.open = false;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const elements = {
    "settings-dialog": dialog,
    "settings-open": new Element(),
    "settings-close": new Element(),
    "settings-body": body,
    "settings-toggle": new Element(),
    "settings-drop-list": new Element(),
    "confirm-dialog": new Element(),
    "confirm-title": new Element(),
    "confirm-message": new Element(),
    "confirm-cancel": new Element(),
    "confirm-accept": new Element(),
  };
  elements["confirm-dialog"].open = false;
  elements["confirm-dialog"].showModal = () => { elements["confirm-dialog"].open = true; };
  elements["confirm-dialog"].close = () => { elements["confirm-dialog"].open = false; };
  globalThis.document = {
    activeElement: null,
    documentElement: new Element(),
    createElement: () => new Element(),
    getElementById: (id) => elements[id] ?? null,
  };
  globalThis.window = Object.assign(new Events(), { setTimeout, clearTimeout });
  const context = {
    device,
    analytics: new Promise(() => {}),
    placements: [],
    captured: [],
    saved: [],
    updateChecks: 0,
    updateOpens: 0,
    libraryUpdates: 0,
    libraryCancels: 0,
    transfer: [],
    importPath: null,
    exportPath: null,
    confirm: false,
    diagnosticActions: [],
    diagnostics: {
      status: { active: false, available: false, bytes: 0, limitBytes: 4194304, maxDurationSeconds: 2700 },
      automaticStop: false, busy: false, canRecord: true,
    },
    checkResult: null,
    state: {
      settings: {
        shortcutSlots: [], reduceMotion: "system", searchAlgorithm: "substring",
        automix: { ...DEFAULT_AUTOMIX_SETTINGS, profiles: [], contextRules: [], trackOverrides: {} },
        showTitlebar: null, analyticsEnabled: true, localApiEnabled: false, backgroundPlayback: true, stopPlaybackOnClose: true,
        miniShowShuffleRepeat: false, miniCoverBackground: true,
        showAutomaticCollections: true, audiobooksInAutomaticCollections: false, generatedPlaylistSongs: 50,
        audiobookMatchMode: "all", audiobookIdentifyByGenre: true, audiobookIdentifyByLength: false, audiobookExtensions: ["m4b"], audiobookMinMinutes: 120,
        audiobookChapters: true, audiobookChaptersEnabled: true, audiobookMediaButtonsSeek: true,
        audiobookProgressPercentage: false, audiobookPercentageOnElapsed: false,
        audiobookRewindEnabled: false, audiobookRewindSeconds: 30,
        audiobookIgnoreEq: false, audiobookIgnoreNormalisation: false,
      },
      collections: [], tracks: [], windowSlots: [], scanErrors: [],
      root: "", skipped: 0, scanning: false, analysing: null,
      genresProgress: null, libraryInfo: null, update: null,
      updateChecking: false, updateProgress: null, updateError: null, appVersion: "",
    },
  };
  globalThis.__settingsTest = context;
  context.body = body;
  return { body, dialog, context, elements };
}

globalThis.navigator ??= { userAgent: "" };
const { DEFAULT_AUTOMIX_SETTINGS } = await vite.ssrLoadModule("/src/lib/automix.ts");
const { mountSettings, openSettings } = await vite.ssrLoadModule("/src/ui/modal-settings.ts");
const { slotChoices, shortcutResultsHtml } = await vite.ssrLoadModule("/src/ui/shortcuts-settings.ts");
const { KEYBIND_GROUPS, SLOT_ACTIONS } = await vite.ssrLoadModule("/src/lib/keybinds.ts");
const { mountConfirm } = await vite.ssrLoadModule("/src/ui/popup-confirm.ts");
const { claimOverlay, releaseOverlay } = await vite.ssrLoadModule("/src/ui/overlay-coordinator.ts");
const { setAndroidPlatform } = await vite.ssrLoadModule("\0settings-test:../lib/device");

test("shortcut settings use every real action and keybind, including ungrouped actions", () => {
  const choices = slotChoices([...SLOT_ACTIONS, { id: "future-action", label: "Future action" }]);
  assert.deepEqual(choices.find((choice) => choice.value === "future-action"), {
    value: "future-action", label: "Future action", group: "More",
  });
  assert.deepEqual(choices.slice(1, -1).map((choice) => choice.value).sort(), SLOT_ACTIONS.map((action) => action.id).sort());
  const reference = shortcutResultsHtml("", "all");
  assert.equal((reference.match(/class="shortcut-row"/g) ?? []).length, KEYBIND_GROUPS.flatMap((group) => group.binds).length);
  assert.match(shortcutResultsHtml("scroll", "mouse"), /Zoom the timeline/);
  assert.match(shortcutResultsHtml("scroll", "editor"), /Scroll the timeline sideways/);
  assert.match(shortcutResultsHtml("not a shortcut", "player"), /Try the All filter/);
});

test("settings pages progress from everyday controls to specialist options", () => {
  const { body } = setup();
  mountSettings();
  openSettings();
  const pages = [...body.innerHTML.matchAll(/data-settings-page="([^"]+)"/g)]
    .map((match) => match[1]);
  assert.deepEqual(pages, [
    "profiles", "playback", "appearance", "window", "mini-player", "library",
    "audiobooks", "swell", "shortcuts", "action-slots", "search", "automix",
    "plugins", "developer", "updates",
  ]);
});

test("Automix transition and profile dropdowns use the shared selector and save choices", async () => {
  const { body, context } = setup();
  context.state.settings.automix = {
    ...DEFAULT_AUTOMIX_SETTINGS,
    profiles: [
      { id: "profile-1", name: "Night mix", options: {} },
      { id: "profile-2", name: "Day mix", options: {} },
    ],
    contextRules: [],
    trackOverrides: {},
  };
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /data-settings-page="automix"/);
  assert.match(body.innerHTML, /Advanced transition controls/);
  assert.match(body.innerHTML, /<section class="settings-section">\s*<h3 class="settings-title">Transition profiles<\/h3>\s*<p class="settings-hint automix-profile-hint">/);
  assert.match(body.innerHTML, /class="import-field automix-create-field"/);
  assert.doesNotMatch(body.innerHTML, /<details|<summary/);
  const playbackStart = body.innerHTML.indexOf('data-settings-page="playback"');
  const automixStart = body.innerHTML.indexOf('data-settings-page="automix"');
  assert.doesNotMatch(body.innerHTML.slice(playbackStart, automixStart), /Fade mode|data-automix-select/);
  assert.match(body.innerHTML, /class="selector-trigger automix-selector-trigger"[^>]*data-automix-select="transitionType"/);
  assert.match(body.innerHTML, /data-automix-fade-mode="none"/);
  assert.match(body.innerHTML, /data-automix-fade-mode="default"/);
  assert.match(body.innerHTML, /data-automix-fade-mode="advanced"/);
  assert.match(body.innerHTML, /data-automix-profile-select="transitionType"/);
  assert.match(body.innerHTML, /data-automix-rule-profile/);
  assert.doesNotMatch(body.innerHTML, /<select[^>]*data-automix/);

  const fadeMode = new Element();
  fadeMode.dataset.automixFadeMode = "none";
  fadeMode.group = { querySelectorAll: () => [fadeMode] };
  body.dispatch("click", { target: fadeMode });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.saved.at(-1).automix.fadeMode, "none");
  assert.equal(context.saved.at(-1).automix.enabled, false);

  const ruleProfile = new Element();
  ruleProfile.dataset.automixRuleProfile = "";
  ruleProfile.dataset.value = "profile-1";
  ruleProfile.selectorLabel = new Element();
  body.dispatch("click", { target: ruleProfile });
  assert.deepEqual(body.picker.choices.map((choice) => choice.value), ["profile-1", "profile-2"]);
  context.chooseAutomix("profile-2");
  assert.equal(ruleProfile.dataset.value, "profile-2");

  const transition = new Element();
  transition.dataset.automixSelect = "transitionType";
  transition.dataset.value = "crossfade";
  transition.selectorLabel = new Element();
  body.dispatch("click", { target: transition });
  assert.ok(body.picker.choices.some((choice) => choice.value === "fade-then-cut"));
  context.chooseAutomix("fade-then-cut");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.saved.at(-1).automix.transitionType, "fade-then-cut");
  assert.equal(transition.dataset.value, "fade-then-cut");

  const profileOverride = new Element();
  profileOverride.dataset.automixProfileSelect = "curve";
  profileOverride.dataset.profileId = "profile-1";
  profileOverride.dataset.value = "";
  profileOverride.selectorLabel = new Element();
  body.dispatch("click", { target: profileOverride });
  context.chooseAutomix("linear");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.saved.at(-1).automix.profiles[0].options.curve, "linear");
});

test("a single transition profile is assigned without showing a profile selector", async () => {
  const { body, context } = setup();
  context.state.settings.automix = {
    ...DEFAULT_AUTOMIX_SETTINGS,
    profiles: [{ id: "profile-1", name: "Night mix", options: {} }],
    contextRules: [],
    trackOverrides: {},
  };
  mountSettings();
  openSettings();
  assert.doesNotMatch(body.innerHTML, /data-automix-rule-profile/);
  body.querySelector("[data-automix-rule-value]").value = "Night Drive";
  const addRule = new Element();
  addRule.dataset.command = "automix-add-rule";
  body.dispatch("click", { target: addRule });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(context.saved.at(-1).automix.contextRules[0].profileId, "profile-1");
  assert.equal(context.saved.at(-1).automix.contextRules[0].value, "Night Drive");
});

test("library updates explain the version, progress and unresolved sources", async () => {
  const { body, context } = setup();
  context.state.libraryUpdateStatus = { version: 1, latestVersion: 2, linked: 4, eligible: 3, pending: 3 };
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /Library update version 1 of 2/);
  assert.match(body.innerHTML, /same title, artist and length matching rules as Spotify imports/);
  assert.match(body.innerHTML, /No audio is downloaded or compared/);
  assert.match(body.innerHTML, /not necessarily the original upload or recording/);
  assert.match(body.innerHTML, /4 song have a YouTube source; 3 song need checking/);
  assert.match(body.innerHTML, /data-command="update-library">Update library/);
  const button = new Element();
  button.dataset.command = "update-library";
  body.dispatch("click", { target: button });
  await Promise.resolve();
  assert.equal(context.libraryUpdates, 1);

  context.state.libraryUpdateProgress = { done: 1, total: 3, found: 1, title: "A song", startedAt: Date.now() - 30_000 };
  context.notify();
  assert.match(body.innerHTML, /Checked 1 of 3/);
  assert.match(body.innerHTML, /About 1 min left/);
  assert.match(body.innerHTML, /data-command="update-library" disabled>Updating/);
  assert.match(body.innerHTML, /data-command="cancel-library-update">Cancel/);
  const cancel = new Element();
  cancel.dataset.command = "cancel-library-update";
  body.dispatch("click", { target: cancel });
  await Promise.resolve();
  assert.equal(context.libraryCancels, 1);
  assert.match(body.innerHTML, /Stopping after the current requests/);
  assert.match(body.innerHTML, /data-command="cancel-library-update" disabled>Cancelling/);
  context.state.libraryUpdateProgress = null;
  context.state.libraryUpdateCancelling = false;
  context.state.libraryUpdateStatus = { version: 1, latestVersion: 2, linked: 5, eligible: 2, pending: 1 };
  context.state.libraryUpdateResult = { found: 1, unresolved: 1, failed: 0, errors: [], cancelled: true, status: context.state.libraryUpdateStatus };
  context.notify();
  assert.match(body.innerHTML, /Update cancelled/);
  assert.match(body.innerHTML, /data-command="update-library">Resume update/);
  context.state.libraryUpdateStatus = { version: 2, latestVersion: 2, linked: 5, eligible: 2, pending: 0 };
  context.state.libraryUpdateResult = { found: 1, unresolved: 2, failed: 0, errors: [], cancelled: false, status: context.state.libraryUpdateStatus };
  context.notify();
  assert.match(body.innerHTML, /1 source found; 2 song could not be matched/);
  assert.match(body.innerHTML, /data-command="update-library">Retry missing sources/);
});

test("audiobook chapter collections are on by default and can be switched off", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="true" data-toggle="audiobookChapters"/);
  assert.doesNotMatch(body.innerHTML, /data-toggle="audiobookChapterProgress"/);
  const toggle = new Element();
  toggle.dataset.toggle = "audiobookChapters";
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ audiobookChapters: false }]);
});

test("audiobook media-button seeking is on by default and can be switched off", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="true" data-toggle="audiobookMediaButtonsSeek"/);
  const toggle = new Element();
  toggle.dataset.toggle = "audiobookMediaButtonsSeek";
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ audiobookMediaButtonsSeek: false }]);
});

test("library update errors group affected songs and distinguish failed checks", () => {
  const { body, context } = setup();
  context.state.libraryUpdateStatus = { version: 1, latestVersion: 2, linked: 7, eligible: 3, pending: 2 };
  context.state.libraryUpdateResult = {
    found: 7, unresolved: 1, failed: 2, cancelled: false, status: context.state.libraryUpdateStatus,
    errors: [
      { title: "Hutt", message: "YouTube did not provide a usable audio format. Try again later." },
      { title: "Kismat", message: "YouTube did not provide a usable audio format. Try again later." },
    ],
  };
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /7 source found; 1 song could not be matched\. 2 song could not be fully checked and can be retried/);
  assert.match(body.innerHTML, /no suitable YouTube match is found/);
  assert.match(body.innerHTML, /usable audio format\. Try again later\.<br>Hutt, Kismat/);
  assert.equal(body.innerHTML.match(/usable audio format/g)?.length, 1);
  assert.match(body.innerHTML, /data-command="update-library">Resume update/);
});

test("automatic collections are shown by default and the toggle saves both choices", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="true" data-toggle="showAutomaticCollections"/);
  const toggle = new Element();
  toggle.dataset.toggle = "showAutomaticCollections";
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ showAutomaticCollections: false }, { showAutomaticCollections: true }]);
});

test("generated playlist length is shown in library settings and saves a bounded count", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /Generated playlist length/);
  assert.match(body.innerHTML, /min="1" max="100" step="1" value="50" data-setting-number="generatedPlaylistSongs"/);
  const input = { dataset: { settingNumber: "generatedPlaylistSongs" }, value: "75" };
  body.dispatch("change", { target: input });
  input.value = "150";
  body.dispatch("change", { target: input });
  assert.equal(input.value, "100");
  input.value = "0";
  body.dispatch("change", { target: input });
  assert.equal(input.value, "1");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.saved, [
    { generatedPlaylistSongs: 75 }, { generatedPlaylistSongs: 100 }, { generatedPlaylistSongs: 1 },
  ]);
});

test("audiobooks are excluded from automatic collections by default and the toggle saves both choices", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="audiobooksInAutomaticCollections"/);
  const toggle = new Element();
  toggle.dataset.toggle = "audiobooksInAutomaticCollections";
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved, [
    { audiobooksInAutomaticCollections: true }, { audiobooksInAutomaticCollections: false },
  ]);
});

test("mini player settings are desktop-only and save both preferences", async () => {
  for (const [device, androidPlatform, visible] of [
    ["desktop", false, true],
    ["linuxPhone", false, false],
    ["android", true, false],
    ["desktop", true, false],
  ]) {
    const { body } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    assert.equal(body.innerHTML.includes('data-settings-page="mini-player"'), visible);
  }

  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="miniShowShuffleRepeat"/);
  assert.match(body.innerHTML, /aria-checked="true" data-toggle="miniCoverBackground"/);
  for (const key of ["miniShowShuffleRepeat", "miniCoverBackground"]) {
    const toggle = new Element();
    toggle.dataset.toggle = key;
    body.dispatch("click", { target: toggle });
  }
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ miniShowShuffleRepeat: true }, { miniCoverBackground: false }]);
});

test("audiobook percentage placement is retained when percentage progress is disabled", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /data-toggle="audiobookProgressPercentage"/);
  assert.equal(body.placement.disabled, true);
  const toggle = new Element();
  toggle.dataset.toggle = "audiobookProgressPercentage";
  body.dispatch("click", { target: toggle });
  assert.equal(body.placement.disabled, false);
  body.dispatch("click", { target: body.placement });
  body.dispatch("click", { target: toggle });
  assert.equal(body.placement.disabled, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.saved, [
    { audiobookProgressPercentage: true },
    { audiobookPercentageOnElapsed: true },
    { audiobookProgressPercentage: false },
  ]);
  assert.equal(context.state.settings.audiobookPercentageOnElapsed, true);
});

test("audiobook identification and rewind settings save their controls", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /data-settings-page="audiobooks"/);
  assert.match(body.innerHTML, /value="30" data-setting-number="audiobookRewindSeconds" disabled/);
  assert.match(body.innerHTML, /Identify audiobooks[\s\S]*Minimum length[\s\S]*<h3 class="settings-title">Audiobooks/);
  assert.match(body.innerHTML, /value="120" data-setting-number="audiobookMinMinutes"/);
  assert.doesNotMatch(body.innerHTML, /Long recordings only/);
  const master = new Element();
  master.dataset.toggle = "audiobookRewindEnabled";
  const length = new Element();
  length.dataset.toggle = "audiobookIdentifyByLength";
  body.dispatch("click", { target: master });
  body.dispatch("click", { target: length });
  const seconds = { dataset: { settingNumber: "audiobookRewindSeconds" }, value: "500" };
  body.dispatch("change", { target: seconds });
  assert.equal(seconds.value, "300");
  const minutes = { dataset: { settingNumber: "audiobookMinMinutes" }, value: "0" };
  body.dispatch("change", { target: minutes });
  assert.equal(minutes.value, "1");
  const extensions = { dataset: { settingExtensions: "" }, value: ".M4B, mp3, MP3" };
  body.dispatch("change", { target: extensions });
  assert.equal(extensions.value, "m4b, mp3");
  body.dispatch("click", { target: master });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.saved, [
    { audiobookRewindEnabled: true },
    { audiobookIdentifyByLength: true },
    { audiobookRewindSeconds: 300 },
    { audiobookMinMinutes: 1 },
    { audiobookExtensions: ["m4b", "mp3"] },
    { audiobookRewindEnabled: false },
  ]);
});

test("audiobook matching choices use the segmented control and save changes", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /data-audiobook-match="all" aria-pressed="true">All/);
  assert.match(body.innerHTML, /data-audiobook-match="any" aria-pressed="false">Any/);
  assert.match(body.innerHTML, /data-audiobook-match="one" aria-pressed="false">One/);
  assert.match(body.innerHTML, /data-audiobook-match="off" aria-pressed="false">Off/);
  const buttons = ["all", "any", "one", "off"].map((value) => {
    const button = new Element();
    button.dataset.audiobookMatch = value;
    return button;
  });
  const group = { querySelectorAll: () => buttons };
  for (const button of buttons) button.group = group;
  body.dispatch("click", { target: buttons[1] });
  assert.equal(buttons[1].getAttribute("aria-pressed"), "true");
  body.dispatch("click", { target: buttons[2] });
  body.dispatch("click", { target: buttons[3] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.saved, [{ audiobookMatchMode: "any" }, { audiobookMatchMode: "one" }, { audiobookMatchMode: "off" }]);
  assert.equal(buttons[1].getAttribute("aria-pressed"), "false");
  assert.equal(buttons[2].getAttribute("aria-pressed"), "false");
  assert.equal(buttons[3].getAttribute("aria-pressed"), "true");
});

test("audiobook processing exceptions save independently", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="audiobookIgnoreEq"/);
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="audiobookIgnoreNormalisation"/);
  for (const key of ["audiobookIgnoreEq", "audiobookIgnoreNormalisation"]) {
    const toggle = new Element();
    toggle.dataset.toggle = key;
    body.dispatch("click", { target: toggle });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(context.saved, [
    { audiobookIgnoreEq: true },
    { audiobookIgnoreNormalisation: true },
  ]);
});

test("listening-record transfers honor cancellation and confirm replacement", async () => {
  const { body, context } = setup();
  context.analytics = Promise.resolve({ path: "analytics.db", plays: 0 });
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /data-command="import-analytics"/);
  assert.match(body.innerHTML, /data-command="export-analytics"/);
  const command = (name) => {
    const button = new Element();
    button.dataset.command = name;
    body.dispatch("click", { target: button });
  };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  command("export-analytics");
  await tick();
  assert.deepEqual(context.transfer, []);
  context.exportPath = "backup.waveanalytics";
  command("export-analytics");
  await tick();
  assert.deepEqual(context.transfer, ["prepare", ["export", "backup.waveanalytics"]]);
  context.importPath = "backup.waveanalytics";
  command("import-analytics");
  await tick();
  assert.equal(context.transfer.length, 2);
  context.confirm = true;
  command("import-analytics");
  await tick();
  assert.deepEqual(context.transfer.slice(2), ["prepare", ["import", "backup.waveanalytics"], "refresh"]);
  assert.equal(context.notice, "Listening record imported.");
});

test("diagnostic controls reflect active, retained and automatically stopped recordings", async () => {
  for (const device of ["desktop", "android", "linuxPhone"]) {
    const { body, context } = setup(device, device === "android");
    mountSettings();
    openSettings();
    assert.match(body.innerHTML, /CPU diagnostic/);
    assert.match(body.innerHTML, /Recording is inactive/);
    assert.match(body.innerHTML, /data-command="diagnostic-start">Start/);
    assert.match(body.innerHTML, /data-command="diagnostic-export" disabled/);
    context.diagnostics.status = { ...context.diagnostics.status, active: true, available: true };
    context.notifyDiagnostics();
    assert.match(body.innerHTML, /Recording is active/);
    assert.match(body.innerHTML, /data-command="diagnostic-stop">Stop/);
    assert.match(body.innerHTML, /data-command="diagnostic-delete" disabled/);
    context.diagnostics.status = { ...context.diagnostics.status, active: false, bytes: 2048 };
    context.diagnostics.automaticStop = true;
    context.notifyDiagnostics();
    assert.match(body.innerHTML, /Recording stopped automatically and is retained/);
    assert.match(body.innerHTML, /data-command="diagnostic-start" disabled/);
    assert.match(body.innerHTML, /data-command="diagnostic-export">Export/);
    const button = new Element();
    button.dataset.command = "diagnostic-delete";
    body.dispatch("click", { target: button });
    await Promise.resolve();
    assert.deepEqual(context.diagnosticActions, []);
    context.confirm = true;
    body.dispatch("click", { target: button });
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(context.diagnosticActions, ["delete"]);
  }
});

test("deleting a CPU diagnostic keeps settings and its saved changes open", async () => {
  for (const device of ["desktop", "android", "linuxPhone"]) {
    const { body, dialog, context, elements } = setup(device, device === "android");
    context.realDialogs = true;
    context.diagnostics.status.available = true;
    const timers = new Map();
    let timerId = 0;
    window.setTimeout = (callback) => { timers.set(++timerId, callback); return timerId; };
    window.clearTimeout = (id) => timers.delete(id);
    const flush = () => {
      for (const [id, callback] of [...timers]) {
        timers.delete(id);
        callback();
      }
    };
    mountConfirm();
    mountSettings();
    openSettings();
    const toggle = new Element();
    toggle.dataset.toggle = "resumeOnLaunch";
    body.dispatch("click", { target: toggle });
    body.scrollTop = 450;
    body.dispatch("scroll");
    const button = new Element();
    button.dataset.command = "diagnostic-delete";

    body.dispatch("click", { target: button });
    assert.equal(elements["confirm-dialog"].open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
    elements["confirm-cancel"].dispatch("click");
    flush();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dialog.open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
    assert.deepEqual(context.diagnosticActions, []);

    body.dispatch("click", { target: button });
    elements["confirm-accept"].dispatch("click");
    flush();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(context.diagnosticActions, ["delete"]);
    assert.equal(context.notice, "CPU diagnostic deleted.");
    assert.equal(dialog.open, true);
    assert.equal(dialog.classList.contains("is-closed"), false);
    assert.equal(body.scrollTop, 450);
    assert.match(body.innerHTML, /Recording is inactive/);
    assert.match(body.innerHTML, /data-command="diagnostic-delete" disabled/);
    assert.deepEqual(context.saved, [{ resumeOnLaunch: true }]);

    const otherModal = () => {};
    claimOverlay(otherModal, "modal");
    assert.equal(dialog.open, false);
    assert.equal(dialog.classList.contains("is-closed"), false);
    releaseOverlay(otherModal, "modal");
    flush();
  }
});

test("a different modal dismisses both the CPU confirmation and settings", async () => {
  const { body, dialog, context, elements } = setup();
  context.realDialogs = true;
  context.diagnostics.status.available = true;
  const timers = new Map();
  let timerId = 0;
  window.setTimeout = (callback) => { timers.set(++timerId, callback); return timerId; };
  window.clearTimeout = (id) => timers.delete(id);
  const flush = () => {
    for (const [id, callback] of [...timers]) {
      timers.delete(id);
      callback();
    }
  };
  mountConfirm();
  mountSettings();
  openSettings();
  const button = new Element();
  button.dataset.command = "diagnostic-delete";
  body.dispatch("click", { target: button });
  assert.equal(elements["confirm-dialog"].open, true);
  assert.equal(dialog.classList.contains("is-closed"), false);
  const otherModal = () => {};
  claimOverlay(otherModal, "modal");
  flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements["confirm-dialog"].open, false);
  assert.equal(dialog.classList.contains("is-closed"), true);
  assert.deepEqual(context.diagnosticActions, []);
  releaseOverlay(otherModal, "modal");
  flush();
});

test("shuffle modes appear in playback settings and save the selected mode", async () => {
  for (const [device, androidPlatform] of [["desktop", false], ["android", true]]) {
    const { body, context } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    for (const mode of ["no-repeats", "true-random", "true-random-all", "artist-mix", "album-order", "genre-order", "artist-order"]) {
      assert.ok(body.innerHTML.includes(`data-shuffle-mode="${mode}"`));
    }
    assert.match(body.innerHTML, /data-shuffle-mode="no-repeats" aria-pressed="true"/);
    const choice = new Element();
    choice.dataset.shuffleMode = "true-random-all";
    body.dispatch("click", { target: choice });
    await Promise.resolve();
    assert.deepEqual(context.saved, [{ shuffleMode: "true-random-all" }]);
  }
});

test("Discord presence appears on desktop and Linux phones, not Android", () => {
  for (const [device, androidPlatform, visible] of [
    ["desktop", false, true],
    ["linuxPhone", false, true],
    ["android", false, false],
    ["android", true, false],
    ["desktop", true, false],
    ["linuxPhone", true, false],
  ]) {
    const { body } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    assert.equal(body.innerHTML.includes('data-toggle="discordPresence"'), visible);
    assert.equal(body.innerHTML.includes('data-toggle="discordShareCovers"'), false);
    if (visible) {
      assert.match(body.innerHTML, /Show the song on your Discord profile/);
      assert.doesNotMatch(body.innerHTML, /the way Spotify does/);
    }
    assert.match(body.innerHTML, /data-toggle="systemMediaControls"/);
    assert.match(body.innerHTML, /data-toggle="normalizeVolume"/);
  }
});

test("background playback is an Android-only setting and saves both choices", async () => {
  for (const [device, androidPlatform, visible] of [
    ["desktop", false, false],
    ["linuxPhone", false, false],
    ["android", false, true],
    ["desktop", true, true],
  ]) {
    const { body } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    assert.equal(body.innerHTML.includes('data-toggle="backgroundPlayback"'), visible);
    if (visible) assert.match(body.innerHTML, /aria-checked="true" data-toggle="backgroundPlayback"/);
  }

  const { body, context } = setup("android", true);
  mountSettings();
  openSettings();
  const toggle = new Element();
  toggle.dataset.toggle = "backgroundPlayback";
  body.dispatch("click", { target: toggle });
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ backgroundPlayback: false }]);
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved[1], { backgroundPlayback: true });
});

test("stopping playback on close is Android-only and saves both choices", async () => {
  for (const [device, androidPlatform, visible] of [
    ["desktop", false, false],
    ["linuxPhone", false, false],
    ["android", false, true],
    ["desktop", true, true],
  ]) {
    const { body } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    assert.equal(body.innerHTML.includes('data-toggle="stopPlaybackOnClose"'), visible);
    if (visible) assert.match(body.innerHTML, /aria-checked="true" data-toggle="stopPlaybackOnClose"/);
  }

  const { body, context } = setup("android", true);
  delete context.state.settings.stopPlaybackOnClose;
  mountSettings();
  openSettings();
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="stopPlaybackOnClose"/);
  const toggle = new Element();
  toggle.dataset.toggle = "stopPlaybackOnClose";
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ stopPlaybackOnClose: true }, { stopPlaybackOnClose: false }]);
});

test("headphone boost is Android-only and can be switched off", async () => {
  for (const [device, androidPlatform, visible] of [
    ["desktop", false, false],
    ["linuxPhone", false, false],
    ["android", false, true],
    ["desktop", true, true],
  ]) {
    const { body } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    assert.equal(body.innerHTML.includes('data-toggle="headphoneBoost"'), visible);
    if (visible) assert.match(body.innerHTML, /aria-checked="true" data-toggle="headphoneBoost"/);
  }

  const { body, context } = setup("android", true);
  mountSettings();
  openSettings();
  const toggle = new Element();
  toggle.dataset.toggle = "headphoneBoost";
  body.dispatch("click", { target: toggle });
  await Promise.resolve();
  assert.deepEqual(context.saved, [{ headphoneBoost: false }]);
});

test("the local API developer setting is available on every platform and off by default", () => {
  for (const [device, androidPlatform] of [
    ["desktop", false],
    ["linuxPhone", false],
    ["android", false],
    ["android", true],
    ["desktop", true],
  ]) {
    const { body } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    assert.match(body.innerHTML, /<h3 class="settings-title">Developer<\/h3>/);
    assert.match(body.innerHTML, /aria-checked="false" data-toggle="localApiEnabled"/);
    assert.ok(body.innerHTML.indexOf(">Developer</h3>") < body.innerHTML.indexOf(">Updates</h3>"));
  }
});

test("the local API toggle automatically persists only the changed setting", async () => {
  for (const [device, androidPlatform] of [["desktop", false], ["android", true]]) {
    const { body, context } = setup(device, androidPlatform);
    mountSettings();
    openSettings();
    const toggle = new Element();
    toggle.dataset.toggle = "localApiEnabled";
    body.dispatch("click", { target: toggle });
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    await Promise.resolve();
    assert.deepEqual(context.saved, [{ localApiEnabled: true }]);

    body.dispatch("click", { target: toggle });
    await Promise.resolve();
    assert.deepEqual(context.saved[1], { localApiEnabled: false });
  }
});

test("pending changes survive rapid toggles, refreshes and reopening", async () => {
  const { body, context, elements } = setup();
  context.state.settings.resumeOnLaunch = false;
  const writes = [];
  context.saveHandler = () => new Promise((resolve) => writes.push(resolve));
  mountSettings();
  openSettings();
  const toggle = new Element();
  toggle.dataset.toggle = "resumeOnLaunch";
  body.dispatch("click", { target: toggle });
  body.dispatch("click", { target: toggle });
  assert.deepEqual(context.saved, [{ resumeOnLaunch: true }, { resumeOnLaunch: false }]);
  context.notify();
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="resumeOnLaunch"/);
  elements["settings-close"].dispatch("click");
  openSettings();
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="resumeOnLaunch"/);
  writes[0](true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="resumeOnLaunch"/);
  writes[1](true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="resumeOnLaunch"/);
});

test("a failed automatic save restores the persisted setting", async () => {
  const { body, context } = setup();
  context.state.settings.resumeOnLaunch = false;
  let finish;
  context.saveHandler = () => new Promise((resolve) => { finish = resolve; });
  mountSettings();
  openSettings();
  const toggle = new Element();
  toggle.dataset.toggle = "resumeOnLaunch";
  body.dispatch("click", { target: toggle });
  context.notify();
  assert.equal(toggle.getAttribute("aria-checked"), "true");
  finish(false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.match(body.innerHTML, /aria-checked="false" data-toggle="resumeOnLaunch"/);
});

test("checking updates stays in settings until an available update is selected", async () => {
  for (const device of ["desktop", "android"]) {
    const { body, dialog, context } = setup(device, device === "android");
    context.state.settings.autoUpdate = true;
    mountSettings();
    openSettings();
    const button = new Element();
    button.dataset.command = "check-update";

    body.dispatch("click", { target: button });
    await Promise.resolve();
    assert.equal(context.updateChecks, 1);
    assert.equal(context.updateOpens, 0);
    assert.equal(dialog.open, true);
    assert.match(body.innerHTML, /up to date/);

    context.checkResult = { version: "0.4.0" };
    body.dispatch("click", { target: button });
    await Promise.resolve();
    assert.equal(context.updateChecks, 2);
    assert.equal(context.updateOpens, 0);
    assert.match(body.innerHTML, /Update to 0.4.0/);

    body.dispatch("click", { target: button });
    assert.equal(context.updateChecks, 2);
    assert.equal(context.updateOpens, 1);
  }
});

test("slot menus stay open without rebuilding or scrolling the settings body", () => {
  const { body, dialog, context } = setup();
  mountSettings();
  openSettings();
  body.scrollTop = 1200;
  body.dispatch("scroll");
  const trigger = body.slots[0];
  trigger.focus();
  const renders = body.renders;

  body.dispatch("click", { target: trigger });
  assert.equal(body.renders, renders);
  assert.equal(body.scrollTop, 1200);
  assert.equal(document.activeElement, trigger);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.ok(body.picker.choices.some((choice) => choice.value === "play-pause"));
  assert.equal(context.placements[0].anchor, trigger);

  context.state.skipped = 3;
  context.notify();
  assert.equal(body.renders, renders);
  assert.ok(body.picker);
  body.dispatch("scroll");
  assert.ok(body.picker);

  dialog.dispatch("cancel", { preventDefault() {} });
  assert.equal(body.picker, null);
  assert.equal(body.scrollTop, 1200);
  assert.equal(body.renders, renders + 1);
  assert.equal(document.activeElement, body.slots[0]);
  assert.match(body.innerHTML, /3 non-audio files skipped/);
});

test("selecting a slot saves it, keeps the scroll position and captures snap slots", async () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  body.scrollTop = 1100;
  body.dispatch("scroll");

  body.dispatch("click", { target: body.slots[8] });
  context.chooseSlot("snap-window-size");
  assert.deepEqual(context.captured, [8]);
  assert.equal(body.scrollTop, 1100);
  assert.equal(body.picker, null);
  assert.equal(document.activeElement, body.slots[8]);
  assert.match(body.innerHTML, /Snap to saved window size/);
  await Promise.resolve();
  assert.equal(context.saved[0].shortcutSlots[8], "snap-window-size");
  assert.equal(body.scrollTop, 1100);
});

test("new actions can be selected without changing the other saved slots", async () => {
  const { body, context } = setup();
  const slots = ["play-pause", "next", "previous", "mute", "toggle-queue", "focus-search", "open-swell", "cycle-accent", "snap-window"];
  context.state.settings.shortcutSlots = [...slots];
  mountSettings();
  openSettings();
  body.dispatch("click", { target: body.slots[2] });
  const values = body.picker.choices.map((choice) => choice.value);
  for (const action of [
    "open-song-editor", "open-track-editor", "add-current-to-playlist", "replace-current-cover",
    "like-current", "jump-to-time", "seek-back", "seek-forward", "volume-up", "volume-down",
    "open-bookmarks", "open-current-bookmarks", "open-settings", "open-theme", "open-eq",
    "toggle-eq", "toggle-normalisation",
  ]) assert.ok(values.includes(action), action);
  context.chooseSlot("open-song-editor");
  await Promise.resolve();
  slots[2] = "open-song-editor";
  assert.deepEqual(context.saved[0].shortcutSlots, slots);
  assert.match(body.innerHTML, /Edit current audio and lyrics/);
  assert.deepEqual(context.captured, []);
});

test("switching slots and scrolling dismiss the current picker", () => {
  const { body, context } = setup();
  mountSettings();
  openSettings();
  body.scrollTop = 1000;
  body.dispatch("scroll");

  const first = body.slots[0];
  const second = body.slots[1];
  body.dispatch("click", { target: first });
  body.dispatch("click", { target: second });
  assert.equal(first.getAttribute("aria-expanded"), "false");
  assert.equal(second.getAttribute("aria-expanded"), "true");
  assert.ok(body.picker.choices.some((choice) => choice.value === "play-pause"));

  context.notify();
  body.scrollTop = 1050;
  body.dispatch("scroll");
  assert.equal(body.picker, null);
  assert.equal(body.scrollTop, 1050);
  assert.equal(body.slots[1].getAttribute("aria-expanded"), "false");
});
