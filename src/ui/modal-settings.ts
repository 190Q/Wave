import { forgetCaptured, prepareAnalyticsTransfer } from "../lib/analytics";
import { AUDIO_EXTENSION_SUGGESTIONS } from "../lib/audio-extensions";
import { AUDIOBOOK_MINUTES_MAX, AUDIOBOOK_MINUTES_MIN, audiobookExtensions } from "../lib/audiobook-identification";
import { REWIND_SECONDS_MAX, REWIND_SECONDS_MIN } from "../lib/audiobook";
import { visibleCollections } from "../lib/collections";
import { device, isAndroidPlatform, titlebarVisible } from "../lib/device";
import {
  changeDiagnostics,
  diagnosticView,
  exportDiagnostics,
  refreshDiagnosticStatus,
  subscribeDiagnostics,
  type DiagnosticView,
} from "../lib/diagnostics";
import { escapeHtml, formatTotalDuration, plural } from "../lib/format";
import { remainingLabel } from "../lib/progress";
import { effectiveAutomixSampleRate } from "../lib/automix";
import { createProfile, currentProfiles, deleteProfile, renameProfile, reorderProfiles, setProfilePicture, subscribeProfiles } from "../lib/profiles";
import { FONT_OPTIONS, fontCandidates, importFont, importedFontName, subscribeFonts, type FontCandidate } from "../lib/fonts";
import {
  analyticsStats,
  analyticsSwell,
  clearAnalytics,
  exportAnalytics,
  importAnalytics,
  openLibraryFolder,
  pickAnalyticsExport,
  pickAnalyticsImport,
  resetWindowGeometry,
} from "../lib/ipc";
import { swellWindow } from "../lib/swell";
import { SLOT_COUNT } from "../lib/keybinds";
import { SEARCH_ALGORITHMS } from "../lib/search";
import {
  captureWindowSlot,
  cancelLibraryUpdate,
  checkForUpdates,
  exportCollection,
  fixTagsAndCovers,
  getState,
  jobRunning,
  profileSwitchInProgress,
  refreshAnalytics,
  refreshLibraryUpdateStatus,
  rescanLibrary,
  setNotice,
  subscribe,
  switchProfile,
  updateLibrary,
  updateSettings,
  usesNativePlayback,
  type AppState,
} from "../lib/state";
import type {
  AnalyticsStats,
  AutomixBeatMode,
  AutomixContextKind,
  AutomixFadeCurve,
  AutomixFadeMode,
  AutomixSampleRate,
  AutomixSettings,
  AutomixTransitionType,
  AudiobookMatchMode,
  FontChoice,
  LibraryInfo,
  ReduceMotionMode,
  SearchAlgorithm,
  Settings,
  ShuffleMode,
  SwellSummary,
} from "../types";
import { createPanel } from "./drop";
import { openBookmarks } from "./modal-bookmarks";
import { openDuplicateReview } from "./modal-duplicates";
import { confirmDialog, promptDialog } from "./popup-confirm";
import { mountCollectionPicker } from "./collection-picker";
import { openEq } from "./page-equaliser";
import { dialogFits } from "./fit";
import { fillIcons } from "./icons";
import { highlightHtml } from "./highlight";
import { animateNavigation, onHorizontalSwipe } from "./modal-navigation";
import { openMenu, type MenuPoint } from "./popup-menu";
import { claimOverlay, listenForBackdropPress, releaseOverlay, withOverlayOpen } from "./overlay-coordinator";
import { createSelector } from "./selector";
import { paintChoice, placeSegmentThumb, segmentedHtml } from "./segmented";
import { actionSlotsHtml, SHORTCUT_FILTERS, shortcutResultsHtml, slotChoices, type ShortcutFilter } from "./shortcuts-settings";
import { mountSuggestionPicker } from "./suggestion-picker";
import { paintSwitch } from "./switch";
import { openTheme } from "./modal-theme";
import { openUpdate } from "./modal-update";
import { pathLinkHtml } from "./path-links";
import { mountPluginSettings } from "./plugin-settings";

const DIALOG_MS = 220;
const SEGMENT_CHOICE_MS = 280;
const SWITCH_REFRESH_MS = 250;
const PROFILE_HOLD_MS = 500;
const PROFILE_HOLD_SLOP = 10;
const GENERATED_PLAYLIST_SONGS_MIN = 1;
const GENERATED_PLAYLIST_SONGS_MAX = 100;
const NAVIGATION_KEY = "wave:settings-navigation";
const AUTOMIX_NUMBER_BOUNDS: Record<string, [number, number]> = {
  durationMs: [0, 12000],
  fadeInMs: [0, 12000],
  fadeOutMs: [0, 12000],
  transitionLeadMs: [0, 12000],
  silenceThresholdDb: [-90, -10],
  minSilenceMs: [50, 10000],
  maxLeadingSilenceMs: [0, 30000],
  maxTrailingSilenceMs: [0, 30000],
  tempoTolerancePercent: [1, 50],
  beatConfidencePercent: [0, 100],
  mixLengthBeats: [1, 64],
  shortTrackLimitMs: [0, 180000],
};

const AUTOMIX_TRANSITION_OPTIONS: { value: AutomixTransitionType; label: string }[] = [
  { value: "remove-silence-crossfade", label: "Remove silence, then crossfade" },
  { value: "remove-silence", label: "Remove silence only" },
  { value: "crossfade", label: "Crossfade" },
  { value: "fade-then-cut", label: "Fade out, then cut" },
];

const AUTOMIX_FADE_OPTIONS: { value: AutomixFadeMode; label: string }[] = [
  { value: "none", label: "No fade" },
  { value: "default", label: "300 ms" },
  { value: "advanced", label: "Advanced fade" },
];

const AUTOMIX_CURVE_OPTIONS: { value: AutomixFadeCurve; label: string }[] = [
  { value: "equal-power", label: "Equal power" },
  { value: "smoothstep", label: "Smooth" },
  { value: "linear", label: "Linear" },
];

const AUTOMIX_BEAT_OPTIONS: { value: AutomixBeatMode; label: string }[] = [
  { value: "frequent-subtle", label: "Frequent and subtle" },
  { value: "rare-pronounced", label: "Rarer and more pronounced" },
  { value: "custom", label: "Custom" },
  { value: "off", label: "Off" },
];

const AUTOMIX_CONTEXT_OPTIONS: { value: Exclude<AutomixContextKind, "track">; label: string }[] = [
  { value: "album", label: "Album" },
  { value: "artist", label: "Artist" },
  { value: "genre", label: "Genre" },
  { value: "playlist", label: "Playlist ID" },
];

const AUTOMIX_SAMPLE_RATE_OPTIONS: { value: AutomixSampleRate; label: string }[] = [
  { value: "automatic", label: "Automatic" },
  { value: "not-converted", label: "Not converted" },
  { value: "44100", label: "44.1 kHz" },
  { value: "48000", label: "48 kHz" },
  { value: "88200", label: "88.2 kHz" },
  { value: "96000", label: "96 kHz" },
  { value: "176400", label: "176.4 kHz" },
  { value: "192000", label: "192 kHz" },
];

/** The settings that are plain on/off switches. */
type ToggleKey =
  | "resumeOnLaunch"
  | "resumeCollections"
  | "showAutomaticCollections"
  | "audiobooksInAutomaticCollections"
  | "generatedPlaylistRequireYoutubeMatch"
  | "audiobookIdentifyByGenre"
  | "audiobookIdentifyByLength"
  | "audiobookChapters"
  | "audiobookChaptersEnabled"
  | "audiobookShowShuffleRepeat"
  | "audiobookMediaButtonsSeek"
  | "audiobookProgressPercentage"
  | "audiobookPercentageOnElapsed"
  | "audiobookRewindEnabled"
  | "audiobookIgnoreEq"
  | "audiobookIgnoreNormalisation"
  | "backgroundPlayback"
  | "stopPlaybackOnClose"
  | "headphoneBoost"
  | "rememberWindow"
  | "showTitlebar"
  | "miniShowShuffleRepeat"
  | "miniCoverBackground"
  | "normalizeVolume"
  | "trimTrailingSilence"
  | "analyticsEnabled"
  | "systemMediaControls"
  | "discordPresence"
  | "localApiEnabled"
  | "autoUpdate";

type AutomixToggleKey =
  | "linkFades"
  | "automaticNext"
  | "manualSkip"
  | "queueJump"
  | "preserveSameAlbum"
  | "preserveSameArtist"
  | "preserveShuffledAlbum";

const MOTION_OPTIONS: { value: ReduceMotionMode; label: string }[] = [
  { value: "system", label: "System" },
  { value: "on", label: "Reduce" },
  { value: "off", label: "Full" },
];

const AUDIOBOOK_MATCH_OPTIONS: { value: AudiobookMatchMode; label: string }[] = [
  { value: "all", label: "All" },
  { value: "any", label: "Any" },
  { value: "one", label: "One" },
  { value: "off", label: "Off" },
];

const SHUFFLE_OPTIONS: { value: ShuffleMode; label: string; description: string }[] = [
  { value: "no-repeats", label: "No Repeats", description: "Play each song once in a random order." },
  { value: "true-random", label: "True Random", description: "Pick each queue slot independently, so songs can repeat." },
  { value: "true-random-all", label: "True Random (All Songs)", description: "Keep picking randomly until every song has appeared. Songs can repeat, making the queue longer." },
  { value: "artist-mix", label: "Artist Mix", description: "Spread songs by the same artist apart where possible." },
  { value: "album-order", label: "Album Order", description: "Shuffle albums while keeping their songs in disc and track order." },
  { value: "genre-order", label: "Genre Order", description: "Shuffle genres while keeping songs in their original order." },
  { value: "artist-order", label: "Artist Order", description: "Shuffle artists while keeping songs in their original order." },
];

const CATEGORIES = [
  { id: "profiles", label: "Profiles", hint: "Switch and manage profiles", icon: "profile" },
  { id: "playback", label: "Playback", hint: "Sound and now playing", icon: "play" },
  { id: "appearance", label: "Appearance", hint: "Theme, fonts and motion", icon: "theme" },
  { id: "window", label: "Window", hint: "Size and position", icon: "maximise", desktopOnly: true },
  { id: "mini-player", label: "Mini player", hint: "Controls and background", icon: "play", desktopOnly: true },
  { id: "library", label: "Library", hint: "Folder and playlists", icon: "folder" },
  { id: "audiobooks", label: "Audiobooks", hint: "Identification and playback", icon: "library" },
  { id: "swell", label: "Wave Swell", hint: "Listening record", icon: "swell" },
  { id: "shortcuts", label: "Shortcuts", hint: "Keyboard and mouse", icon: "eq", desktopOnly: true },
  { id: "action-slots", label: "Action slots", hint: "Assign shortcut actions", icon: "grip", desktopOnly: true },
  { id: "search", label: "Search", hint: "Matching algorithm", icon: "search" },
  { id: "automix", label: "Automix", hint: "Track fading and transitions", icon: "repeat" },
  { id: "plugins", label: "Plugins", hint: "Install and manage plugins", icon: "plugin" },
  { id: "developer", label: "Developer", hint: "API and diagnostics", icon: "settings" },
  { id: "updates", label: "Updates", hint: "Version and update checks", icon: "repeat" },
] as const;

type Category = (typeof CATEGORIES)[number]["id"];

/** Set while the settings panel is mounted, so a shortcut can open it. */
let openSettingsPanel: (() => void) | null = null;

/** Opens the settings dialog, the same as pressing its button. */
export function openSettings(): void {
  openSettingsPanel?.();
}

function automixSelectorButton(
  ariaLabel: string,
  dataAttribute: string,
  value: string,
  label: string,
  extraAttributes = "",
): string {
  return `<button class="selector-trigger automix-selector-trigger" type="button" ${dataAttribute} data-value="${escapeHtml(value)}" ${extraAttributes} aria-label="${escapeHtml(ariaLabel)}" aria-expanded="false">
    <span class="selector-label">${escapeHtml(label)}</span><span class="sort-chevron" aria-hidden="true"></span>
  </button>`;
}

