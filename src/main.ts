import "./assets/icons/icons.css";
import "@fontsource-variable/inter";
import "@fontsource-variable/manrope";
import "@fontsource-variable/source-sans-3";
import { mountActivity } from "./lib/activity-platform";
import { mountApi } from "./lib/api";
import { device, initDevice, isTouch } from "./lib/device";
import { mountDiagnostics } from "./lib/diagnostics";
import { mountFonts } from "./lib/fonts";
import { finishProfileSwitch, finishProfileWindowSwitch, reportFrontendStartup, showMainWindow } from "./lib/ipc";
import { mountMotion } from "./lib/motion";
import { mountPresence } from "./lib/presence";
import { startPluginSystem } from "./lib/plugins";
import { reportInitialization } from "./lib/startup-health";
import { startupMark } from "./lib/startup-timing";
import {
  getState,
  init,
  miniPlayerEntryBlocked,
  player,
  profileInitialised,
  profileSwitchInProgress,
  reconcileAfterStartup,
  setNotice,
  startBackgroundServices,
  stepTrack,
  subscribe,
  toggleAlwaysOnTop,
  toggleMiniPlayer,
  toggleQueue,
  whenArtworkReady,
} from "./lib/state";
import { SKELETON_PREVIEW } from "./lib/loading-preview";
import { stepLater } from "./lib/steps";
import { runSlotAction } from "./ui/actions";
import { mountBookmarks } from "./ui/modal-bookmarks";
import { mountChapterPicker } from "./ui/popup-chapter-picker";
import { mountConfirm } from "./ui/popup-confirm";
import { mountDock, stepVolumeFromKey, toggleCurrentLike } from "./ui/dock";
import { mountDockTitle } from "./ui/dock-title";
import { mountEq } from "./ui/page-equaliser";
import { mountHero } from "./ui/hero";
import { mountIcons } from "./ui/icons";
import { mountImportDialog, openImport } from "./ui/modal-import";
import { mountAndroidKeyboard } from "./ui/keyboard";
import { mountLibrary } from "./ui/library";
import { mountMiniPlayer } from "./ui/mini-player";
import { createNoticeVisibility } from "./ui/notice-visibility";
import { mountQueue } from "./ui/queue";
import { mountScrollbars } from "./ui/scrollbars";
import { mountPathLinks } from "./ui/path-links";
import { mountSeekTime, openSeekTime } from "./ui/popup-seek-time";
import { createSheetVisibility } from "./ui/sheet-visibility";
import { mountSettings, openSettings } from "./ui/modal-settings";
import { mountStartup, PROFILE_TRANSITION_KEY, showProfileTransitionRetry } from "./ui/startup";
import { listenForSwipeUp } from "./ui/swipe-dismiss";
import { mountTheme } from "./ui/modal-theme";
import { mountTitlebar } from "./ui/titlebar";
import { focusSearch } from "./ui/popup-search";
import { mountTopbar } from "./ui/topbar";
import { mountTouch } from "./ui/touch";
import { mountTrackEditor } from "./ui/modal-track-editor";
import { mountTrackAutomixEditor } from "./ui/modal-track-automix";
import { mountDuplicates } from "./ui/modal-duplicates";
import { mountUpdate } from "./ui/modal-update";

const NOTICE_TIMEOUT_MS = 6000;
startupMark("frontend_loaded");

function mount(switchingProfile: boolean): void {
  initDevice();
  mountTouch();
  const root = document.documentElement;
  let previousReady: boolean | undefined;
  const syncSkeletonLoading = (): void => {
    const ready = getState().ready;
    if (ready === previousReady) return;
    previousReady = ready;
    root.classList.toggle("is-skeleton-loading", SKELETON_PREVIEW || !ready);
    for (const child of document.getElementById("stage")?.children ?? []) {
      if (child instanceof HTMLElement && !child.classList.contains("titlebar")) child.inert = !ready;
    }
  };
  syncSkeletonLoading();
  subscribe(syncSkeletonLoading);
  mountAndroidKeyboard();
  void mountDiagnostics();
  mountActivity();
  if (device() === "desktop" && !switchingProfile) {
    document.documentElement.classList.remove("is-starting");
  } else {
    void showMainWindow().then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => startupMark("shell_frame")));
    }).catch(() => {});
  }
  mountIcons();
  mountPathLinks();
  mountMotion();
  mountFonts();
  mountScrollbars();
  const miniPlayer = mountMiniPlayer();
  const stopStartup = mountStartup();
  if (device() === "desktop" && !switchingProfile) stopStartup();
  mountTitlebar();
  mountTopbar();
  const sheetVisibility = device() === "desktop" ? undefined : createSheetVisibility();
  mountHero(sheetVisibility);
  mountDock(sheetVisibility, miniPlayer);
  mountDockTitle();
  mountQueue(sheetVisibility);
  mountLibrary();
  mountImportDialog();
  mountConfirm();
  mountSeekTime();
  mountBookmarks();
  mountChapterPicker();
  mountTrackEditor();
  mountTrackAutomixEditor();
  mountDuplicates();
  mountTheme();
  const startPluginSettings = mountSettings();
  mountEq();
  mountUpdate();
  mountApi();
  mountPresence();
  mountStatus();
  mountShortcuts();
  startupMark("ui_mounted");
  revealWhenReady(stopStartup, switchingProfile, startPluginSettings);
}

