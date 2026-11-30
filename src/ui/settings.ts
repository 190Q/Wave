import { forgetCaptured, prepareAnalyticsTransfer } from "../lib/analytics";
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
import { KEYBIND_GROUPS, SLOT_ACTIONS, SLOT_COUNT, slotLabel } from "../lib/keybinds";
import { SEARCH_ALGORITHMS } from "../lib/search";
import {
  captureWindowSlot,
  checkForUpdates,
  exportCollection,
  fixTagsAndCovers,
  getState,
  jobRunning,
  refreshAnalytics,
  rescanLibrary,
  setNotice,
  subscribe,
  updateSettings,
  type AppState,
} from "../lib/state";
import type {
  AnalyticsStats,
  LibraryInfo,
  ReduceMotionMode,
  SearchAlgorithm,
  Settings,
  SwellSummary,
  WindowGeometry,
} from "../types";
import { createPanel } from "./drop";
import { confirmDialog } from "./confirm";
import { mountCollectionPicker } from "./collection-picker";
import { openEq } from "./eq";
import { fillIcons } from "./icons";
import { placePicker } from "./picker";
import { claimPopup, listenForBackdropPress, releasePopup, withPopupOpen } from "./popups";
import { openUpdate } from "./update";

const DIALOG_MS = 220;

/** The settings that are plain on/off switches. */
type ToggleKey =
  | "resumeOnLaunch"
  | "resumeCollections"
  | "backgroundPlayback"
  | "headphoneBoost"
  | "rememberWindow"
  | "showTitlebar"
  | "normalizeVolume"
  | "analyticsEnabled"
  | "systemMediaControls"
  | "discordPresence"
  | "localApiEnabled"
  | "autoUpdate";

const MOTION_OPTIONS: { value: ReduceMotionMode; label: string }[] = [
  { value: "system", label: "System" },
  { value: "on", label: "Reduce" },
  { value: "off", label: "Full" },
];

/** Set while the settings panel is mounted, so a shortcut can open it. */
let openSettingsPanel: (() => void) | null = null;

/** Opens the settings dialog, the same as pressing its button. */
export function openSettings(): void {
  openSettingsPanel?.();
}