async function profilePicture(file: File): Promise<string> {
  if (file.size > 32 * 1024 * 1024) throw new Error("The picture is larger than 32 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 256 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("The picture could not be read.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

function miniPlayerHtml(settings: Settings): string {
  return section(
    "Mini player",
    `${toggleRow(
      "miniShowShuffleRepeat",
      "Show shuffle and repeat",
      "Show the shuffle and repeat buttons in the mini player.",
      settings.miniShowShuffleRepeat,
    )}
    ${toggleRow(
      "miniCoverBackground",
      "Cover background",
      "Show the current cover behind the mini player. Songs without a cover use the colour background.",
      settings.miniCoverBackground,
    )}`,
  );
}

function audiobooksHtml(settings: Settings): string {
  return section(
    "Identify audiobooks",
    `<div class="settings-row is-segmented">
      <div class="settings-text">
        <span class="settings-label">Match rules</span>
        <span class="settings-hint">All requires every enabled rule. Any requires at least one. One requires exactly one. Off disables identification. If no rules are enabled, no tracks match.</span>
      </div>
      ${segmentedHtml("Match audiobook rules", "audiobook-match", settings.audiobookMatchMode, AUDIOBOOK_MATCH_OPTIONS)}
    </div>
    ${toggleRow(
      "audiobookIdentifyByGenre",
      "Audiobook genre",
      "Matches tracks with audiobook in their genre tag.",
      settings.audiobookIdentifyByGenre,
    )}
    <div class="settings-row is-stacked">
      <label class="settings-label" for="audiobook-extensions">File extensions</label>
      <span class="settings-hint">Separate extensions with commas; type or choose each one. A file matches this rule if its extension is listed. Leave empty to disable this rule. Suggestions do not add support for importing other formats.</span>
      <input class="import-input" id="audiobook-extensions" type="text" data-setting-extensions
        value="${escapeHtml(settings.audiobookExtensions.join(", "))}" placeholder="m4b, mp3"
        role="combobox" aria-autocomplete="list" aria-expanded="false"
        autocomplete="off" autocapitalize="none" spellcheck="false">
    </div>
    ${toggleRow(
      "audiobookIdentifyByLength",
      "Identify by length",
      "Matches tracks at least as long as the minimum length.",
      settings.audiobookIdentifyByLength,
    )}
    <div class="settings-row">
      <div class="settings-text">
        <label class="settings-label" for="audiobook-minutes">Minimum length</label>
        <span class="settings-hint">Between ${AUDIOBOOK_MINUTES_MIN} and ${AUDIOBOOK_MINUTES_MAX} minutes.</span>
      </div>
      <div class="settings-number">
        <input id="audiobook-minutes" type="number" inputmode="numeric" min="${AUDIOBOOK_MINUTES_MIN}" max="${AUDIOBOOK_MINUTES_MAX}" step="1" value="${settings.audiobookMinMinutes}" data-setting-number="audiobookMinMinutes">
        <span>min</span>
      </div>
    </div>`,
  ) + section(
    "Bookmarks",
    `<div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Audiobook bookmarks</span>
        <span class="settings-hint">View and manage saved audiobook positions.</span>
      </div>
      <button class="pill" type="button" data-command="open-bookmarks">Open</button>
    </div>`,
  ) + section(
    "Audiobooks",
    `${toggleRow(
      "audiobookChapters",
      "Audiobook chapters",
      "Give each audiobook its own collection for browsing and playing chapters.",
      settings.audiobookChapters,
    )}
    ${toggleRow(
      "audiobookChaptersEnabled",
      "Chapters",
      "Show and navigate embedded chapters in audiobooks.",
      settings.audiobookChaptersEnabled,
    )}
    ${toggleRow(
      "audiobookShowShuffleRepeat",
      "Enable shuffle and repeat",
      "Show and enable shuffle and repeat while listening to audiobooks. When off, show 10-second seek buttons instead.",
      settings.audiobookShowShuffleRepeat,
    )}
    ${toggleRow(
      "audiobookMediaButtonsSeek",
      "Seek with media buttons",
      "Use headset and system previous and next buttons to seek by 10 seconds instead of changing chapters or tracks.",
      settings.audiobookMediaButtonsSeek,
    )}
    ${toggleRow(
      "audiobookProgressPercentage",
      "Percentage progress",
      "Show the percentage completed instead of a time for audiobooks.",
      settings.audiobookProgressPercentage,
    )}
    ${toggleRow(
      "audiobookPercentageOnElapsed",
      "Percentage in elapsed time",
      "Replace the elapsed time with the percentage. When off, the percentage replaces the total duration.",
      settings.audiobookPercentageOnElapsed,
      !settings.audiobookProgressPercentage,
    )}
    ${toggleRow(
      "audiobookRewindEnabled",
      "Pause rewind",
      "Move back when an audiobook is paused, so it is easier to pick up the story again.",
      settings.audiobookRewindEnabled,
    )}
    <div class="settings-row">
      <div class="settings-text">
        <label class="settings-label" for="audiobook-rewind-seconds">Rewind by</label>
        <span class="settings-hint">Between ${REWIND_SECONDS_MIN} and ${REWIND_SECONDS_MAX} seconds.</span>
      </div>
      <div class="settings-number">
        <input id="audiobook-rewind-seconds" type="number" inputmode="numeric" min="${REWIND_SECONDS_MIN}" max="${REWIND_SECONDS_MAX}" step="1" value="${settings.audiobookRewindSeconds}" data-setting-number="audiobookRewindSeconds"${settings.audiobookRewindEnabled ? "" : " disabled"}>
        <span>sec</span>
      </div>
    </div>
    ${toggleRow(
      "audiobookIgnoreEq",
      "Ignore equaliser",
      "Do not apply the equaliser to audiobooks, even when it is enabled.",
      settings.audiobookIgnoreEq,
    )}
    ${toggleRow(
      "audiobookIgnoreNormalisation",
      "Ignore volume normalisation",
      "Do not normalise the volume of audiobooks, even when normalisation is enabled.",
      settings.audiobookIgnoreNormalisation,
    )}`,
  );
}

export function mountSettings(): ((profileSwitch?: boolean) => void) | undefined {
  const dialog = element<HTMLDialogElement>("settings-dialog");
  const trigger = element("settings-open");
  const closeButton = element("settings-close");
  const body = element("settings-body");
  const categories = element("settings-categories");
  const backButton = element<HTMLButtonElement>("settings-back");
  const heading = element("settings-heading");
  const currentHeading = element("settings-current");
  const dropToggle = element("settings-toggle");
  const dropList = element("settings-drop-list");
  const fontFile = element<HTMLInputElement>("settings-font-file");

  if (!dialog || !trigger || !closeButton || !body || !dropToggle || !dropList) {
    return;
  }

  const android = device() === "android";
  const mobile = device() !== "desktop" || isAndroidPlatform;
  const miniAvailable = device() === "desktop" && !isAndroidPlatform;
  const availableCategories = CATEGORIES.filter((item) =>
    item.id === "mini-player" ? miniAvailable : !("desktopOnly" in item) || !android);

  let draft: Settings = { ...getState().settings };
  const pending = new Map<keyof Settings, { version: number; value: Settings[keyof Settings] }>();
  let saveVersion = 0;

  const syncDraft = (): void => {
    draft = {
      ...getState().settings,
      ...Object.fromEntries([...pending].map(([key, entry]) => [key, entry.value])),
    };
  };

  /** Which slot's action list is expanded, if any. */
  let openSlot: number | null = null;
  let clearedSlots: string[] | null = null;
  let shortcutQuery = "";
  let shortcutFilter: ShortcutFilter = "all";
  let savedNavigation: { category?: string; showingDetail?: boolean } | null = null;
  try {
    savedNavigation = JSON.parse(window.localStorage.getItem(NAVIGATION_KEY) ?? "null");
  } catch {}
  const savedCategory = availableCategories.find((item) => item.id === savedNavigation?.category);
  let category: Category = savedCategory?.id ?? "playback";
  let showingDetail = device() === "desktop" || (!!savedCategory && savedNavigation?.showingDetail === true);
  let rememberedNavigation = { category, showingDetail };
  const saveNavigation = (): void => {
    try {
      window.localStorage.setItem(NAVIGATION_KEY, JSON.stringify(rememberedNavigation));
    } catch {}
  };
  const scrollPositions = new Map<Category, number>();
  let categoryScrollTop = 0;
  let refreshPending = false;
  let segmentTimer: number | null = null;
  let switchTimer: number | null = null;
  let lastBodyScrollTop = body.scrollTop;

  let closeTimer: number | null = null;
  let analyticsTransferPending = false;
  let fontBusy = false;
  let fontError = "";
  let profileBusy = false;
  let profileError = "";
  let profileRenaming: string | null = null;
  let profileDrag: string | null = null;
  let profileTouch: {
    row: HTMLElement;
    id: number;
    x: number;
    y: number;
    active: boolean;
    timer: number;
    frame: number | null;
  } | null = null;
  let archiveFonts: FontCandidate[] = [];
  let archiveFontIndex = 0;
  let exportId = "all";
  const pluginSettings = mountPluginSettings(body, dialog, {
    confirm: (options) => withOverlayOpen(dialog, closeDialog, () => confirmDialog(options), "modal"),
    appVersion: () => getState().appVersion,
    profileId: () => currentProfiles()?.activeId ?? null,
  });
  const settingsPicker = createSelector(dialog, {
    frame: () => dialog.getBoundingClientRect(),
    className: "slot-selector",
    onClose: () => {
      const closingSlot = openSlot !== null;
      openSlot = null;
      if (closingSlot && refreshPending && dialog.open && !dialog.classList.contains("is-closed")) render();
    },
  });
  window.addEventListener("wave-mini-player-restored", () => {
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      syncDraft();
      if (refreshPending) refresh();
    }
  });
  const selectedExport = () => {
    const state = getState();
    const collections = visibleCollections(state.collections, state.settings.showAutomaticCollections);
    return collections.find((collection) => collection.id === exportId) ?? collections[0];
  };
  const exportPicker = mountCollectionPicker(body, "[data-export-collection]", (collection) => {
    exportId = collection.id;
    const button = body.querySelector<HTMLButtonElement>('[data-command="export-playlist"]');
    if (button) button.disabled = collection.entries.length === 0;
  }, selectedExport);

  /** What the Wave Swell section shows. Read afresh whenever the panel opens. */
  let listeningStats: AnalyticsStats | null = null;
  let listeningSwell: SwellSummary | null = null;

  /** Anchors the scale animation on the settings button, so it pops from there. */
  const setOrigin = (): void => {
    const dialogRect = dialog.getBoundingClientRect();
    const buttonRect = trigger.getBoundingClientRect();
    const x = buttonRect.left + buttonRect.width / 2 - dialogRect.left;
    const y = buttonRect.top + buttonRect.height / 2 - dialogRect.top;
    dialog.style.transformOrigin = `${x}px ${y}px`;
  };

  const openDialog = (): void => {
    // Already up: reopening would only replay the pop.
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      return;
    }
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (claimOverlay(closeDialog, "modal") === "blocked") return;
    ({ category, showingDetail } = rememberedNavigation);
    syncDraft();
    openSlot = null;
    renderCategories();
    paintNavigation();
    render();
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    trigger.classList.add("is-open");
    if (!dialog.open) {
      dialog.showModal();
    }
    if (device() === "desktop" || !showingDetail) {
      if (categories) categories.scrollTop = categoryScrollTop;
    }
    if (device() === "desktop" || showingDetail) {
      body.scrollTop = scrollPositions.get(category) ?? 0;
      lastBodyScrollTop = body.scrollTop;
    }
    setOrigin();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    placeThumb(false);
    void loadAnalytics();
    void refreshDiagnosticStatus();
    if (category === "library" && (device() === "desktop" || showingDetail)) void refreshLibraryUpdateStatus();
    if (category === "plugins" && (device() === "desktop" || showingDetail)) pluginSettings.open();
  };

  const closeDialog = (animate = true): boolean => {
    if (profileSwitchInProgress()) return false;
    if (!pluginSettings.dismiss(false)) return false;
    exportPicker.close();
    extensionPicker.close();
    settingsPicker.close();
    if (!dialog.open) {
      releaseOverlay(closeDialog, "modal");
      return true;
    }
    if (device() === "desktop" || showingDetail) {
      scrollPositions.set(category, body.scrollTop);
    }
    if (categories && (device() === "desktop" || !showingDetail)) {
      categoryScrollTop = categories.scrollTop;
    }
    openSlot = null;
    archiveFonts = [];
    fontError = "";
    trigger.classList.remove("is-open");
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      releaseOverlay(closeDialog, "modal");
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    setOrigin();
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseOverlay(closeDialog, "modal");
    }, DIALOG_MS);
    return true;
  };

  /** The panel when it fits, and the compact list when it does not. */
  const panel = createPanel({
    dialog,
    body,
    toggle: dropToggle,
    face: trigger,
    show: openDialog,
    hide: closeDialog,
    fits: () => device() === "linuxPhone" || (device() === "android" && dialog.open) || dialogFits(dialog, body),
    render: () => {
      dropList.innerHTML = dropRowsHtml(getState().root);
      fillIcons(dropList);
    },
  });
  const setOpenSlot = (index: number | null): void => {
    settingsPicker.close();
    if (index === null) return;
    const trigger = body.querySelector<HTMLElement>(`[data-slot-open="${index}"]`);
    if (!trigger) return;
    openSlot = index;
    settingsPicker.open(trigger, draft.shortcutSlots[index] ?? "", slotChoices(), (action) => {
      const slots = [...draft.shortcutSlots];
      while (slots.length < SLOT_COUNT) slots.push("");
      slots[index] = action;
      clearedSlots = null;
      if (action.startsWith("snap-window")) void captureWindowSlot(index);
      saveChange({ shortcutSlots: slots.slice(0, SLOT_COUNT) });
      render();
      body.querySelector<HTMLElement>(`[data-slot-open="${index}"]`)?.focus({ preventScroll: true });
    });
  };

  const renderCategories = (): void => {
    if (!categories) return;
    categories.innerHTML = availableCategories
      .map((item) => `
        <button class="settings-category-button tabbed-nav-item" type="button" data-category="${item.id}" aria-label="${item.label}" title="${item.label}">
          <span class="settings-category-icon btn-icon tabbed-nav-icon" data-icon="${item.icon}"></span>
          <span class="settings-category-text tabbed-nav-text">
            <span class="settings-category-label tabbed-nav-label">${item.label}</span>
            <span class="settings-category-hint tabbed-nav-hint">${item.hint}</span>
          </span>
          <span class="settings-category-chevron" aria-hidden="true"></span>
        </button>`)
      .join("");
    fillIcons(categories);
  };

  const paintNavigation = (): void => {
    const phone = device() !== "desktop";
    const item = CATEGORIES.find((entry) => entry.id === category);
    dialog.classList.toggle("is-detail", phone && showingDetail);
    if (heading) heading.textContent = phone && showingDetail ? item?.label ?? "Settings" : "Settings";
    if (currentHeading) currentHeading.textContent = item?.label ?? "";
    if (backButton) backButton.hidden = !phone || !showingDetail;
    for (const button of categories?.querySelectorAll<HTMLElement>("[data-category]") ?? []) {
      const selected = button.dataset.category === category && !phone;
      button.classList.toggle("is-on", selected);
      if (selected) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  };

  const openCategory = (next: Category, remember = true): void => {
    if (profileSwitchInProgress()) return;
    if (!availableCategories.some((item) => item.id === next)) {
      return;
    }
    const changed = next !== category;
    const direction = CATEGORIES.findIndex((item) => item.id === next)
      > CATEGORIES.findIndex((item) => item.id === category) ? 1 : -1;
    exportPicker.close();
    extensionPicker.close();
    setOpenSlot(null);
    if (device() === "desktop" || showingDetail) {
      scrollPositions.set(category, body.scrollTop);
    } else if (categories) {
      categoryScrollTop = categories.scrollTop;
    }
    category = next;
    showingDetail = true;
    if (remember) {
      rememberedNavigation = { category, showingDetail };
      saveNavigation();
    }
    paintNavigation();
    render();
    body.scrollTop = scrollPositions.get(category) ?? 0;
    lastBodyScrollTop = body.scrollTop;
    if (next === "library") void refreshLibraryUpdateStatus();
    if (next === "plugins") pluginSettings.open();
    if (device() !== "desktop" || isAndroidPlatform) {
      animateNavigation(body, 1);
      backButton?.focus({ preventScroll: true });
    } else if (changed) {
      animateNavigation(body, direction, "vertical");
    }
  };

  const backToCategories = (): void => {
    if (profileSwitchInProgress() || device() === "desktop" || !showingDetail) return;
    exportPicker.close();
    extensionPicker.close();
    setOpenSlot(null);
    scrollPositions.set(category, body.scrollTop);
    showingDetail = false;
    rememberedNavigation.showingDetail = false;
    saveNavigation();
    paintNavigation();
    if (refreshPending) render();
    if (categories) {
      categories.scrollTop = categoryScrollTop;
      animateNavigation(categories, -1);
      categories.querySelector<HTMLElement>(`[data-category="${category}"]`)?.focus({ preventScroll: true });
    }
  };

  const render = (): void => {
    exportPicker.close();
    extensionPicker.close();
    settingsPicker.close();
    refreshPending = false;
    const scrollTop = body.scrollTop;
    const hovered = body.querySelector<HTMLElement>(".switch:hover")?.dataset.toggle;
    const active = document.activeElement as HTMLElement | null;
    const focused = [
      ["toggle", "toggle"], ["motion", "motion"], ["audiobook-match", "audiobookMatch"], ["algorithm", "algorithm"], ["shuffle-mode", "shuffleMode"], ["font", "font"], ["slot-open", "slotOpen"],
      ["slot-clear", "slotClear"], ["slot-capture", "slotCapture"], ["slot-clear-all", "slotClearAll"], ["slot-undo", "slotUndo"], ["shortcut-filter", "shortcutFilter"], ["command", "command"],
      ["automix-toggle", "automixToggle"], ["automix-select", "automixSelect"], ["automix-number", "automixNumber"],
      ["automix-fade-mode", "automixFadeMode"],
      ["automix-profile-select", "automixProfileSelect"], ["automix-profile-number", "automixProfileNumber"],
      ["automix-profile-name", "automixProfileName"],
    ].map(([attribute, key]) => {
      const control = active?.closest<HTMLElement>(`[data-${attribute}]`);
      const value = control?.dataset[key];
      if (attribute === "automix-profile-select" && value !== undefined && control?.dataset.profileId) {
        return `[data-automix-profile-select="${value}"][data-profile-id="${control.dataset.profileId}"]`;
      }
      return value === undefined ? null : `[data-${attribute}="${value}"]`;
    })
      .find((selector) => selector !== null);
    const state = getState();
    const pluginPanel = body.querySelector<HTMLElement>("[data-plugin-settings]");
    const pluginFocus = active && pluginPanel?.contains(active) ? active : null;
    const categoryContent: Record<Category, () => string> = {
      profiles: () => categoryHtml("profiles", category, profilesHtml(profileBusy, profileError, profileRenaming)),
      playback: () => categoryHtml("playback", category, playbackHtml(draft, android || isAndroidPlatform)
        + nowPlayingHtml(draft, android || isAndroidPlatform)),
      appearance: () => categoryHtml("appearance", category, appearanceHtml(draft, importedFontName(), archiveFonts, archiveFontIndex, fontBusy, fontError)),
      window: () => categoryHtml("window", category, windowHtml(draft)),
      "mini-player": () => categoryHtml("mini-player", category, miniPlayerHtml(draft)),
      library: () => categoryHtml("library", category, libraryHtml(state, draft, selectedExport()?.id ?? "")),
      audiobooks: () => categoryHtml("audiobooks", category, audiobooksHtml(draft)),
      swell: () => categoryHtml("swell", category, analyticsHtml(draft, listeningStats, listeningSwell)),
      shortcuts: () => categoryHtml("shortcuts", category, section("Keyboard and mouse", `
        <div class="shortcut-tools">
          <input class="shortcut-search" type="search" data-shortcut-search placeholder="Search shortcuts" aria-label="Search shortcuts" autocomplete="off" spellcheck="false" value="${escapeHtml(shortcutQuery)}">
          ${segmentedHtml("Filter shortcuts", "shortcut-filter", shortcutFilter, [...SHORTCUT_FILTERS])}
        </div>
        <div class="shortcut-results" aria-live="polite">${shortcutResultsHtml(shortcutQuery, shortcutFilter)}</div>`)),
      "action-slots": () => categoryHtml("action-slots", category, section("Action slots", actionSlotsHtml(draft, state.windowSlots, openSlot, clearedSlots !== null))),
      search: () => categoryHtml("search", category, searchHtml(draft)),
      automix: () => categoryHtml("automix", category, automixHtml(draft.automix, mobile, usesNativePlayback())),
      plugins: () => categoryHtml("plugins", category, '<div data-plugin-settings></div>'),
      developer: () => categoryHtml("developer", category, developerHtml(draft, diagnosticView())),
      updates: () => categoryHtml("updates", category, updatesHtml(state, draft)),
    };
    body.innerHTML = availableCategories.map(({ id }) => categoryContent[id]()).join("");
    const pluginPlaceholder = body.querySelector<HTMLElement>("[data-plugin-settings]");
    if (pluginPanel && pluginPlaceholder) pluginPlaceholder.replaceWith(pluginPanel);
    else pluginSettings.render();
    pluginFocus?.focus({ preventScroll: true });
    fillIcons(body);
    if (hovered) {
      const button = body.querySelector<HTMLElement>(`[data-toggle="${hovered}"]`);
      button?.classList.add("is-hovered");
      // Keep the hover colour until the browser updates hit testing.
      requestAnimationFrame(() => requestAnimationFrame(() => button?.classList.remove("is-hovered")));
    }
    body.scrollTop = scrollTop;
    lastBodyScrollTop = body.scrollTop;
    if (focused) body.querySelector<HTMLElement>(focused)?.focus({ preventScroll: true });
    placeThumb(false);
  };

  const refresh = (): void => {
    if (document.documentElement.classList.contains("is-mini-player")) {
      refreshPending = true;
      return;
    }
    if (profileTouch) {
      refreshPending = true;
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    if (active?.dataset.settingNumber || active?.dataset.automixNumber !== undefined ||
      active?.dataset.automixProfileNumber !== undefined || active?.dataset.automixProfileName !== undefined ||
      active?.dataset.automixNewProfile !== undefined || active?.dataset.automixRuleValue !== undefined ||
      active?.dataset.settingExtensions !== undefined || active?.dataset.fontArchive !== undefined ||
      active?.dataset.shortcutSearch !== undefined || active?.dataset.profileRename !== undefined ||
      !!active?.closest("[data-plugin-settings] input")) {
      refreshPending = true;
      return;
    }
    if (segmentTimer !== null || switchTimer !== null) {
      refreshPending = true;
      return;
    }
    if (exportPicker.isOpen) {
      return;
    }
    if (openSlot !== null) {
      refreshPending = true;
      return;
    }
    render();
  };

  /** Reads the record's size and this year's figures, for the section below. */
  const loadAnalytics = async (): Promise<void> => {
    const year = swellWindow("year");
    try {
      const [stats, swell] = await Promise.all([
        analyticsStats(),
        analyticsSwell(year.from, year.to, year.bucket),
      ]);
      listeningStats = stats;
      listeningSwell = swell;
    } catch {
      listeningStats = null;
      listeningSwell = null;
    }
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      refresh();
    }
  };

  const saveChange = (change: Partial<Settings>): void => {
    const patch = changedSettings(draft, { ...draft, ...change });
    const keys = Object.keys(patch) as (keyof Settings)[];
    if (keys.length === 0) return;
    const version = ++saveVersion;
    draft = { ...draft, ...patch };
    for (const key of keys) pending.set(key, { version, value: patch[key] });
    void updateSettings(patch).then(() => {
      for (const key of keys) {
        if (pending.get(key)?.version === version) pending.delete(key);
      }
      syncDraft();
      if (dialog.open && !dialog.classList.contains("is-closed")) refresh();
    });
  };
  const saveAutomix = (change: Partial<AutomixSettings>): void => {
    const automix = { ...draft.automix, ...change };
    if (device() !== "desktop") {
      automix.sampleRate = effectiveAutomixSampleRate(automix, true);
    }
    saveChange({ automix });
  };
  const openAutomixSelector = (button: HTMLButtonElement): void => {
    const key = button.dataset.automixSelect;
    const profileKey = button.dataset.automixProfileSelect;
    const profileId = button.dataset.profileId;
    let choices: { value: string; label: string }[] = [];
    if (key === "transitionType") choices = AUTOMIX_TRANSITION_OPTIONS;
    else if (key === "curve") choices = AUTOMIX_CURVE_OPTIONS;
    else if (key === "beatMode") choices = AUTOMIX_BEAT_OPTIONS;
    else if (key === "sampleRate") choices = AUTOMIX_SAMPLE_RATE_OPTIONS;
    else if (profileKey && profileId) {
      choices = [
        { value: "", label: "Use global" },
        ...(profileKey === "transitionType" ? AUTOMIX_TRANSITION_OPTIONS : AUTOMIX_CURVE_OPTIONS),
      ];
    } else if (button.dataset.automixRuleProfile !== undefined) {
      choices = draft.automix.profiles.length > 0
        ? draft.automix.profiles.map((profile) => ({ value: profile.id, label: profile.name }))
        : [{ value: "", label: "Create a profile first" }];
    } else if (button.dataset.automixRuleKind !== undefined) {
      choices = AUTOMIX_CONTEXT_OPTIONS;
    }
    if (choices.length === 0) return;

    settingsPicker.open(button, button.dataset.value ?? "", choices, (value) => {
      const option = choices.find((item) => item.value === value);
      if (!option) return;
      button.dataset.value = value;
      const label = button.querySelector<HTMLElement>(".selector-label");
      if (label) label.textContent = option.label;

      if (key === "transitionType" && AUTOMIX_TRANSITION_OPTIONS.some((item) => item.value === value)) {
        saveAutomix({ transitionType: value as AutomixTransitionType });
      } else if (key === "curve" && AUTOMIX_CURVE_OPTIONS.some((item) => item.value === value)) {
        saveAutomix({ curve: value as AutomixFadeCurve });
      } else if (key === "beatMode" && AUTOMIX_BEAT_OPTIONS.some((item) => item.value === value)) {
        saveAutomix({ beatMode: value as AutomixBeatMode });
      } else if (key === "sampleRate" && AUTOMIX_SAMPLE_RATE_OPTIONS.some((item) => item.value === value)) {
        saveAutomix({ sampleRate: value as AutomixSampleRate });
      } else if (profileKey && profileId) {
        const profiles = draft.automix.profiles.map((profile) => {
          if (profile.id !== profileId) return profile;
          const options = { ...profile.options };
          if (profileKey === "transitionType") {
            options.transitionType = (value || undefined) as AutomixTransitionType | undefined;
          } else if (profileKey === "curve") {
            options.curve = (value || undefined) as AutomixFadeCurve | undefined;
          }
          return { ...profile, options };
        });
        saveAutomix({ profiles });
      }
    });
  };

  const extensionPicker = mountSuggestionPicker(body, "[data-setting-extensions]", {
    query: (input) => {
      const { start, end } = extensionToken(input);
      return input.value.slice(start, end).replace(/^\.+/, "").toLowerCase();
    },
    proposals: (input, query) => {
      const { start, end } = extensionToken(input);
      const used = new Set(audiobookExtensions(`${input.value.slice(0, start)},${input.value.slice(end)}`));
      return AUDIO_EXTENSION_SUGGESTIONS.filter((extension) => !used.has(extension) && extension.includes(query));
    },
    option: (extension, query) =>
      `<span class="slot-option-name">.${highlightHtml(extension, query, "substring")}</span>`,
    choose: (extension, input) => {
      const { start, end } = extensionToken(input);
      input.setRangeText(extension, start, end, "end");
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    empty: "No suggestions. You can still use your own extension.",
    followCaret: true,
    maxHeight: 240,
  });
  const paintShortcutResults = (): void => {
    const results = body.querySelector<HTMLElement>(".shortcut-results");
    if (results) results.innerHTML = shortcutResultsHtml(shortcutQuery, shortcutFilter);
  };

  const clearShortcutSearch = (): boolean => {
    if (category !== "shortcuts" || !shortcutQuery) return false;
    shortcutQuery = "";
    const input = body.querySelector<HTMLInputElement>("[data-shortcut-search]");
    if (input) input.value = "";
    paintShortcutResults();
    return true;
  };

  body.addEventListener("input", (event) => {
    const input = event.target as HTMLInputElement;
    if (input.dataset.shortcutSearch === undefined) return;
    shortcutQuery = input.value;
    paintShortcutResults();
  });

  body.addEventListener("keydown", (event) => {
    const input = event.target as HTMLInputElement;
    if (event.key === "Escape" && !event.defaultPrevented && openSlot === null && clearShortcutSearch()) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === "Enter" && !event.defaultPrevented && input.dataset.settingExtensions !== undefined) {
      event.preventDefault();
      input.blur();
    }
  });

  const finishFontImport = async (candidate: FontCandidate): Promise<void> => {
    fontBusy = true;
    fontError = "";
    refresh();
    try {
      await importFont(candidate);
      archiveFonts = [];
      saveChange({ font: "custom" });
    } catch (error) {
      fontError = error instanceof Error ? error.message : "Could not import this font.";
    } finally {
      fontBusy = false;
      if (dialog.open && !dialog.classList.contains("is-closed")) refresh();
    }
  };

  fontFile?.addEventListener("change", () => {
    const file = fontFile.files?.[0];
    fontFile.value = "";
    if (!file || fontBusy) return;
    fontBusy = true;
    fontError = "";
    archiveFonts = [];
    refresh();
    void fontCandidates(file).then(async (candidates) => {
      if (candidates.length === 1) {
        await finishFontImport(candidates[0]);
      } else {
        archiveFonts = candidates;
        archiveFontIndex = 0;
      }
    }).catch((error: unknown) => {
      fontError = error instanceof Error ? error.message : "Could not read this file.";
    }).finally(() => {
      fontBusy = false;
      if (dialog.open && !dialog.classList.contains("is-closed")) refresh();
    });
  });

  /** Slides the highlight under the chosen segment, rather than jumping. */
  const placeThumb = (animate: boolean): void => {
    const group = body.querySelector<HTMLElement>(`[data-settings-page="${category}"] .segmented`);
    placeSegmentThumb(group, animate);
  };

  body.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;

    const automixSelector = target.closest<HTMLButtonElement>(
      "[data-automix-select], [data-automix-profile-select], [data-automix-rule-profile], [data-automix-rule-kind]",
    );
    if (automixSelector) {
      openAutomixSelector(automixSelector);
      return;
    }

    const automixToggle = target.closest<HTMLElement>("[data-automix-toggle]");
    if (automixToggle?.dataset.automixToggle) {
      const key = automixToggle.dataset.automixToggle as AutomixToggleKey;
      const next = !draft.automix[key];
      paintSwitch(automixToggle as HTMLButtonElement, next);
      saveAutomix({ [key]: next } as Partial<AutomixSettings>);
      return;
    }

    const removeProfile = target.closest<HTMLElement>("[data-automix-remove-profile]");
    if (removeProfile?.dataset.automixRemoveProfile) {
      const id = removeProfile.dataset.automixRemoveProfile;
      saveAutomix({
        profiles: draft.automix.profiles.filter((profile) => profile.id !== id),
        contextRules: draft.automix.contextRules.filter((rule) => rule.profileId !== id),
      });
      return;
    }

    const removeRule = target.closest<HTMLElement>("[data-automix-remove-rule]");
    if (removeRule?.dataset.automixRemoveRule !== undefined) {
      const index = Number(removeRule.dataset.automixRemoveRule);
      if (Number.isInteger(index) && index >= 0 && index < draft.automix.contextRules.length) {
        saveAutomix({ contextRules: draft.automix.contextRules.filter((_, at) => at !== index) });
      }
      return;
    }

    const toggle = target.closest<HTMLElement>("[data-toggle]");
    if (toggle?.dataset.toggle) {
      const key = toggle.dataset.toggle as ToggleKey;
      const next = { ...draft };
      if (key === "showTitlebar") {
        const visible = !titlebarVisible(next.showTitlebar);
        next.showTitlebar =
          getState().settings.showTitlebar == null && visible === titlebarVisible(null)
            ? null
            : visible;
      } else if (key === "headphoneBoost") {
        next[key] = !(next[key] ?? true);
      } else {
        next[key] = !next[key];
      }
      if (switchTimer !== null) window.clearTimeout(switchTimer);
      switchTimer = window.setTimeout(() => {
        switchTimer = null;
        if (refreshPending && dialog.open && !dialog.classList.contains("is-closed")) refresh();
      }, SWITCH_REFRESH_MS);
      paintSwitch(toggle, key === "showTitlebar" ? titlebarVisible(next.showTitlebar) : next[key] ?? false);
      saveChange({ [key]: next[key] });
      if (key === "audiobookProgressPercentage") {
        const placement = body.querySelector<HTMLButtonElement>('[data-toggle="audiobookPercentageOnElapsed"]');
        if (placement) placement.disabled = !draft.audiobookProgressPercentage;
      }
      if (key === "audiobookRewindEnabled") {
        const seconds = body.querySelector<HTMLInputElement>("#audiobook-rewind-seconds");
        if (seconds) seconds.disabled = !draft.audiobookRewindEnabled;
      }
      return;
    }

    const segment = target.closest<HTMLElement>("[data-motion], [data-audiobook-match], [data-automix-fade-mode]");
    if (segment) {
      const motion = segment.dataset.motion as ReduceMotionMode | undefined;
      const audiobookMatch = segment.dataset.audiobookMatch as AudiobookMatchMode | undefined;
      const fadeMode = segment.dataset.automixFadeMode as AutomixFadeMode | undefined;
      if (motion && motion === draft.reduceMotion) return;
      if (audiobookMatch && audiobookMatch === draft.audiobookMatchMode) return;
      if (fadeMode && (!AUTOMIX_FADE_OPTIONS.some((option) => option.value === fadeMode) ||
          fadeMode === draft.automix.fadeMode)) return;
      if (!motion && !audiobookMatch && !fadeMode) return;
      if (segmentTimer !== null) window.clearTimeout(segmentTimer);
      segmentTimer = window.setTimeout(() => {
        segmentTimer = null;
        if (refreshPending && dialog.open && !dialog.classList.contains("is-closed")) refresh();
      }, SEGMENT_CHOICE_MS);
      paintChoice(segment, ".segmented", fadeMode ? "[data-automix-fade-mode]" : motion ? "[data-motion]" : "[data-audiobook-match]");
      placeThumb(true);
      if (fadeMode) {
        saveAutomix({ fadeMode, enabled: fadeMode === "advanced" });
      } else {
        saveChange(motion ? { reduceMotion: motion } : { audiobookMatchMode: audiobookMatch! });
      }
      return;
    }

    const algorithm = target.closest<HTMLElement>("[data-algorithm]");
    if (algorithm?.dataset.algorithm) {
      paintChoice(algorithm, ".choices", "[data-algorithm]");
      saveChange({ searchAlgorithm: algorithm.dataset.algorithm as SearchAlgorithm });
      return;
    }

    const shuffleMode = target.closest<HTMLElement>("[data-shuffle-mode]");
    if (shuffleMode?.dataset.shuffleMode && SHUFFLE_OPTIONS.some((option) => option.value === shuffleMode.dataset.shuffleMode)) {
      paintChoice(shuffleMode, ".choices", "[data-shuffle-mode]");
      saveChange({ shuffleMode: shuffleMode.dataset.shuffleMode as ShuffleMode });
      return;
    }

    const font = target.closest<HTMLElement>("[data-font]");
    if (font?.dataset.font && !fontBusy) {
      const choice = font.dataset.font as FontChoice;
      if (choice === "custom" && !importedFontName()) {
        fontFile?.click();
      } else if (FONT_OPTIONS.some((option) => option.value === choice) || choice === "custom") {
        paintChoice(font, ".choices", "[data-font]");
        saveChange({ font: choice });
      }
      return;
    }

    const slotTrigger = target.closest<HTMLElement>("[data-slot-open]");
    if (slotTrigger?.dataset.slotOpen) {
      const index = Number(slotTrigger.dataset.slotOpen);
      setOpenSlot(openSlot === index ? null : index);
      if (openSlot === null && refreshPending) {
        render();
      }
      return;
    }

    const slotClear = target.closest<HTMLElement>("[data-slot-clear]");
    if (slotClear?.dataset.slotClear !== undefined) {
      const index = Number(slotClear.dataset.slotClear);
      const slots = Array.from({ length: SLOT_COUNT }, (_, at) => draft.shortcutSlots[at] ?? "");
      slots[index] = "";
      clearedSlots = null;
      saveChange({ shortcutSlots: slots });
      render();
      body.querySelector<HTMLElement>(`[data-slot-open="${index}"]`)?.focus({ preventScroll: true });
      return;
    }

    if (target.closest("[data-slot-clear-all]")) {
      clearedSlots = [...draft.shortcutSlots];
      saveChange({ shortcutSlots: Array(SLOT_COUNT).fill("") });
      render();
      body.querySelector<HTMLElement>("[data-slot-undo]")?.focus({ preventScroll: true });
      return;
    }

    if (target.closest("[data-slot-undo]") && clearedSlots) {
      const slots = clearedSlots;
      clearedSlots = null;
      saveChange({ shortcutSlots: slots });
      render();
      body.querySelector<HTMLElement>("[data-slot-clear-all]")?.focus({ preventScroll: true });
      return;
    }

    const slotCapture = target.closest<HTMLElement>("[data-slot-capture]");
    if (slotCapture?.dataset.slotCapture !== undefined) {
      void captureWindowSlot(Number(slotCapture.dataset.slotCapture));
      return;
    }

    const filter = target.closest<HTMLElement>("[data-shortcut-filter]");
    if (filter?.dataset.shortcutFilter && SHORTCUT_FILTERS.some((item) => item.value === filter.dataset.shortcutFilter)) {
      shortcutFilter = filter.dataset.shortcutFilter as ShortcutFilter;
      paintChoice(filter, ".segmented", "[data-shortcut-filter]");
      placeThumb(true);
      paintShortcutResults();
      return;
    }

    const command = target.closest<HTMLElement>("[data-command]");
    if (command?.dataset.command) {
      void runCommand(command.dataset.command);
    }
  });

  body.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement | HTMLSelectElement;
    const profileNumber = input.dataset.automixProfileNumber;
    if (profileNumber && input.dataset.profileId) {
      const number = input.value.trim() === "" ? undefined : Number(input.value);
      const bounded = number === undefined || !Number.isFinite(number)
        ? undefined
        : Math.min(Math.max(Math.round(number), 0), 12000);
      input.value = bounded === undefined ? "" : String(bounded);
      const profiles = draft.automix.profiles.map((profile) => profile.id === input.dataset.profileId
        ? { ...profile, options: { ...profile.options, [profileNumber]: bounded } }
        : profile);
      saveAutomix({ profiles });
      return;
    }
    const profileName = input.dataset.automixProfileName;
    if (profileName) {
      const name = input.value.trim();
      const profiles = draft.automix.profiles.map((profile) => profile.id === profileName
        ? { ...profile, name: name || profile.name }
        : profile);
      if (!name) input.value = draft.automix.profiles.find((profile) => profile.id === profileName)?.name ?? "";
      saveAutomix({ profiles });
      return;
    }
    if (input.dataset.automixNumber) {
      const key = input.dataset.automixNumber;
      const [min, max] = AUTOMIX_NUMBER_BOUNDS[key] ?? [0, 12000];
      const current = draft.automix[key as keyof AutomixSettings];
      const value = input.value.trim() === "" ? current : Number(input.value);
      const bounded = typeof value === "number" && Number.isFinite(value)
        ? Math.min(Math.max(Math.round(value), min), max)
        : current;
      input.value = String(bounded);
      saveAutomix({ [key]: bounded } as Partial<AutomixSettings>);
      return;
    }
    if (input.dataset.fontArchive !== undefined) {
      archiveFontIndex = Number(input.value);
      return;
    }
    if (input.dataset.settingExtensions !== undefined) {
      const extensions = audiobookExtensions(input.value);
      input.value = extensions.join(", ");
      saveChange({ audiobookExtensions: extensions });
      return;
    }
    const key = input.dataset.settingNumber;
    if (key !== "audiobookRewindSeconds" && key !== "audiobookMinMinutes" && key !== "generatedPlaylistSongs") return;
    const value = input.value.trim() === "" ? draft[key] : Number(input.value);
    const min = key === "audiobookRewindSeconds" ? REWIND_SECONDS_MIN
      : key === "audiobookMinMinutes" ? AUDIOBOOK_MINUTES_MIN : GENERATED_PLAYLIST_SONGS_MIN;
    const max = key === "audiobookRewindSeconds" ? REWIND_SECONDS_MAX
      : key === "audiobookMinMinutes" ? AUDIOBOOK_MINUTES_MAX : GENERATED_PLAYLIST_SONGS_MAX;
    const bounded = Number.isFinite(value) ? Math.min(Math.max(Math.round(value), min), max) : draft[key];
    input.value = String(bounded);
    saveChange({ [key]: bounded });
  });
  body.addEventListener("focusout", (event) => {
    const input = event.target as HTMLElement;
    if ((input.dataset.settingNumber || input.dataset.automixNumber !== undefined ||
      input.dataset.automixProfileNumber !== undefined || input.dataset.automixProfileName !== undefined ||
      input.dataset.automixNewProfile !== undefined || input.dataset.automixRuleValue !== undefined ||
      input.dataset.settingExtensions !== undefined || input.dataset.fontArchive !== undefined ||
      input.dataset.shortcutSearch !== undefined || !!input.closest("[data-plugin-settings] input")) && refreshPending) {
      window.setTimeout(() => {
        if (refreshPending && dialog.open && !dialog.classList.contains("is-closed")) refresh();
      }, 0);
    }
  });

  const runCommand = async (command: string): Promise<void> => {
    switch (command) {
      case "import-font":
        if (!fontBusy) fontFile?.click();
        return;
      case "use-archive-font":
        if (!fontBusy && archiveFonts[archiveFontIndex]) await finishFontImport(archiveFonts[archiveFontIndex]);
        return;
      case "cancel-archive-font":
        archiveFonts = [];
        fontError = "";
        refresh();
        return;
      case "open-theme":
        openTheme(() => {
          openDialog();
          body.querySelector<HTMLElement>('[data-command="open-theme"]')?.focus({ preventScroll: true });
        }, body.querySelector<HTMLElement>('[data-command="open-theme"]') ?? undefined);
        return;
      case "export-playlist": {
        const collection = selectedExport();
        if (collection) await exportCollection(collection.id);
        return;
      }
      case "open-folder": {
        try {
          await openLibraryFolder();
        } catch (error) {
          setNotice(typeof error === "string" ? error : "Could not open the library folder.");
        }
        return;
      }
      case "automix-create-profile": {
        const input = body.querySelector<HTMLInputElement>("[data-automix-new-profile]");
        const name = input?.value.trim();
        if (!name) {
          input?.focus();
          return;
        }
        const profile = { id: `automix-${crypto.randomUUID()}`, name, options: {} };
        saveAutomix({ profiles: [...draft.automix.profiles, profile] });
        return;
      }
      case "automix-add-rule": {
        const profileId = draft.automix.profiles.length === 1
          ? draft.automix.profiles[0].id
          : body.querySelector<HTMLButtonElement>("[data-automix-rule-profile]")?.dataset.value;
        const kind = body.querySelector<HTMLButtonElement>("[data-automix-rule-kind]")?.dataset.value as AutomixContextKind | undefined;
        const value = body.querySelector<HTMLInputElement>("[data-automix-rule-value]")?.value.trim();
        if (!profileId || !value || !kind || kind === "track" ||
            !draft.automix.profiles.some((profile) => profile.id === profileId)) return;
        const contextRules = draft.automix.contextRules.filter((rule) =>
          !(rule.kind === kind && rule.value.trim().toLocaleLowerCase() === value.toLocaleLowerCase()),
        );
        saveAutomix({ contextRules: [...contextRules, { kind, value, profileId }] });
        return;
      }
      case "export-analytics":
      case "import-analytics": {
        if (analyticsTransferPending) return;
        analyticsTransferPending = true;
        try {
          const importing = command === "import-analytics";
          const path = await (importing ? pickAnalyticsImport() : pickAnalyticsExport());
          if (!path) return;
          if (importing && !(await confirmDialog({
            title: "Import listening record",
            message: "This replaces the current listening record with the imported one. Export the current record first if you want to keep it.",
            confirmLabel: "Replace record",
            danger: true,
          }))) return;
          await prepareAnalyticsTransfer();
          if (importing) {
            await importAnalytics(path);
            await Promise.all([loadAnalytics(), refreshAnalytics()]);
            setNotice("Listening record imported.");
          } else {
            await exportAnalytics(path);
            setNotice("Listening record exported.");
          }
        } catch (error) {
          setNotice(error instanceof Error ? error.message : String(error));
        } finally {
          analyticsTransferPending = false;
        }
        return;
      }
      case "rescan":
        await rescanLibrary();
        return;
      case "update-library":
        await updateLibrary();
        return;
      case "cancel-library-update":
        await cancelLibraryUpdate();
        return;
      case "fix-tags":
        closeDialog();
        await fixTagsAndCovers();
        return;
      case "reset-window":
        try {
          await resetWindowGeometry();
          setNotice("Saved window position forgotten.");
        } catch {
          setNotice("Could not forget the saved window.");
        }
        return;
      case "open-eq":
        // The overlay fills the window, so the panel gives way to it.
        closeDialog();
        openEq();
        return;
      case "open-bookmarks":
        closeDialog();
        openBookmarks();
        return;
      case "check-duplicates":
        closeDialog();
        openDuplicateReview();
        return;
      case "check-update": {
        if (getState().update) {
          openUpdate();
          return;
        }
        await checkForUpdates();
        return;
      }
      case "clear-analytics":
        try {
          forgetCaptured();
          await clearAnalytics();
          await loadAnalytics();
          setNotice("Listening record cleared.");
        } catch {
          setNotice("Could not clear the listening record.");
        }
        return;
      case "diagnostic-start":
      case "diagnostic-stop":
      case "diagnostic-delete": {
        const action = command === "diagnostic-start" ? "start"
          : command === "diagnostic-stop" ? "stop" : "delete";
        if (action === "delete" && !(await withOverlayOpen(dialog, closeDialog, () => confirmDialog({
          title: "Delete CPU diagnostic",
          message: "Delete the retained recording? Export it first if you want to keep it.",
          confirmLabel: "Delete",
          danger: true,
        }), "modal"))) return;
        try {
          await changeDiagnostics(action);
          if (action === "delete") setNotice("CPU diagnostic deleted.");
        } catch {
          setNotice(`Could not ${action} the CPU diagnostic.`);
          void refreshDiagnosticStatus();
        }
        return;
      }
      case "diagnostic-export":
        try {
          if (await exportDiagnostics()) setNotice("CPU diagnostic exported.");
        } catch {
          setNotice("Could not export the CPU diagnostic.");
        }
        return;
      default:
        return;
    }
  };

  /** The compact list runs the same commands as the panel, one row each. */
  dropList.addEventListener("click", (event) => {
    const command = (event.target as HTMLElement).closest<HTMLElement>("[data-command]")?.dataset
      .command;
    if (!command) {
      return;
    }
    panel.dismiss();
    if (command === "open-settings") {
      openDialog();
      return;
    }
    void runCommand(command);
  });

  openSettingsPanel = panel.toggle;
  const profileTrigger = element<HTMLButtonElement>("profile-open");
  const profileName = element("profile-name");
  const paintProfile = (): void => {
    const profiles = currentProfiles();
    pluginSettings.profileChanged(profiles?.activeId ?? null);
    const current = profiles?.profiles.find((entry) => entry.id === profiles.activeId);
    const name = current?.name;
    if (profileName) profileName.textContent = name ?? "Profiles";
    if (profileTrigger) {
      profileTrigger.setAttribute("aria-label", name ? `Profiles, current: ${name}` : "Profiles");
      const avatar = profileTrigger.querySelector<HTMLElement>(".profile-avatar");
      if (avatar) {
        avatar.classList.toggle("has-picture", !!current?.picture);
        if (current?.picture) {
          const image = document.createElement("img");
          image.src = current.picture;
          image.alt = "";
          image.draggable = false;
          avatar.replaceChildren(image);
        } else {
          avatar.textContent = name?.trim().charAt(0).toLocaleUpperCase() || "P";
        }
      }
    }
    if (dialog.open && category === "profiles") refresh();
  };
  subscribeProfiles(paintProfile);
  paintProfile();
  profileTrigger?.addEventListener("click", () => {
    if (profileSwitchInProgress()) return;
    panel.dismiss();
    openDialog();
    openCategory("profiles", false);
  });
  const runProfileAction = async (action: string, profileId?: string): Promise<void> => {
    if (profileBusy) return;
    profileError = "";
    const selected = currentProfiles()?.profiles.find((entry) => entry.id === profileId);
    try {
      if (action === "create") {
        const name = await withOverlayOpen(dialog, closeDialog, () => promptDialog("New profile", "Profile name", "Create"), "modal");
        if (name === null) return;
        profileBusy = true;
        render();
        await createProfile(name);
      } else if (action === "switch" && selected) {
        if (fontBusy || analyticsTransferPending) {
          throw new Error("Wait for the current work to finish before switching profiles.");
        }
        profileBusy = true;
        render();
        await switchProfile(selected.id);
        return;
      } else if (action === "delete" && selected) {
        if (!(await withOverlayOpen(dialog, closeDialog, () => confirmDialog({
          title: "Delete profile",
          message: `Remove "${selected.name}"? Its files and music will be kept on this device.`,
          confirmLabel: "Delete",
          danger: true,
        }), "modal"))) return;
        profileBusy = true;
        render();
        await deleteProfile(selected.id);
      } else if ((action === "up" || action === "down") && selected) {
        const ids = currentProfiles()!.profiles.map((profile) => profile.id);
        const from = ids.indexOf(selected.id);
        const to = from + (action === "up" ? -1 : 1);
        if (to < 0 || to >= ids.length) return;
        [ids[from], ids[to]] = [ids[to], ids[from]];
        profileBusy = true;
        render();
        await reorderProfiles(ids);
      } else if (action === "remove-picture" && selected) {
        profileBusy = true;
        render();
        await setProfilePicture(selected.id, null);
      }
    } catch (error) {
      profileError = `Could not ${action} profile: ${error instanceof Error ? error.message : String(error)}`;
    }
    profileBusy = false;
    render();
  };

  const pictureFile = document.createElement("input");
  pictureFile.id = "settings-profile-picture";
  pictureFile.type = "file";
  pictureFile.accept = "image/png,image/jpeg,image/webp,image/gif,image/bmp";
  pictureFile.hidden = true;
  dialog.appendChild(pictureFile);
  let pictureProfile: string | null = null;
  pictureFile.addEventListener("change", () => {
    const file = pictureFile.files?.[0];
    pictureFile.value = "";
    const id = pictureProfile;
    pictureProfile = null;
    if (!file || !id) return;
    profileBusy = true;
    profileError = "";
    render();
    void profilePicture(file).then((picture) => setProfilePicture(id, picture)).catch((error) => {
      profileError = `Could not change profile picture: ${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => {
      profileBusy = false;
      render();
    });
  });

  const showProfileMenu = (anchor: HTMLElement, id: string, at?: MenuPoint): void => {
    const snapshot = currentProfiles();
    const selected = snapshot?.profiles.find((profile) => profile.id === id);
    if (!snapshot || !selected || profileBusy) return;
    const index = snapshot.profiles.indexOf(selected);
    openMenu(anchor, [
      { label: "Switch profile", disabled: id === snapshot.activeId, action: () => void runProfileAction("switch", id) },
      { label: "Rename", action: () => {
        profileRenaming = id;
        render();
        const input = body.querySelector<HTMLInputElement>("[data-profile-rename]");
        input?.focus();
        input?.select();
      } },
      { label: selected.picture ? "Change picture" : "Add picture", action: () => {
        pictureProfile = id;
        pictureFile.click();
      } },
      ...(selected.picture ? [{ label: "Remove picture", action: () => void runProfileAction("remove-picture", id) }] : []),
      { label: "Move up", disabled: index === 0, action: () => void runProfileAction("up", id) },
      { label: "Move down", disabled: index === snapshot.profiles.length - 1, action: () => void runProfileAction("down", id) },
      { label: "Delete profile", danger: true, disabled: id === "default" || id === snapshot.activeId, action: () => void runProfileAction("delete", id) },
    ], at, { fitViewport: true, phoneSheet: true, title: selected.name });
  };

  body.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-profile-action]");
    const action = button?.dataset.profileAction;
    const profileId = button?.dataset.profileId;
    if (!action || profileBusy) return;
    if (action === "menu" && profileId && button) showProfileMenu(button, profileId);
    else void runProfileAction(action, profileId);
  });
  body.addEventListener("contextmenu", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-profile-row]");
    if (!row?.dataset.profileRow) return;
    event.preventDefault();
    if (profileTouch) return;
    showProfileMenu(row, row.dataset.profileRow, { x: event.clientX, y: event.clientY });
  });
  body.addEventListener("keydown", (event) => {
    const input = event.target as HTMLInputElement;
    if (input.dataset.profileRename === undefined || !profileRenaming) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      profileRenaming = null;
      render();
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const id = profileRenaming;
      const name = input.value.trim();
      if (!name) return;
      profileRenaming = null;
      profileBusy = true;
      render();
      void renameProfile(id, name).catch((error) => {
        profileError = `Could not rename profile: ${error instanceof Error ? error.message : String(error)}`;
      }).finally(() => {
        profileBusy = false;
        render();
      });
    }
  });
  body.addEventListener("focusout", (event) => {
    if ((event.target as HTMLElement).dataset.profileRename === undefined || !profileRenaming) return;
    profileRenaming = null;
    render();
  });

  const saveProfileOrder = (ids: string[]): void => {
    profileBusy = true;
    render();
    void reorderProfiles(ids).catch((error) => {
      profileError = `Could not reorder profiles: ${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => {
      profileBusy = false;
      render();
    });
  };

  const placeProfileTouch = (): void => {
    const touch = profileTouch;
    if (!touch?.active || !touch.row.parentElement) return;
    const rows = Array.from(body.querySelectorAll<HTMLElement>("[data-profile-row]"))
      .filter((row) => row !== touch.row);
    const before = rows.find((row) => {
      const rect = row.getBoundingClientRect();
      return touch.y < rect.top + rect.height / 2;
    });
    const next = before ?? rows[rows.length - 1]?.nextElementSibling ?? null;
    if (next !== touch.row && next !== touch.row.nextElementSibling) {
      touch.row.parentElement.insertBefore(touch.row, next);
    }
  };

  const scrollProfileTouch = (): void => {
    const touch = profileTouch;
    if (!touch?.active) return;
    touch.frame = null;
    const rect = body.getBoundingClientRect();
    const speed = touch.y < rect.top + 40 ? -12 : touch.y > rect.bottom - 40 ? 12 : 0;
    if (!speed) return;
    const previous = body.scrollTop;
    body.scrollTop += speed;
    if (body.scrollTop !== previous) {
      placeProfileTouch();
      touch.frame = requestAnimationFrame(scrollProfileTouch);
    }
  };

  const finishProfileTouch = (cancelled: boolean): void => {
    const touch = profileTouch;
    if (!touch) return;
    window.clearTimeout(touch.timer);
    if (touch.frame !== null) cancelAnimationFrame(touch.frame);
    touch.row.draggable = true;
    touch.row.classList.remove("is-dragging");
    profileTouch = null;
    if (touch.active && !cancelled) {
      const ids = Array.from(body.querySelectorAll<HTMLElement>("[data-profile-row]"))
        .map((row) => row.dataset.profileRow!);
      const original = currentProfiles()?.profiles.map((profile) => profile.id) ?? [];
      if (ids.length === original.length && ids.some((id, index) => id !== original[index])) {
        saveProfileOrder(ids);
        return;
      }
    }
    if ((touch.active && cancelled) || refreshPending) render();
  };

  body.addEventListener("touchstart", (event) => {
    if (profileTouch) {
      finishProfileTouch(true);
      return;
    }
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-profile-row]");
    if (!row || profileBusy || profileRenaming || event.touches.length !== 1 ||
        target.closest("button, input, textarea, select")) return;
    const point = event.touches[0];
    row.draggable = false;
    const touch = {
      row, id: point.identifier, x: point.clientX, y: point.clientY,
      active: false, timer: 0, frame: null as number | null,
    };
    profileTouch = touch;
    touch.timer = window.setTimeout(() => {
      if (profileTouch !== touch || !row.isConnected) return;
      touch.active = true;
      row.classList.add("is-dragging");
    }, PROFILE_HOLD_MS);
  }, { passive: true });

  body.addEventListener("touchmove", (event) => {
    const touch = profileTouch;
    const point = touch && Array.from(event.touches).find((entry) => entry.identifier === touch.id);
    if (!touch || !point) return;
    if (!touch.active) {
      if (Math.hypot(point.clientX - touch.x, point.clientY - touch.y) > PROFILE_HOLD_SLOP) {
        finishProfileTouch(false);
      }
      return;
    }
    event.preventDefault();
    touch.y = point.clientY;
    placeProfileTouch();
    if (touch.frame === null) touch.frame = requestAnimationFrame(scrollProfileTouch);
  }, { passive: false });

  body.addEventListener("touchend", (event) => {
    const touch = profileTouch;
    if (!touch || !Array.from(event.changedTouches).some((entry) => entry.identifier === touch.id)) return;
    if (touch.active) {
      event.preventDefault();
      event.stopPropagation();
    }
    finishProfileTouch(false);
  }, { passive: false });
  body.addEventListener("touchcancel", () => finishProfileTouch(true));

  body.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-profile-row]");
    if (!row?.dataset.profileRow || profileBusy || profileTouch) return;
    profileDrag = row.dataset.profileRow;
    event.dataTransfer?.setData("text/plain", profileDrag);
    row.classList.add("is-dragging");
  });
  body.addEventListener("dragover", (event) => {
    if (profileDrag && (event.target as HTMLElement).closest("[data-profile-row]")) event.preventDefault();
  });
  body.addEventListener("drop", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-profile-row]");
    const ids = currentProfiles()?.profiles.map((profile) => profile.id);
    if (!row?.dataset.profileRow || !ids || !profileDrag) return;
    event.preventDefault();
    const from = ids.indexOf(profileDrag);
    const target = ids.indexOf(row.dataset.profileRow);
    const after = event.clientY > row.getBoundingClientRect().top + row.offsetHeight / 2;
    ids.splice(from, 1);
    ids.splice(Math.max(0, target + (after ? 1 : 0) - (from < target ? 1 : 0)), 0, profileDrag);
    profileDrag = null;
    saveProfileOrder(ids);
  });
  body.addEventListener("dragend", () => {
    profileDrag = null;
    body.querySelector(".profile-row.is-dragging")?.classList.remove("is-dragging");
  });
  closeButton.addEventListener("click", () => closeDialog());
  backButton?.addEventListener("click", backToCategories);
  categories?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-category]");
    if (button?.dataset.category) openCategory(button.dataset.category as Category);
  });
  onHorizontalSwipe(dialog, (direction) => {
    if (direction === "right") backToCategories();
  }, () => device() !== "desktop" && dialog.open && !dialog.classList.contains("is-closed")
    && showingDetail && !exportPicker.isOpen && !extensionPicker.isOpen && openSlot === null
    && settingsPicker.owner === null);

  listenForBackdropPress(dialog, () => {
    if (device() === "desktop") {
      closeDialog();
    }
  });

  // Escape closes natively; intercept it so the same animation plays.
  dialog.addEventListener("cancel", (event) => {
    if (event.target !== dialog) return;
    event.preventDefault();
    if (exportPicker.isOpen) {
      exportPicker.close();
      return;
    }
    if (extensionPicker.isOpen) {
      extensionPicker.close();
      return;
    }
    if (openSlot !== null) {
      const index = openSlot;
      setOpenSlot(null);
      if (refreshPending) {
        render();
      }
      body.querySelector<HTMLElement>(`[data-slot-open="${index}"]`)?.focus({ preventScroll: true });
      return;
    }
    if (clearShortcutSearch()) return;
    if (device() !== "desktop" && showingDetail) {
      backToCategories();
      return;
    }
    closeDialog();
  });

  subscribe(() => {
    if (!dialog.open || dialog.classList.contains("is-closed")) return;
    if (document.documentElement.classList.contains("is-mini-player")) {
      refreshPending = true;
      return;
    }
    syncDraft();
    refresh();
  });

  subscribeDiagnostics(() => {
    if (dialog.open && !dialog.classList.contains("is-closed")) refresh();
  });
  subscribeFonts(() => {
    if (dialog.open && !dialog.classList.contains("is-closed")) refresh();
  });

  const dismissPicker = (): void => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    settingsPicker.close();
    if (openSlot !== null) {
      setOpenSlot(null);
      if (refreshPending) {
        render();
      }
    }
  };
  body.addEventListener("scroll", () => {
    if (body.scrollTop !== lastBodyScrollTop) {
      lastBodyScrollTop = body.scrollTop;
      dismissPicker();
    }
  });
  window.addEventListener("resize", dismissPicker);
  window.addEventListener("resize", () => placeThumb(false));
  return pluginSettings.start;
}