function revealWhenReady(stopStartup: () => void, switchingProfile: boolean, startPluginSettings?: (profileSwitch?: boolean) => void): void {
  let shellShown = false;
  const showShell = (): void => {
    if (shellShown) return;
    shellShown = true;
    stopStartup();
    document.documentElement.classList.remove("is-starting");
    void showMainWindow().then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => startupMark("shell_frame")));
    }).catch(() => {});
  };
  void reportInitialization(() => init(() => {
    if (!switchingProfile) showShell();
  }), () => whenArtworkReady().finally(() => startupMark("artwork_finished")), device, reportFrontendStartup)
    .then(async (error) => {
      if (error && switchingProfile && !profileInitialised()) {
        showProfileTransitionRetry(error);
        return;
      }
      if (switchingProfile) {
        try {
          await finishProfileWindowSwitch();
        } catch (windowError) {
          showProfileTransitionRetry(windowError);
          return;
        }
      }
      showShell();
      window.sessionStorage.removeItem(PROFILE_TRANSITION_KEY);
      window.setTimeout(() => {
        const reconciliation = reconcileAfterStartup();
        startBackgroundServices();
        if (!error) {
          void reconciliation.then(() => {
            if (getState().scanErrors.length === 0) return startPluginSystem();
          }).catch((pluginError) => {
            console.error("Could not start plugins:", pluginError);
            setNotice(`Could not start plugins: ${String(pluginError)}`);
          }).finally(() => startPluginSettings?.(switchingProfile));
        } else {
          startPluginSettings?.(switchingProfile);
        }
      }, 0);
    });
}

function mountStatus(): void {
  const status = document.getElementById("status");
  if (!status) {
    return;
  }

  status.setAttribute("role", "status");
  const setVisible = createNoticeVisibility(status);

  let shown: string | null = null;
  let timer: number | null = null;
  let standing: string | null = null;
  let dismissedStanding: string | null = null;

  const render = (): void => {
    if (SKELETON_PREVIEW) {
      status.textContent = "";
      setVisible(false, false);
      return;
    }
    const { analysing, folderImport, notice, noticeOverLibrary, ready, scanning, tracks } = getState();

    standing = folderImport !== null ? "folderImport"
      : scanning ? "scanning"
        : analysing ? "analysing"
          : !ready ? "starting"
            : tracks.length === 0 ? "empty"
              : null;
    if (dismissedStanding !== standing) {
      dismissedStanding = null;
    }

    const message =
      notice ??
      folderImport ??
      (scanning
        ? "Scanning your library..."
        : analysing
          ? `Analysing loudness, ${analysing.done} of ${analysing.total}...`
          : !ready
            ? "Starting..."
            : tracks.length === 0
              ? "Import a folder to get started."
              : null);

    // Notices are transient; the standing hints are not.
    if (notice !== shown) {
      shown = notice;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (notice) {
        timer = window.setTimeout(() => setNotice(null), NOTICE_TIMEOUT_MS);
      }
    }

    const show = message !== null && !(notice === null && standing !== null && standing === dismissedStanding);
    if (show) {
      status.classList.toggle("is-over-library", noticeOverLibrary);
      status.textContent = message;
    }
    setVisible(show);
  };

  listenForSwipeUp(status, () => {
    if (getState().notice !== null) {
      setNotice(null);
    } else if (standing !== null) {
      dismissedStanding = standing;
      render();
    }
  });

  subscribe(render);
  render();
}