export function mountSettings(): void {
  const dialog = element<HTMLDialogElement>("settings-dialog");
  const trigger = element("settings-open");
  const closeButton = element("settings-close");
  const saveButton = element<HTMLButtonElement>("settings-save");
  const body = element("settings-body");
  const dropToggle = element("settings-toggle");
  const dropList = element("settings-drop-list");

  if (!dialog || !trigger || !closeButton || !saveButton || !body || !dropToggle || !dropList) {
    return;
  }

  const android = device() === "android";

  /** What the panel is editing. Committed only on Save, discarded otherwise. */
  let draft: Settings = { ...getState().settings };

  /** Which slot's action list is expanded, if any. */
  let openSlot: number | null = null;
  let refreshPending = false;
  let lastBodyScrollTop = body.scrollTop;

  let closeTimer: number | null = null;
  let analyticsTransferPending = false;
  let exportId = "all";
  const selectedExport = () => getState().collections.find((collection) => collection.id === exportId)
    ?? getState().collections[0];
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
    // Already up: reopening would discard the draft and replay the pop.
    if (dialog.open && !dialog.classList.contains("is-closed")) {
      return;
    }
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    // Every open starts from what is actually stored.
    draft = { ...getState().settings };
    openSlot = null;
    body.scrollTop = 0;
    render();
    claimPopup(closeDialog);
    // Start collapsed, then let the stylesheet play it in.
    dialog.classList.add("is-closed");
    trigger.classList.add("is-open");
    if (!dialog.open) {
      dialog.showModal();
    }
    setOrigin();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    placeThumb(false);
    void loadAnalytics();
    void refreshDiagnosticStatus();
  };

  const closeDialog = (): void => {
    exportPicker.close();
    if (!dialog.open || dialog.classList.contains("is-closed")) {
      return;
    }
    openSlot = null;
    setOrigin();
    dialog.classList.add("is-closed");
    trigger.classList.remove("is-open");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releasePopup(closeDialog);
    }, DIALOG_MS);
  };

  /** The panel when it fits, and the compact list when it does not. */
  const panel = createPanel({
    dialog,
    body,
    toggle: dropToggle,
    face: trigger,
    show: openDialog,
    hide: closeDialog,
    render: () => {
      dropList.innerHTML = dropRowsHtml(getState().root);
      fillIcons(dropList);
    },
  });

  const placeSlotPicker = (): void => {
    if (openSlot === null) {
      return;
    }
    const anchor = body.querySelector<HTMLElement>(`[data-slot-open="${openSlot}"]`);
    const picker = body.querySelector<HTMLElement>(".slot-row .slot-picker");
    if (!anchor || !picker) {
      return;
    }

    placePicker(picker, anchor, dialog.getBoundingClientRect());
  };

  const setOpenSlot = (index: number | null): void => {
    if (openSlot !== null) {
      const trigger = body.querySelector<HTMLElement>(`[data-slot-open="${openSlot}"]`);
      trigger?.classList.remove("is-open");
      trigger?.setAttribute("aria-expanded", "false");
      body.querySelector(".slot-row .slot-picker")?.remove();
    }
    openSlot = index;
    if (index === null) {
      return;
    }
    const trigger = body.querySelector<HTMLElement>(`[data-slot-open="${index}"]`);
    const row = trigger?.closest<HTMLElement>(".slot-row");
    if (!trigger || !row) {
      openSlot = null;
      return;
    }
    trigger.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    row.insertAdjacentHTML("beforeend", slotPickerHtml(index, draft.shortcutSlots[index] ?? ""));
    placeSlotPicker();
  };

  const render = (): void => {
    exportPicker.close();
    refreshPending = false;
    const scrollTop = body.scrollTop;
    const focusedSlot = (document.activeElement as HTMLElement | null)
      ?.closest<HTMLElement>("[data-slot-open]")?.dataset.slotOpen;
    const state = getState();
    body.innerHTML = [
      playbackHtml(draft, android || isAndroidPlatform),
      nowPlayingHtml(draft, android || isAndroidPlatform),
      appearanceHtml(draft),
      android ? "" : windowHtml(draft),
      libraryHtml(state, selectedExport()?.id ?? ""),
      analyticsHtml(draft, listeningStats, listeningSwell),
      searchHtml(draft),
      android ? "" : shortcutsHtml(draft, state.windowSlots, openSlot),
      developerHtml(draft, !android && !isAndroidPlatform, diagnosticView()),
      updatesHtml(state, draft),
    ].join("");
    body.scrollTop = scrollTop;
    lastBodyScrollTop = body.scrollTop;
    if (focusedSlot !== undefined) {
      body.querySelector<HTMLElement>(`[data-slot-open="${focusedSlot}"]`)?.focus({ preventScroll: true });
    }
    placeSlotPicker();
    placeThumb(false);
    paintSave();
  };

  const refresh = (): void => {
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

  /** Only what the draft actually changes, so nothing else is written back. */
  const pendingPatch = (): Partial<Settings> =>
    changedSettings(getState().settings, draft);

  /** There is only something to save while the draft differs from storage. */
  const paintSave = (): void => {
    saveButton.hidden = Object.keys(pendingPatch()).length === 0;
  };

  /** Slides the highlight under the chosen segment, rather than jumping. */
  const placeThumb = (animate: boolean): void => {
    const group = body.querySelector<HTMLElement>(".segmented");
    const thumb = group?.querySelector<HTMLElement>(".segmented-thumb");
    const chosen = group?.querySelector<HTMLElement>(".segment.is-on");
    if (!group || !thumb || !chosen) {
      return;
    }


    thumb.classList.toggle("no-anim", !animate);
    thumb.style.width = `${chosen.offsetWidth}px`;
    thumb.style.transform = `translateX(${chosen.offsetLeft}px)`;

    if (!animate) {
      void thumb.offsetWidth;
      thumb.classList.remove("no-anim");
    }
  };

  body.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;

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
        next.headphoneBoost = !(next.headphoneBoost ?? true);
      } else {
        next[key] = !next[key];
      }
      draft = next;
      paintToggle(toggle, key === "showTitlebar" ? titlebarVisible(next.showTitlebar) : next[key] ?? false);
      paintSave();
      return;
    }

    const motion = target.closest<HTMLElement>("[data-motion]");
    if (motion?.dataset.motion) {
      draft = { ...draft, reduceMotion: motion.dataset.motion as ReduceMotionMode };
      paintChoice(motion, ".segmented", "[data-motion]");
      placeThumb(true);
      paintSave();
      return;
    }

    const algorithm = target.closest<HTMLElement>("[data-algorithm]");
    if (algorithm?.dataset.algorithm) {
      draft = { ...draft, searchAlgorithm: algorithm.dataset.algorithm as SearchAlgorithm };
      paintChoice(algorithm, ".choices", "[data-algorithm]");
      paintSave();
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

    const slotOption = target.closest<HTMLElement>("[data-slot-set]");
    if (slotOption?.dataset.slotSet) {
      const index = Number(slotOption.dataset.slotSet);
      const action = slotOption.dataset.action ?? "";
      const slots = [...draft.shortcutSlots];
      while (slots.length < SLOT_COUNT) {
        slots.push("");
      }
      slots[index] = action;
      draft = { ...draft, shortcutSlots: slots.slice(0, SLOT_COUNT) };
      setOpenSlot(null);
      if (action.startsWith("snap-window")) {
        void captureWindowSlot(index);
      }
      render();
      body.querySelector<HTMLElement>(`[data-slot-open="${index}"]`)?.focus({ preventScroll: true });
      return;
    }

    const command = target.closest<HTMLElement>("[data-command]");
    if (command?.dataset.command) {
      void runCommand(command.dataset.command);
    }
  });

  /** The commands act at once; only the values wait for Save. */
  const runCommand = async (command: string): Promise<void> => {
    switch (command) {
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
        if (action === "delete" && !(await withPopupOpen(dialog, closeDialog, () => confirmDialog({
          title: "Delete CPU diagnostic",
          message: "Delete the retained recording? Export it first if you want to keep it.",
          confirmLabel: "Delete",
          danger: true,
        })))) return;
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
  closeButton.addEventListener("click", closeDialog);

  saveButton.addEventListener("click", () => {
    const patch = pendingPatch();
    if (Object.keys(patch).length === 0) {
      return;
    }
    void updateSettings(patch).then((saved) => {
      if (!saved) {
        return;
      }
      setNotice("Settings saved.");
      draft = { ...getState().settings };
      render();
    });
  });

  listenForBackdropPress(dialog, () => {
    if (device() === "desktop") {
      closeDialog();
    }
  });

  // Escape closes natively; intercept it so the same animation plays.
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (exportPicker.isOpen) {
      exportPicker.close();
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
    closeDialog();
  });

  // A scan, a notice or a shortcut can land while the panel is open, so keep it
  // in step. An edited draft is left alone until it has been saved.
  subscribe(() => {
    if (!dialog.open || dialog.classList.contains("is-closed")) {
      return;
    }
    if (Object.keys(pendingPatch()).length === 0) {
      draft = { ...getState().settings };
    }
    refresh();
  });

  subscribeDiagnostics(() => {
    if (dialog.open && !dialog.classList.contains("is-closed")) refresh();
  });

  const dismissPicker = (): void => {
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
}

function paintToggle(button: HTMLElement, on: boolean): void {
  button.classList.toggle("is-on", on);
  button.setAttribute("aria-checked", String(on));
}

/** Moves the highlight within one group of mutually exclusive buttons. */
function paintChoice(button: HTMLElement, container: string, selector: string): void {
  const group = button.closest(container);
  if (!group) {
    return;
  }
  for (const sibling of group.querySelectorAll<HTMLElement>(selector)) {
    sibling.classList.toggle("is-on", sibling === button);
  }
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
    <div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Equaliser</span>
        <span class="settings-hint">Ten bands, an automatic preamp that keeps a boost from clipping, and a safety limiter. Changes are heard as they are made. Curves measured for headphones can be imported from AutoEq or Equalizer APO files.</span>
      </div>
      <button class="pill" type="button" data-command="open-eq">Open</button>
    </div>`,
  );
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

function appearanceHtml(settings: Settings): string {
  const segments = MOTION_OPTIONS.map(
    (option) => `
      <button class="segment${settings.reduceMotion === option.value ? " is-on" : ""}" type="button" data-motion="${option.value}">${escapeHtml(option.label)}</button>`,
  ).join("");

  return section(
    "Appearance",
    `<div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">Reduce motion</span>
        <span class="settings-hint">Overrides the system setting. The theme sweep and the queue wash are the two effects people notice most.</span>
      </div>
      <div class="segmented">
        <span class="segmented-thumb" aria-hidden="true"></span>
        ${segments}
      </div>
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

function libraryHtml(state: AppState, exportId: string): string {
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
    `<div class="settings-row is-stacked">
      <span class="settings-label">Library folder</span>
      ${
        state.root && !android
          ? `<p class="folder-path" title="${escapeHtml(state.root)}">${escapeHtml(state.root)}</p>`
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
          aria-expanded="false" autocomplete="off" spellcheck="false" />
        <button class="pill" type="button" data-command="export-playlist"${collection?.entries.length ? "" : " disabled"}>Export</button>
      </div>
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
          ? `<p class="folder-path" title="${escapeHtml(stats.path)}">${escapeHtml(stats.path)}</p>`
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
    notes.push("downloading the newer release");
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

function developerHtml(settings: Settings, supportsLocalApi: boolean, view: DiagnosticView): string {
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
    `${supportsLocalApi ? toggleRow(
      "localApiEnabled",
      "Local API",
      "Allow programs on this device to control Wave through a local HTTP API. It listens on 127.0.0.1:45679 by default and has no authentication.",
      settings.localApiEnabled ?? false,
    ) : ""}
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
      <button class="choice${settings.searchAlgorithm === algorithm.id ? " is-on" : ""}" type="button" data-algorithm="${algorithm.id}">
        <span class="choice-mark" aria-hidden="true"></span>
        <span class="choice-text">
          <span class="settings-label">${escapeHtml(algorithm.label)}</span>
          <span class="settings-hint">${escapeHtml(algorithm.description)}</span>
        </span>
      </button>`,
  ).join("");

  return section(
    "Search",
    `<p class="settings-hint">Used by every search field, including the library filter.</p><div class="choices">${choices}</div>`,
  );
}

function slotPickerHtml(index: number, assigned: string): string {
  return `<div class="slot-picker">
    ${[{ id: "", label: "Unassigned" }, ...SLOT_ACTIONS]
      .map(
        (action) => `
      <button class="slot-option${action.id === assigned ? " is-on" : ""}" type="button" data-slot-set="${index}" data-action="${escapeHtml(action.id)}"${action.id === assigned ? ' aria-current="true"' : ""}>${escapeHtml(action.label)}</button>`,
      )
      .join("")}
  </div>`;
}

function shortcutsHtml(
  settings: Settings,
  windowSlots: (WindowGeometry | null)[],
  openSlot: number | null,
): string {
  const slots = Array.from({ length: SLOT_COUNT }, (_, index) => {
    const assigned = settings.shortcutSlots[index] ?? "";
    const current = SLOT_ACTIONS.find((action) => action.id === assigned);
    const expanded = openSlot === index;
    const name = escapeHtml(slotLabel(index + 1));
    const note = snapNote(assigned, windowSlots[index] ?? null);

    const picker = expanded ? slotPickerHtml(index, assigned) : "";

    return `
      <div class="slot-row">
        <div class="slot-head">
          <span class="slot-key">${name}</span>
          <button class="slot-trigger${expanded ? " is-open" : ""}" type="button" data-slot-open="${index}" aria-expanded="${expanded}" aria-label="${name} action">
            <span class="slot-trigger-label">${escapeHtml(current?.label ?? "Unassigned")}</span>
            <span class="sort-chevron" aria-hidden="true"></span>
          </button>
        </div>
        ${note}
        ${picker}
      </div>`;
  }).join("");

  const reference = KEYBIND_GROUPS.map(
    (group) => `
      <div class="keybind-group">
        <h4 class="keybind-title">${escapeHtml(group.title)}</h4>
        ${group.note ? `<p class="settings-hint">${escapeHtml(group.note)}</p>` : ""}
        ${group.binds
          .map(
            (bind) => `
              <div class="keybind-row">
                <span class="keybind-keys">${escapeHtml(bind.keys)}</span>
                <span class="keybind-action">${escapeHtml(bind.action)}</span>
              </div>`,
          )
          .join("")}
      </div>`,
  ).join("");

  return section(
    "Shortcuts",
    `<div class="settings-row is-stacked">
      <span class="settings-label">Action slots</span>
      <p class="settings-hint">Bound to Ctrl+Shift+1 through Ctrl+Shift+9. A snap slot remembers the window as it stands when you pick it.</p>
      ${slots}
    </div>
    <div class="settings-row is-stacked">
      <span class="settings-label">Keybinds</span>
      ${reference}
    </div>`,
  );
}

/** Where a snap slot will put the window, so the choice is not a guess. */
function snapNote(assigned: string, frame: WindowGeometry | null): string {
  if (!assigned.startsWith("snap-window")) {
    return "";
  }
  if (!frame) {
    return `<p class="settings-hint">No frame saved yet</p>`;
  }

  const what =
    assigned === "snap-window-size"
      ? `Resizes back to ${frame.width}x${frame.height}`
      : assigned === "snap-window-position"
        ? `Moves back to ${frame.x},${frame.y}`
        : `Snaps back to ${frame.width}x${frame.height}`;

  return `<p class="settings-hint">${what}</p>`;
}

/** The compact list: the settings that act at once, rather than waiting for Save. */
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

function section(title: string, inner: string): string {
  return `<section class="settings-section">
    <h3 class="settings-title">${escapeHtml(title)}</h3>
    ${inner}
  </section>`;
}

function toggleRow(key: ToggleKey, label: string, hint: string, on: boolean): string {
  return `
    <div class="settings-row">
      <div class="settings-text">
        <span class="settings-label">${escapeHtml(label)}</span>
        <span class="settings-hint">${escapeHtml(hint)}</span>
      </div>
      <button class="switch${on ? " is-on" : ""}" type="button" role="switch" aria-checked="${on}" data-toggle="${key}" aria-label="${escapeHtml(label)}">
        <span class="switch-knob"></span>
      </button>
    </div>`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