function profilesHtml(busy: boolean, error: string, renaming: string | null): string {
  const profiles = currentProfiles();
  if (!profiles) return section("Profiles", `<p class="settings-hint">Profiles could not be loaded.</p>`);
  const rows = profiles.profiles.map((profile) => {
    const active = profile.id === profiles.activeId;
    const avatar = profile.picture
      ? `<img src="${escapeHtml(profile.picture)}" alt="" draggable="false">`
      : escapeHtml(profile.name.trim().charAt(0).toLocaleUpperCase() || "P");
    return `<div class="settings-row profile-row" data-profile-row="${escapeHtml(profile.id)}" draggable="${!busy}">
      <span class="profile-avatar profile-row-avatar${profile.picture ? " has-picture" : ""}" aria-hidden="true">${avatar}</span>
      <div class="settings-text">${renaming === profile.id
        ? `<input class="search profile-rename" data-profile-rename aria-label="Profile name" maxlength="100" value="${escapeHtml(profile.name)}">`
        : `<span class="settings-label">${escapeHtml(profile.name)}</span>`}
        ${active && renaming !== profile.id ? '<span class="settings-hint">Current profile</span>' : ""}</div>
      <div class="profile-actions">
        ${active ? "" : `<button class="settings-action-button is-icon-only" type="button" data-profile-action="switch" data-profile-id="${escapeHtml(profile.id)}"${busy ? " disabled" : ""} aria-label="Switch to ${escapeHtml(profile.name)}" title="Switch profile"><span class="btn-icon" data-icon="refresh" aria-hidden="true"></span></button>`}
        <button class="settings-action-button is-icon-only" type="button" data-profile-action="menu" data-profile-id="${escapeHtml(profile.id)}"${busy ? " disabled" : ""} aria-label="Settings for ${escapeHtml(profile.name)}" title="Profile settings" aria-haspopup="menu"><span class="btn-icon" data-icon="settings" aria-hidden="true"></span></button>
      </div>
    </div>`;
  }).join("");
  return section(
    "Profiles",
    `${rows}
    ${busy ? '<p class="settings-hint" role="status">Saving profile...</p>' : ""}
    ${error ? `<p class="settings-hint profile-error" role="alert">${escapeHtml(error)}</p>` : ""}`,
    `<button class="settings-action-button is-icon-only" type="button" data-profile-action="create" aria-label="New profile" title="New profile"${busy ? " disabled" : ""}><span class="btn-icon" data-icon="add" aria-hidden="true"></span></button>`,
  );
}