function mountShortcuts(): void {
  window.addEventListener("contextmenu", (event) => {
    const target = event.target;
    if (isTouch() && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
      return;
    }
    event.preventDefault();
  });

  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => event.preventDefault());

  const root = document.documentElement;
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Tab") {
        root.classList.add("is-tabbing");
      }
    },
    true,
  );
  window.addEventListener("pointerdown", () => root.classList.remove("is-tabbing"), true);

  let miniHeld = false;
  let cornerPicked = false;
  const fullSizeActions = [
    "open-song-editor", "open-track-editor", "add-current-to-playlist", "replace-current-cover",
    "open-bookmarks", "open-current-bookmarks", "open-settings", "open-theme", "open-eq",
  ];

  window.addEventListener("keydown", (event) => {
    if (!getState().ready || profileSwitchInProgress()) return;
    const target = event.target;
    if (miniHeld && /^Digit[12]$/.test(event.code)) {
      const editor = document.getElementById("song-editor-modal");
      if (editor && !editor.hidden && !root.classList.contains("is-mini-player")) {
        cornerPicked = true;
        return;
      }
    }
    if (isTouch() || target instanceof HTMLInputElement || target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable) ||
        event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "m" || event.key === "M") {
      if (!getState().settings.miniPlayer && miniPlayerEntryBlocked()) return;
      event.preventDefault();
      if (!event.repeat) {
        miniHeld = true;
        cornerPicked = false;
      }
      return;
    }
    const corner = miniHeld && !event.repeat ? /^Digit([1-4])$/.exec(event.code)?.[1] : undefined;
    if (corner) {
      event.preventDefault();
      cornerPicked = true;
      void toggleMiniPlayer(Number(corner));
    }
  }, true);

  window.addEventListener("keyup", (event) => {
    if (event.key !== "m" && event.key !== "M") {
      return;
    }
    const toggles = miniHeld && !cornerPicked;
    miniHeld = false;
    cornerPicked = false;
    if (toggles) {
      void toggleMiniPlayer();
    }
  });

  // Losing focus mid-chord swallows the keyup, so the next `m` starts clean.
  window.addEventListener("blur", () => {
    miniHeld = false;
    cornerPicked = false;
  });

  window.addEventListener("keydown", (event) => {
    if (!getState().ready || profileSwitchInProgress()) return;
    const target = event.target;
    // Never steal keys from a field the user is typing in.
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) {
      return;
    }
    if (target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)) {
      return;
    }

    const windowed = !isTouch();
    const mini = root.classList.contains("is-mini-player");

    if (windowed && event.ctrlKey && event.shiftKey && !event.altKey) {
      const digit = /^Digit([1-9])$/.exec(event.code)?.[1];
      if (digit) {
        const slot = Number(digit) - 1;
        const { settings, windowSlots } = getState();
        const action = settings.shortcutSlots[slot];
        if (action) {
          event.preventDefault();
          const opensPanel = fullSizeActions.includes(action) || action === "jump-to-time";
          if (event.repeat && (opensPanel || ["like-current", "toggle-eq", "toggle-normalisation"].includes(action))) return;
          if (opensPanel) {
            const editor = document.getElementById("song-editor-modal");
            if ((!mini && editor && !editor.hidden) || document.querySelector("dialog:modal")) return;
          }
          if (!mini || ![
            "toggle-queue", "focus-search", "open-swell", "toggle-always-on-top",
            "snap-window", "snap-window-size", "toggle-maximise",
            ...fullSizeActions,
          ].includes(action) || (action === "snap-window" && windowSlots?.[slot]?.miniPlayer)) {
            void runSlotAction(action, slot);
          }
          return;
        }
      }
    }

    // A modified key belongs to the OS or to a slot, never to the plain keys.
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }

    switch (event.key) {
      case " ":
        event.preventDefault();
        player.toggle();
        break;
      case "ArrowRight":
        event.preventDefault();
        stepLater(1, stepTrack);
        break;
      case "ArrowLeft":
        event.preventDefault();
        stepLater(-1, stepTrack);
        break;
      case "ArrowUp":
        event.preventDefault();
        stepVolumeFromKey(1);
        break;
      case "ArrowDown":
        event.preventDefault();
        stepVolumeFromKey(-1);
        break;
      case "o":
      case "O":
        event.preventDefault();
        if (!mini) focusSearch();
        break;
      case "g":
      case "G":
        event.preventDefault();
        if (!event.repeat) openSeekTime();
        break;
      case "l":
      case "L":
        event.preventDefault();
        if (!event.repeat) toggleCurrentLike();
        break;
      case "s":
      case "S":
        event.preventDefault();
        player.setShuffle(!player.snapshot().shuffle);
        break;
      case "r":
      case "R":
        event.preventDefault();
        player.cycleRepeat();
        break;
      case "q":
      case "Q":
        event.preventDefault();
        if (!mini) toggleQueue();
        break;
      case "i":
      case "I":
        event.preventDefault();
        if (!mini) openImport();
        break;
      case "p":
      case "P":
        event.preventDefault();
        if (!mini) openSettings();
        break;
      case "t":
      case "T":
        event.preventDefault();
        if (!mini) void toggleAlwaysOnTop();
        break;
      default:
        break;
    }
  });
}

async function start(): Promise<void> {
  const switching = window.sessionStorage.getItem(PROFILE_TRANSITION_KEY) === "1";
  if (switching) {
    try {
      await finishProfileSwitch();
    } catch (error) {
      showProfileTransitionRetry(error, () => {
        document.querySelector(".profile-startup-error")?.remove();
        void start();
      });
      return;
    }
  }
  mount(switching);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => void start());
} else {
  void start();
}