function extensionToken(input: HTMLInputElement): { start: number; end: number } {
  const value = input.value;
  let start = input.selectionStart ?? value.length;
  let end = input.selectionEnd ?? start;
  while (start > 0 && !/[\s,;]/.test(value[start - 1])) start -= 1;
  while (end < value.length && !/[\s,;]/.test(value[end])) end += 1;
  return { start, end };
}

/** The values in `to` that differ from `from`, compared field by field. */
function changedSettings(from: Settings, to: Settings): Partial<Settings> {
  const patch: Partial<Settings> = {};
  for (const key of Object.keys(to) as (keyof Settings)[]) {
    if (!sameValue(from[key], to[key])) {
      patch[key] = to[key] as never;
    }
  }
  return patch;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index]);
  }
  return left === right;
}

function playbackHtml(settings: Settings, android: boolean): string {
  return section(
    "Playback",
    `${toggleRow(
      "resumeOnLaunch",
      "Resume on launch",
      "Restore the queue, cursor and position.",
      settings.resumeOnLaunch,
    )}
    ${toggleRow(
      "resumeCollections",
      "Resume playlists",
      "Remember the queue and song position for each playlist. Shuffle and replaying the current playlist start fresh.",
      settings.resumeCollections,
    )}
    ${android ? toggleRow(
      "backgroundPlayback",
      "Background playback",
      "Keep playing when Wave is not visible and allow playback to resume from system media controls. When off, playback pauses as Wave leaves the screen.",
      settings.backgroundPlayback ?? true,
    ) : ""}
    ${android ? toggleRow(
      "stopPlaybackOnClose",
      "Stop playback when Wave closes",
      "Stop playback and remove its notification when Wave closes. When off, playback can continue after closing if background playback is enabled.",
      settings.stopPlaybackOnClose ?? false,
    ) : ""}
    ${android ? toggleRow(
      "headphoneBoost",
      "Boost headphone volume",
      "Add a 3 dB boost for headphones and Bluetooth audio. Bluetooth speakers may also be affected.",
      settings.headphoneBoost ?? true,
    ) : ""}
    ${toggleRow(
      "normalizeVolume",
      "Normalise volume",
      "Level songs to a similar loudness. Long or unknown-length recordings may use an estimate and are not boosted without a measured peak.",
      settings.normalizeVolume,
    )}
    ${toggleRow(
      "trimTrailingSilence",
      "Trim trailing silence",
      "Skip a quiet tail of at least one second at the end of music tracks. Detection uses a -50 dBFS threshold and keeps a short tail.",
      settings.trimTrailingSilence,
    )}
    <div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Equaliser</span>
        <span class="settings-hint">Ten bands, an automatic preamp that keeps a boost from clipping, and a safety limiter. Changes are heard as they are made. Curves measured for headphones can be imported from AutoEq or Equalizer APO files.</span>
      </div>
      <button class="pill" type="button" data-command="open-eq">Open</button>
    </div>`,
  ) + section(
    "Shuffle",
    `<p class="settings-hint">Choose how songs are arranged when shuffle is on.</p>
    <div class="choices" role="group" aria-label="Shuffle mode">${SHUFFLE_OPTIONS.map((option) => `
      <button class="choice${(settings.shuffleMode ?? "no-repeats") === option.value ? " is-on" : ""}" type="button" data-shuffle-mode="${option.value}" aria-pressed="${(settings.shuffleMode ?? "no-repeats") === option.value}">
        <span class="choice-mark" aria-hidden="true"></span>
        <span class="choice-text">
          <span class="settings-label">${escapeHtml(option.label)}</span>
          <span class="settings-hint">${escapeHtml(option.description)}</span>
        </span>
      </button>`).join("")}</div>`,
  );
}

function automixHtml(settings: AutomixSettings, mobile: boolean, nativePlayback: boolean): string {
  const advanced = section(
    "Advanced transition controls",
    `<p class="settings-hint">These options apply when Advanced fade is selected.</p>
    ${automixNumberRow("transitionLeadMs", "Transition lead", "Begin the transition this long before the end, up to 12 seconds.", settings.transitionLeadMs, "ms")}
    ${automixNumberRow("silenceThresholdDb", "Silence threshold", "Audio below this level is considered quiet, from -90 to -10 dB.", settings.silenceThresholdDb, "dB")}
    ${automixNumberRow("minSilenceMs", "Minimum quiet section", "Ignore quiet sections shorter than this.", settings.minSilenceMs, "ms")}
    ${automixNumberRow("maxLeadingSilenceMs", "Maximum silence at the start", "Limit how much leading silence may be removed.", settings.maxLeadingSilenceMs, "ms")}
    ${automixNumberRow("maxTrailingSilenceMs", "Maximum silence at the end", "Limit how much trailing silence may be removed.", settings.maxTrailingSilenceMs, "ms")}
    ${automixSelectRow("Beat mixing", "Choose how often beat-matched transitions are preferred.", "beatMode", settings.beatMode, AUTOMIX_BEAT_OPTIONS)}
    ${automixNumberRow("tempoTolerancePercent", "Tempo difference", "Maximum tempo difference for a beat match.", settings.tempoTolerancePercent, "%")}
    ${automixNumberRow("beatConfidencePercent", "Minimum beat confidence", "Reject a beat match below this confidence.", settings.beatConfidencePercent, "%")}
    ${automixNumberRow("mixLengthBeats", "Mix length", "Target overlap length when a beat match is available.", settings.mixLengthBeats, "beats")}`,
  );
  const sampleRate = mobile ? "" : automixSelectRow(
    "Output sample rate",
    "Desktop Web Audio playback only. Native playback and unsupported rates use the system default.",
    "sampleRate",
    settings.sampleRate,
    AUTOMIX_SAMPLE_RATE_OPTIONS,
  );

  const routeHint = nativePlayback
    ? device() === "android"
      ? "Android uses the system output rate and applies the selected fade timing to native crossfades."
      : "Current playback is using a native route, so custom transition timing and output sample rate are not applied."
    : "Custom transition timing and output sample rate apply to Web Audio playback. Android applies the selected fade during native crossfades.";
  return section(
    "Track fading",
    `<div class="settings-row is-segmented">
      <div class="settings-text">
        <span class="settings-label">Fade mode</span>
        <span class="settings-hint">Choose no fade, the fixed 300 ms fade, or advanced transitions.</span>
      </div>
      ${segmentedHtml("Fade mode", "automix-fade-mode", settings.fadeMode, AUTOMIX_FADE_OPTIONS)}
    </div>
    <p class="settings-hint automix-notice">${routeHint} Silence detection and beat matching are not implemented yet, so those choices currently use the selected fade.</p>
    ${automixSelectRow("Transition type", "Choose whether transitions crossfade or fade out before the next song.", "transitionType", settings.transitionType, AUTOMIX_TRANSITION_OPTIONS)}
    ${automixNumberRow("durationMs", "Crossfade duration", "Linked fade-in and fade-out length, from 0 to 12 seconds.", settings.durationMs, "ms", !settings.linkFades)}
    ${automixToggle("linkFades", "Link fade-in and fade-out", "Use one duration for both sides of the transition.", settings.linkFades)}
    ${automixNumberRow("fadeInMs", "Fade-in duration", "Independent incoming fade length.", settings.fadeInMs, "ms", settings.linkFades)}
    ${automixNumberRow("fadeOutMs", "Fade-out duration", "Independent outgoing fade length.", settings.fadeOutMs, "ms", settings.linkFades)}
    ${automixSelectRow("Fade curve", "Choose how quickly each side reaches its target level.", "curve", settings.curve, AUTOMIX_CURVE_OPTIONS)}
    ${automixToggle("automaticNext", "Automatic next", "Transition when playback advances to the next queued song.", settings.automaticNext)}
    ${automixToggle("manualSkip", "Manual skip", "Apply the transition when skipping forward or backward.", settings.manualSkip)}
    ${automixToggle("queueJump", "Queue jumps", "Apply the transition when selecting another queued song.", settings.queueJump)}
    ${automixNumberRow("shortTrackLimitMs", "Short-track limit", "Do not overlap tracks shorter than this. Set to 0 to disable.", settings.shortTrackLimitMs, "ms")}
    ${automixToggle("preserveSameAlbum", "Keep consecutive album tracks as-is", "Avoid automatic transitions between consecutive tracks from the same album.", settings.preserveSameAlbum)}
    ${automixToggle("preserveSameArtist", "Keep consecutive artist tracks as-is", "Avoid transitions between consecutive tracks by the same artist.", settings.preserveSameArtist)}
    ${automixToggle("preserveShuffledAlbum", "Keep shuffled album order as-is", "Avoid transitions while shuffled playback is moving through an album.", settings.preserveShuffledAlbum)}
    ${sampleRate}`,
  ) + advanced + section("Transition profiles", automixProfilesHtml(settings));
}

function automixToggle(key: AutomixToggleKey, label: string, hint: string, on: boolean): string {
  return `<div class="settings-row">
    <div class="settings-text"><span class="settings-label">${escapeHtml(label)}</span><span class="settings-hint">${escapeHtml(hint)}</span></div>
    <button class="switch${on ? " is-on" : ""}" type="button" role="switch" aria-checked="${on}" data-automix-toggle="${key}" aria-label="${escapeHtml(label)}"><span class="switch-knob"></span></button>
  </div>`;
}

function automixSelectRow(
  label: string,
  hint: string,
  key: string,
  selected: string,
  options: { value: string; label: string }[],
): string {
  const selectedLabel = options.find((option) => option.value === selected)?.label ?? "";
  return `<div class="settings-row automix-select-row">
    <div class="settings-text"><span class="settings-label">${escapeHtml(label)}</span><span class="settings-hint">${escapeHtml(hint)}</span></div>
    <button id="automix-${key}" class="selector-trigger automix-selector-trigger" type="button" data-automix-select="${key}" data-value="${escapeHtml(selected)}" aria-label="${escapeHtml(label)}" aria-expanded="false">
      <span class="selector-label">${escapeHtml(selectedLabel)}</span><span class="sort-chevron" aria-hidden="true"></span>
    </button>
  </div>`;
}

function automixNumberRow(
  key: string,
  label: string,
  hint: string,
  value: number,
  unit: string,
  disabled = false,
): string {
  const [min, max] = AUTOMIX_NUMBER_BOUNDS[key] ?? [0, 12000];
  return `<div class="settings-row">
    <div class="settings-text"><label class="settings-label" for="automix-${key}">${escapeHtml(label)}</label><span class="settings-hint">${escapeHtml(hint)}</span></div>
    <div class="settings-number"><input id="automix-${key}" type="number" inputmode="numeric" min="${min}" max="${max}" step="1" value="${value}" data-automix-number="${key}"${disabled ? " disabled" : ""}><span>${escapeHtml(unit)}</span></div>
  </div>`;
}

function automixProfilesHtml(settings: AutomixSettings): string {
  const profiles = settings.profiles.map((profile) => `
    <div class="settings-row is-stacked automix-profile">
      <div class="settings-row">
        <input class="search" type="text" aria-label="Profile name" value="${escapeHtml(profile.name)}" data-automix-profile-name="${escapeHtml(profile.id)}" maxlength="80">
        <button class="settings-action-button" type="button" data-automix-remove-profile="${escapeHtml(profile.id)}" aria-label="Delete ${escapeHtml(profile.name)}">Delete</button>
      </div>
      ${automixProfileSelect(profile.id, "transitionType", "Transition type", profile.options.transitionType ?? "", AUTOMIX_TRANSITION_OPTIONS)}
      ${automixProfileNumber(profile.id, "fadeInMs", "Fade-in", profile.options.fadeInMs)}
      ${automixProfileNumber(profile.id, "fadeOutMs", "Fade-out", profile.options.fadeOutMs)}
      ${automixProfileSelect(profile.id, "curve", "Fade curve", profile.options.curve ?? "", AUTOMIX_CURVE_OPTIONS)}
    </div>`).join("");
  const rules = settings.contextRules.map((rule, index) => {
    const profile = settings.profiles.find((entry) => entry.id === rule.profileId);
    const kind = AUTOMIX_CONTEXT_OPTIONS.find((option) => option.value === rule.kind)?.label ?? rule.kind;
    return `<div class="settings-row">
      <div class="settings-text"><span class="settings-label">${escapeHtml(kind)}: ${escapeHtml(rule.value)}</span><span class="settings-hint">Uses ${escapeHtml(profile?.name ?? "an unavailable profile")}.</span></div>
      <button class="settings-action-button" type="button" data-automix-remove-rule="${index}" aria-label="Remove ${escapeHtml(kind)} assignment">Remove</button>
    </div>`;
  }).join("");
  const selectedProfile = settings.profiles[0];
  const profileSelector = settings.profiles.length > 1
    ? automixSelectorButton(
      "Profile to assign",
      "data-automix-rule-profile",
      selectedProfile.id,
      selectedProfile.name,
    )
    : "";
  return `<p class="settings-hint automix-profile-hint">Profiles can be assigned to albums, artists, genres or playlists. Track overrides take precedence.</p>
    ${profiles}
    <div class="settings-row is-stacked automix-profile-create">
      <span class="settings-label">Create a profile</span>
      <div class="import-field automix-create-field"><input class="import-combo" type="text" data-automix-new-profile placeholder="Profile name" aria-label="New transition profile"><button class="settings-action-button" type="button" data-command="automix-create-profile">Add</button></div>
    </div>
    <div class="settings-row is-stacked automix-profile-assign">
      <span class="settings-label">Assign a profile</span>
      <div class="import-field automix-assign-field">
        ${profileSelector}
        ${automixSelectorButton("Context type", "data-automix-rule-kind", "album", "Album")}
        <input class="import-combo" type="text" data-automix-rule-value placeholder="Name or playlist ID" aria-label="Context name">
        <button class="settings-action-button" type="button" data-command="automix-add-rule"${settings.profiles.length === 0 ? " disabled" : ""}>Assign</button>
      </div>
    </div>
    ${rules}
  `;
}

function automixProfileSelect(
  id: string,
  key: "transitionType" | "curve",
  label: string,
  selected: string,
  options: { value: string; label: string }[],
): string {
  const choices = [{ value: "", label: "Use global" }, ...options];
  const selectedLabel = choices.find((option) => option.value === selected)?.label ?? "Use global";
  return `<div class="settings-row automix-select-row automix-profile-select-row">
    <span class="settings-label">${escapeHtml(label)}</span>
    ${automixSelectorButton(
      label,
      `data-automix-profile-select="${key}"`,
      selected,
      selectedLabel,
      `data-profile-id="${escapeHtml(id)}"`,
    )}
  </div>`;
}

function automixProfileNumber(id: string, key: "fadeInMs" | "fadeOutMs", label: string, value: number | undefined): string {
  return `<div class="settings-row"><label class="settings-label" for="automix-profile-${escapeHtml(id)}-${key}">${escapeHtml(label)}</label>
    <div class="settings-number"><input id="automix-profile-${escapeHtml(id)}-${key}" type="number" min="0" max="12000" step="1" value="${value ?? ""}" placeholder="Global" data-automix-profile-number="${key}" data-profile-id="${escapeHtml(id)}"><span>ms</span></div></div>`;
}

function nowPlayingHtml(settings: Settings, android: boolean): string {
  return section(
    "Now playing",
    `${toggleRow(
      "systemMediaControls",
      "System media controls",
      "Show the song in the system's own controls: the Windows media flyout, the lock screen and the media keys, or the media widget of a Linux desktop. The controls there play, pause, skip, seek and set the volume.",
      settings.systemMediaControls,
    )}
    ${android ? "" : toggleRow(
      "discordPresence",
      "Discord presence",
      "Show the song on your Discord profile, with the title, artist and a progress bar. Off until this is switched on.",
      settings.discordPresence ?? false,
    )}`,
  );
}

function appearanceHtml(
  settings: Settings,
  customName: string | null,
  archiveFonts: FontCandidate[],
  archiveFontIndex: number,
  busy: boolean,
  error: string,
): string {
  const selected = settings.font ?? "alte-haas";
  const choices = FONT_OPTIONS.map((option) => `
    <button class="choice${selected === option.value ? " is-on" : ""}" type="button" data-font="${option.value}" aria-pressed="${selected === option.value}"${busy ? " disabled" : ""}>
      <span class="choice-mark" aria-hidden="true"></span>
      <span class="choice-text">
        <span class="settings-label" style="font-family: ${escapeHtml(option.family)}, sans-serif">${escapeHtml(option.label)}</span>
        <span class="settings-hint">${escapeHtml(option.description)}</span>
      </span>
    </button>`).join("");
  const archive = archiveFonts.length > 0 ? `
    <div class="settings-row is-stacked">
      <label class="settings-label" for="font-archive">Choose one font from the ZIP</label>
      <select id="font-archive" class="settings-font-select" data-font-archive${busy ? " disabled" : ""}>
        ${archiveFonts.map((font, index) => `<option value="${index}"${index === archiveFontIndex ? " selected" : ""}>${escapeHtml(font.name)}</option>`).join("")}
      </select>
      <div class="settings-actions">
        <button class="pill pill-strong" type="button" data-command="use-archive-font"${busy ? " disabled" : ""}>Import selected font</button>
        <button class="pill" type="button" data-command="cancel-archive-font"${busy ? " disabled" : ""}>Cancel</button>
      </div>
    </div>` : "";

  return section(
    "Theme",
    `<div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Colour theme</span>
        <span class="settings-hint">Choose an adaptive or custom colour.</span>
      </div>
      <button class="settings-action-button" type="button" data-command="open-theme" aria-haspopup="dialog">Choose</button>
    </div>`,
  ) + section(
    "Font",
    `<p class="settings-hint">Choose a font for Wave. Custom fonts are stored on this device, one at a time.</p>
    <div class="choices" role="group" aria-label="Font">
      ${choices}
      <button class="choice${selected === "custom" && customName ? " is-on" : ""}" type="button" data-font="custom" aria-pressed="${selected === "custom" && !!customName}"${busy ? " disabled" : ""}>
        <span class="choice-mark" aria-hidden="true"></span>
        <span class="choice-text">
          <span class="settings-label">Custom font</span>
          <span class="settings-hint">${customName ? escapeHtml(customName) : "Import a TTF, OTF, WOFF, WOFF2 or ZIP file."}</span>
        </span>
      </button>
    </div>
    ${customName ? `<div class="settings-actions"><button class="pill" type="button" data-command="import-font"${busy ? " disabled" : ""}>Replace font</button></div>` : ""}
    ${archive}
    ${error ? `<p class="settings-font-error" role="alert">${escapeHtml(error)}</p>` : ""}`,
  ) + section(
    "Appearance",
    `<div class="settings-row is-segmented">
      <div class="settings-text">
        <span class="settings-label">Reduce motion</span>
        <span class="settings-hint">System follows the device preference. Reduce limits motion. Full uses full motion where available. The theme sweep and queue wash are the two effects people notice most.</span>
      </div>
      ${segmentedHtml("Reduce motion", "motion", settings.reduceMotion, MOTION_OPTIONS)}
    </div>`,
  );
}

function windowHtml(settings: Settings): string {
  return section(
    "Window",
    `${toggleRow(
      "showTitlebar",
      "Title bar",
      "Show window controls and the draggable title bar.",
      titlebarVisible(settings.showTitlebar),
    )}
    ${toggleRow(
      "rememberWindow",
      "Remember size and position",
      "Save where the window sat and restore it next launch.",
      settings.rememberWindow,
    )}
    <div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Saved window</span>
        <span class="settings-hint">Forget the remembered size and position, so the defaults apply again.</span>
      </div>
      <button class="pill" type="button" data-command="reset-window">Reset</button>
    </div>`,
  );
}

/** What the measured count was worked out from, so it is not walked again. */
let measuredFrom: AppState["tracks"] | null = null;
let measuredAt = -1;
let measuredTotal = 0;

/**
 * How many songs have a loudness reading. Counted once per library state, with
 * the pass's own progress folded in so a reading that lands is noticed.
 */
function measuredTracks(state: AppState): number {
  const at = state.analysing?.done ?? -1;
  if (measuredFrom === state.tracks && measuredAt === at) {
    return measuredTotal;
  }

  measuredFrom = state.tracks;
  measuredAt = at;

  let total = 0;
  for (const track of state.tracks) {
    if (track.lufs !== null) {
      total += 1;
    }
  }
  measuredTotal = total;
  return total;
}

function libraryHtml(state: AppState, settings: Settings, exportId: string): string {
  const collection = state.collections.find((collection) => collection.id === exportId);
  const notes: string[] = [];
  if (state.scanning) {
    notes.push("Scanning...");
  } else {
    notes.push(`${plural(state.tracks.length, "track")} in the library`);
    if (state.skipped > 0) {
      notes.push(`${state.skipped} non-audio file${state.skipped === 1 ? "" : "s"} skipped`);
    }
  }

  if (state.analysing) {
    notes.push(`Measuring loudness, ${state.analysing.done} of ${state.analysing.total}`);
  } else {
    const measured = measuredTracks(state);
    if (measured > 0 && measured < state.tracks.length) {
      notes.push(`${measured} of ${state.tracks.length} measured for volume`);
    }
  }

  const genres = state.genresProgress;
  if (genres && jobRunning(genres)) {
    notes.push(`Looking up genres, ${genres.done} of ${genres.total}`);
  }

  const errors = state.scanErrors.length
    ? `<ul class="settings-errors">${state.scanErrors
        .map((error) => `<li>${escapeHtml(error)}</li>`)
        .join("")}</ul>`
    : "";
  const info = state.libraryInfo;
  const storage = info
    ? `<p class="settings-hint">${escapeHtml(storageLine(info))}</p>`
    : "";

  const android = isAndroidPlatform;
  const busy = state.scanning ? " disabled" : "";

  return section(
    "Library",
    `${toggleRow(
      "showAutomaticCollections",
      "Automatic collections",
      "Show collections grouped by artist, album and genre.",
      settings.showAutomaticCollections,
    )}
    ${toggleRow(
      "audiobooksInAutomaticCollections",
      "Include audiobooks in automatic collections",
      "Include identified audiobooks in artist, album and genre collections.",
      settings.audiobooksInAutomaticCollections,
    )}
    <div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Duplicate songs</span>
        <span class="settings-hint">Compare songs with matching titles and artists, then choose which copies to keep.</span>
      </div>
      <button class="pill" type="button" data-command="check-duplicates">Check duplicates</button>
    </div>
    ${toggleRow(
      "generatedPlaylistRequireYoutubeMatch",
      "Require a YouTube match",
      "Check new songs while generating playlists, leave unmatched suggestions out and save matched videos for their later download. Songs already in your library are kept.",
      settings.generatedPlaylistRequireYoutubeMatch,
    )}
    <div class="settings-row">
      <div class="settings-text">
        <label class="settings-label" for="generated-playlist-songs">Generated playlist length</label>
        <span class="settings-hint">Choose ${GENERATED_PLAYLIST_SONGS_MIN} to ${GENERATED_PLAYLIST_SONGS_MAX} songs. Playlists may be shorter if not enough songs match.</span>
      </div>
      <div class="settings-number">
        <input id="generated-playlist-songs" type="number" inputmode="numeric" min="${GENERATED_PLAYLIST_SONGS_MIN}" max="${GENERATED_PLAYLIST_SONGS_MAX}" step="1" value="${settings.generatedPlaylistSongs}" data-setting-number="generatedPlaylistSongs">
        <span>songs</span>
      </div>
    </div>
    <div class="settings-row is-stacked">
      <span class="settings-label">Library folder</span>
      ${
        state.root && !android
          ? `<p class="folder-path">${pathLinkHtml(state.root, { kind: "directory", className: "folder-path" })}</p>`
          : ""
      }
      <div class="settings-actions">
        <button class="pill" type="button" data-command="open-folder"${state.root ? "" : " disabled"}>${android ? "Open in file manager" : "Open in Explorer"}</button>
        <button class="pill" type="button" data-command="rescan"${busy}>Rescan library</button>
        <button class="pill" type="button" data-command="fix-tags"${busy}>Fix tags and covers</button>
      </div>
      <p class="settings-hint">${escapeHtml(notes.join(". "))}</p>
      ${storage}
      ${errors}
    </div>
    <div class="settings-row is-stacked">
      <span class="settings-label">Export playlist</span>
      <p class="settings-hint">Save an ordered song list with its tags and lyrics as a .wavelist file. Edited audio is included and can make the export larger; other audio is not included.</p>
      <div class="import-field">
        <input class="import-combo" type="text" data-export-collection
          value="${escapeHtml(collection?.name ?? "")}"
          placeholder="Collection name" aria-label="Collection to export"
          role="combobox" aria-autocomplete="list" aria-expanded="false" autocomplete="off" spellcheck="false" />
        <button class="pill" type="button" data-command="export-playlist"${collection?.entries.length ? "" : " disabled"}>Export</button>
      </div>
    </div>`,
  ) + libraryUpdateHtml(state);
}

function libraryUpdateHtml(state: AppState): string {
  const status = state.libraryUpdateStatus;
  const progress = state.libraryUpdateProgress;
  const result = state.libraryUpdateResult;
  const version = status
    ? `Library update version ${status.version} of ${status.latestVersion}.`
    : "Checking the library update version...";
  const coverage = status
    ? `${plural(status.linked, "song")} ${status.linked === 1 ? "has" : "have"} a YouTube source; ${plural(status.pending, "song")} ${status.pending === 1 ? "needs" : "need"} checking; ${plural(status.eligible - status.pending, "song")} checked without a match.`
    : "";
  const left = progress && !state.libraryUpdateCancelling ? remainingLabel(progress) : "";
  const report = progress
    ? `${state.libraryUpdateCancelling ? "Stopping after the current requests." : `Checked ${progress.done} of ${progress.total}.`} ${plural(progress.found, "source")} found.${progress.title ? ` ${progress.title}` : ""}`
    : result
      ? `${result.cancelled ? "Update cancelled. " : ""}${plural(result.found, "source")} found; ${plural(result.unresolved, "song")} could not be matched.${result.failed ? ` ${plural(result.failed, "song")} could not be fully checked and can be retried.` : ""}`
      : "";
  const errorGroups = new Map<string, string[]>();
  for (const error of result?.errors ?? []) {
    const titles = errorGroups.get(error.message) ?? [];
    titles.push(error.title);
    errorGroups.set(error.message, titles);
  }
  const errors = [
    ...(state.libraryUpdateError ? [escapeHtml(state.libraryUpdateError)] : []),
    ...[...errorGroups].map(([message, titles]) => `${escapeHtml(message)}<br>${escapeHtml(titles.join(", "))}`),
  ];
  const disabled = !status || !!progress || state.scanning || (status.version >= status.latestVersion && status.eligible === 0);
  const label = progress ? "Updating..." : status && status.pending > 0 && (result?.cancelled || status.pending < status.eligible) ? "Resume update"
    : status && status.pending > 0 && status.version >= status.latestVersion ? "Update remaining songs"
    : status && status.version >= status.latestVersion ? "Retry missing sources" : "Update library";
  return section(
    "Library updates",
    `<div class="settings-row is-stacked">
      <span class="settings-label">Version 2: YouTube sources</span>
      <p class="settings-hint">${escapeHtml(version)} ${escapeHtml(coverage)}</p>
      <p class="settings-hint">New imports remember their YouTube video. This update skips songs already checked and uses the same title, artist and length matching rules as Spotify imports, using YouTube search details. No audio is downloaded or compared.</p>
      <p class="settings-hint">The selected video is a metadata match, not necessarily the original upload or recording. Unavailable and Tidal songs may remain unmatched. Audio, playlists, likes and listening history are not changed.</p>
      ${report ? `<p class="settings-hint" role="status">${escapeHtml(report)}</p>` : ""}
      ${left ? `<p class="settings-hint">${escapeHtml(left)}</p>` : ""}
      ${result?.unresolved ? `<p class="settings-hint">A song is left unlinked when no suitable YouTube match is found.</p>` : ""}
      ${errors.length ? `<ul class="settings-errors">${errors.map((error) => `<li>${error}</li>`).join("")}</ul>` : ""}
      ${result && result.failed > result.errors.length ? `<p class="settings-hint">Showing the first ${result.errors.length} songs with errors.</p>` : ""}
      <div class="settings-actions"><button class="pill" type="button" data-command="update-library"${disabled ? " disabled" : ""}>${escapeHtml(label)}</button>
      ${progress ? `<button class="pill" type="button" data-command="cancel-library-update"${state.libraryUpdateCancelling ? " disabled" : ""}>${state.libraryUpdateCancelling ? "Cancelling..." : "Cancel"}</button>` : ""}</div>
    </div>`,
  );
}

/** What the library holds on disk, in the wording the notes above use. */
function storageLine(info: LibraryInfo): string {
  const parts = [`Storage format ${info.formatVersion}`];
  if (info.missing > 0) {
    parts.push(
      `${plural(info.missing, "song")} missing, kept with their likes, playlists and history`,
    );
  }
  return parts.join(". ");
}

function analyticsHtml(
  settings: Settings,
  stats: AnalyticsStats | null,
  swell: SwellSummary | null,
): string {
  const notes: string[] = [];
  if (!settings.analyticsEnabled) {
    notes.push("Switched off, so nothing new is written");
  } else if (!stats) {
    notes.push("Could not be read");
  } else if (stats.plays === 0) {
    notes.push("Nothing played yet");
  } else {
    notes.push(plural(stats.plays, "listen"));
    if (stats.firstPlayAt !== null) {
      notes.push(`since ${new Date(stats.firstPlayAt).toLocaleDateString()}`);
    }
    notes.push(formatSize(stats.sizeBytes));
  }

  const figures =
    swell && swell.plays > 0
      ? `<p class="settings-hint">${escapeHtml(swellLine(swell))}</p>`
      : "";

  return section(
    "Wave Swell",
    `${toggleRow(
      "analyticsEnabled",
      "Keep a listening record",
      "Saves what you play, and what you skip or like, to a database on this computer. It is never sent anywhere; it is what Wave Swell, and any future recommendations, are built from.",
      settings.analyticsEnabled,
    )}
    <div class="settings-row is-stacked">
      <span class="settings-label">Local database</span>
      ${
        stats && stats.path
          ? `<p class="folder-path">${pathLinkHtml(stats.path, { className: "folder-path" })}</p>`
          : `<p class="settings-hint">The record could not be opened, so nothing is being kept.</p>`
      }
      <p class="settings-hint">${escapeHtml(notes.join(". "))}.</p>
      ${figures}
      <p class="settings-hint">Export a backup or import one to replace this listening record.</p>
      <div class="settings-actions">
        <button class="pill" type="button" data-command="import-analytics">Import</button>
        <button class="pill" type="button" data-command="export-analytics">Export</button>
        <button class="pill" type="button" data-command="clear-analytics"${
          stats && stats.plays > 0 ? "" : " disabled"
        }>Clear</button>
      </div>
    </div>`,
  );
}

/** One line of the year so far, the same shape the pane opens on. */
function swellLine(swell: SwellSummary): string {
  const parts = [
    `${formatTotalDuration(swell.msListened)} listened in ${new Date().getFullYear()}`,
  ];
  if (swell.plays > 0) {
    parts.push(plural(swell.plays, "stream"));
  }
  const artist = swell.topArtists[0];
  if (artist) {
    parts.push(`top artist ${artist.artist}`);
  }
  if (swell.genresExplored > 0) {
    parts.push(`${plural(swell.genresExplored, "genre")} explored`);
  }
  return `${parts.join(", ")}.`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) {
    return `${Math.round(kilobytes)} KB`;
  }
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

/** The updater: the switch, what is waiting, and the button that acts on it. */
function updatesHtml(state: AppState, settings: Settings): string {
  const { update, updateChecking, updateProgress, updateError, appVersion } = state;

  const installing = updateProgress !== null;
  const label = installing
    ? "Updating..."
    : updateChecking
      ? "Checking..."
      : update
        ? `Update to ${update.version}`
        : "Check for updates";

  const notes: string[] = [];
  if (appVersion) {
    notes.push(`Wave ${appVersion}`);
  }
  if (installing) {
    notes.push(updateChecking ? "looking for a newer release" : "downloading the newer release");
  } else if (update) {
    notes.push(`Wave ${update.version} is available`);
  } else if (updateChecking) {
    notes.push("looking for a newer release");
  } else if (updateError) {
    notes.push("the last check did not go through");
  } else if (settings.autoUpdate) {
    notes.push("up to date");
  } else {
    notes.push("automatic checks are off");
  }

  const errors = updateError
    ? `<ul class="settings-errors"><li>${escapeHtml(updateError)}</li></ul>`
    : "";

  return section(
    "Updates",
    `${toggleRow(
      "autoUpdate",
      "Automatic updates",
      "Look for a newer release when Wave opens, and say so when there is one. The check is a single request to the releases page; nothing about you or your library is sent.",
      settings.autoUpdate,
    )}
    <div class="settings-row is-stacked">
      <span class="settings-label">Version</span>
      <p class="settings-hint">${escapeHtml(notes.join(", "))}.</p>
      <div class="settings-actions">
        <button class="pill" type="button" data-command="check-update"${
          updateChecking || installing ? " disabled" : ""
        }>${escapeHtml(label)}</button>
      </div>
      ${errors}
    </div>`,
  );
}

function developerHtml(settings: Settings, view: DiagnosticView): string {
  const { status, automaticStop, busy, canRecord } = view;
  const active = status?.active === true;
  const available = status?.available === true;
  const label = !status ? "Unavailable in this build."
    : active ? "Recording is active."
    : automaticStop ? "Recording stopped automatically and is retained."
    : available ? "Recording is inactive and retained."
    : "Recording is inactive.";
  const size = status && available ? ` ${formatSize(status.bytes)} retained.` : "";
  const limits = status
    ? ` Stops automatically after ${Math.round(status.maxDurationSeconds / 60)} minutes or ${formatSize(status.limitBytes)}, whichever comes first.`
    : "";
  const disabled = busy || !status;
  const startDisabled = disabled || !canRecord || active || available;
  const retainedDisabled = disabled || active || !available;
  return section(
    "Developer",
    `${toggleRow(
      "localApiEnabled",
      "Local API",
      "Allow programs on this device to control Wave through a local HTTP API. It listens on 127.0.0.1:45679 by default and has no authentication.",
      settings.localApiEnabled,
    )}
    <div class="settings-row is-stacked">
      <span class="settings-label">CPU diagnostic</span>
      <p class="settings-hint">Records performance counters and app state on this device only.${limits}</p>
      <p class="settings-hint" role="status">${label}${size}</p>
      ${status && !canRecord ? '<p class="settings-hint">Frontend diagnostic events are unavailable.</p>' : ""}
      ${available && !active ? '<p class="settings-hint">Delete the retained recording before starting another.</p>' : ""}
      <div class="settings-actions">
        ${active
          ? `<button class="pill" type="button" data-command="diagnostic-stop"${disabled ? " disabled" : ""}>Stop</button>`
          : `<button class="pill" type="button" data-command="diagnostic-start"${startDisabled ? " disabled" : ""}>Start</button>`}
        <button class="pill" type="button" data-command="diagnostic-export"${retainedDisabled ? " disabled" : ""}>Export</button>
        <button class="pill" type="button" data-command="diagnostic-delete"${retainedDisabled ? " disabled" : ""}>Delete</button>
      </div>
    </div>`,
  );
}

function searchHtml(settings: Settings): string {
  const choices = SEARCH_ALGORITHMS.map(
    (algorithm) => `
      <button class="choice${settings.searchAlgorithm === algorithm.id ? " is-on" : ""}" type="button" data-algorithm="${algorithm.id}" aria-pressed="${settings.searchAlgorithm === algorithm.id}">
        <span class="choice-mark" aria-hidden="true"></span>
        <span class="choice-text">
          <span class="settings-label">${escapeHtml(algorithm.label)}</span>
          <span class="settings-hint">${escapeHtml(algorithm.description)}</span>
        </span>
      </button>`,
  ).join("");

  return section(
    "Search",
    `<p class="settings-hint">Used by every search field, including the library filter.</p><div class="choices" role="group" aria-label="Search algorithm">${choices}</div>`,
  );
}

/** The commands available from the compact list. */
function dropRowsHtml(root: string | null): string {
  const folder = `<button
      class="drop-item"
      type="button"
      data-command="open-folder"
      aria-label="${isAndroidPlatform ? "Open in file manager" : "Open in Explorer"}"
      title="${isAndroidPlatform ? "Open in file manager" : "Open in Explorer"}"${root ? "" : " disabled"}
    >
      <span class="btn-icon" data-icon="folder"></span>
    </button>`;

  return `
    <button
      class="drop-item"
      type="button"
      data-command="open-settings"
      aria-label="Open settings"
      title="Open settings"
    >
      <span class="btn-icon" data-icon="settings"></span>
    </button>
    <button
      class="drop-item"
      type="button"
      data-command="open-eq"
      aria-label="Equaliser"
      title="Equaliser"
    >
      <span class="btn-icon" data-icon="eq"></span>
    </button>
    <button
      class="drop-item"
      type="button"
      data-command="fix-tags"
      aria-label="Fix tags and covers"
      title="Fix tags and covers"
    >
      <span class="btn-icon" data-icon="covers"></span>
    </button>
    ${folder}`;
}

function section(title: string, inner: string, action = ""): string {
  const heading = `<h3 class="settings-title">${escapeHtml(title)}</h3>`;
  return `<section class="settings-section">
    ${action ? `<div class="settings-section-head">${heading}${action}</div>` : heading}
    ${inner}
  </section>`;
}

function categoryHtml(id: Category, current: Category, inner: string): string {
  return `<div class="settings-category" data-settings-page="${id}"${id === current ? "" : " hidden"}>${inner}</div>`;
}

function toggleRow(key: ToggleKey, label: string, hint: string, on: boolean, disabled = false): string {
  return `
    <div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">${escapeHtml(label)}</span>
        <span class="settings-hint">${escapeHtml(hint)}</span>
      </div>
      <button class="switch${on ? " is-on" : ""}" type="button" role="switch" aria-checked="${on}" data-toggle="${key}" aria-label="${escapeHtml(label)}"${disabled ? " disabled" : ""}>
        <span class="switch-knob"></span>
      </button>
    </div>`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
