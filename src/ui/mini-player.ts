import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { nearbyArtwork } from "../lib/artwork-priority";
import { device } from "../lib/device";
import {
  artworkUrlFor, colourFor, currentTrack, getState, miniPlayerExitInProgress,
  miniPlayerTransitionPending, player, prefetchArtwork, subscribe,
} from "../lib/state";
import { resumeOverlay, suspendOverlay } from "./overlay-coordinator";

const RESTORE_TIMEOUT_MS = 500;
const MINI_WIDTH = 340;
const MINI_HEIGHT = 92;

export interface MiniPlayer {
  startCoverWipe(edge: HTMLElement): void;
  stopCoverWipe(): void;
}

export function mountMiniPlayer(): MiniPlayer {
  const root = document.documentElement;
  const dock = document.getElementById("dock");
  const title = document.getElementById("dock-title");
  let shownTrack: string | null = null;
  let shownCover: string | null = null;
  let shownLikeTrack: string | null = null;
  let previousCover: string | null = null;
  let coverChanged = false;
  let likeSyncFrame: number | null = null;
  let prepared: {
    scroll: { element: HTMLElement; top: number; left: number }[];
    focus: HTMLElement | null;
  } | null = null;
  let suspended: {
    dialogs: HTMLDialogElement[];
    scroll: { element: HTMLElement; top: number; left: number }[];
    focus: HTMLElement | null;
    miniWidth: number;
    miniHeight: number;
  } | null = null;
  let restoreTimer: number | null = null;
  let restoreFrame: number | null = null;

  // The minimum normal window is substantially larger than the mini player.
  const normalSize = (): boolean => suspended !== null
    && window.innerWidth > suspended.miniWidth * 1.2 && window.innerHeight > suspended.miniHeight * 1.5;

  const miniSize = (): boolean =>
    window.innerWidth <= MINI_WIDTH * 1.2 && window.innerHeight <= MINI_HEIGHT * 1.5;

  const measureMiniSize = (): void => {
    if (!suspended || window.innerWidth <= 0 || window.innerHeight <= 0) return;
    suspended.miniWidth = Math.min(suspended.miniWidth, window.innerWidth);
    suspended.miniHeight = Math.min(suspended.miniHeight, window.innerHeight);
  };

  const prepareInterface = () => ({
    scroll: Array.from(document.querySelectorAll<HTMLElement>("body *"))
      .filter((element) => element.scrollTop !== 0 || element.scrollLeft !== 0)
      .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft })),
    focus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
  });

  const suspendInterface = (): void => {
    const dialogs = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog:modal:not(#seek-dialog)"));
    suspended = {
      dialogs,
      ...(prepared ?? prepareInterface()),
      miniWidth: window.innerWidth,
      miniHeight: window.innerHeight,
    };
    prepared = null;
    suspendOverlay();
    root.classList.add("is-mini-player");
    for (const dialog of dialogs) {
      dialog.close();
      dialog.show();
    }
    window.dispatchEvent(new Event("wave-mini-player-entered"));
  };

  const restoreInterface = (): void => {
    if (restoreTimer !== null) window.clearTimeout(restoreTimer);
    restoreTimer = null;
    if (!suspended) return;
    if (device() === "desktop" && (getState().settings.miniPlayer ||
        (miniPlayerTransitionPending() && !(normalSize() && miniPlayerExitInProgress())))) return;
    const previous = suspended;
    suspended = null;
    const seek = document.querySelector<HTMLDialogElement>("#seek-dialog:modal");
    const focus = seek && document.activeElement instanceof HTMLElement ? document.activeElement : previous?.focus;
    if (seek) seek.close();
    root.classList.remove("is-mini-player");
    for (const dialog of previous?.dialogs ?? []) {
      if (!dialog.open || dialog.classList.contains("is-closed")) continue;
      dialog.close();
      dialog.showModal();
    }
    if (seek) seek.showModal();
    resumeOverlay();
    for (const { element, top, left } of previous?.scroll ?? []) {
      if (!element.isConnected) continue;
      element.scrollTop = top;
      element.scrollLeft = left;
    }
    focus?.focus({ preventScroll: true });
    window.dispatchEvent(new Event("wave-mini-player-restored"));
  };

  const restoreOnFrame = (): void => {
    if (restoreFrame !== null) return;
    restoreFrame = window.requestAnimationFrame(() => {
      restoreFrame = null;
      if (normalSize()) restoreInterface();
    });
  };

  window.addEventListener("resize", () => {
    if (!root.classList.contains("is-mini-player")) {
      if (miniSize()) render();
      return;
    }
    measureMiniSize();
    if (!normalSize() || getState().settings.miniPlayer ||
        (miniPlayerTransitionPending() && !miniPlayerExitInProgress())) return;
    if (restoreTimer !== null) {
      window.clearTimeout(restoreTimer);
      restoreTimer = null;
    }
    restoreOnFrame();
  });

  window.addEventListener("scroll", (event) => {
    if (!prepared || miniSize() || !(event.target instanceof HTMLElement)) return;
    const element = event.target;
    const saved = prepared.scroll.find((entry) => entry.element === element);
    if (saved) {
      saved.top = element.scrollTop;
      saved.left = element.scrollLeft;
    } else {
      prepared.scroll.push({ element, top: element.scrollTop, left: element.scrollLeft });
    }
  }, true);
  window.addEventListener("focusin", (event) => {
    if (prepared && !miniSize() && event.target instanceof HTMLElement) prepared.focus = event.target;
  });

  const stopCoverWipe = (): void => {
    coverChanged = false;
    dock?.classList.remove("is-cover-wiping", "had-mini-cover");
    dock?.style.removeProperty("--mini-previous-cover");
    dock?.style.removeProperty("--mini-wipe-edge");
  };

  const startCoverWipe = (edge: HTMLElement): void => {
    if (!dock || !root.classList.contains("is-mini-player") || !coverChanged) return;
    coverChanged = false;
    dock.classList.toggle("had-mini-cover", !!previousCover);
    if (previousCover) {
      dock.style.setProperty("--mini-previous-cover", `url(${JSON.stringify(previousCover)})`);
    } else {
      dock.style.removeProperty("--mini-previous-cover");
    }
    const edgeX = edge.getBoundingClientRect().left - dock.getBoundingClientRect().left;
    dock.style.setProperty("--mini-wipe-edge", `${edgeX}px`);
    dock.classList.add("is-cover-wiping");
    void dock.offsetWidth;
  };

  const render = (): void => {
    const settings = getState().settings;
    const mini = device() === "desktop" && settings.miniPlayer;
    const wasMini = root.classList.contains("is-mini-player");
    if (!wasMini && mini && !miniSize() && !prepared) prepared = prepareInterface();
    if (!wasMini && !mini && !miniPlayerTransitionPending()) prepared = null;
    if (!wasMini && device() === "desktop" && miniSize() && (mini || miniPlayerTransitionPending())) {
      suspendInterface();
    }
    if (mini && restoreTimer !== null) {
      window.clearTimeout(restoreTimer);
      restoreTimer = null;
    } else if (!mini && root.classList.contains("is-mini-player")) {
      measureMiniSize();
      if (miniPlayerTransitionPending()) {
        if (restoreTimer !== null) window.clearTimeout(restoreTimer);
        restoreTimer = null;
      } else if (normalSize()) {
        if (restoreTimer !== null) window.clearTimeout(restoreTimer);
        restoreTimer = null;
        restoreOnFrame();
      } else if (restoreTimer === null) {
        restoreTimer = window.setTimeout(restoreInterface, RESTORE_TIMEOUT_MS);
      }
    }
    root.classList.toggle("show-mini-shuffle-repeat", mini && settings.miniShowShuffleRepeat);
    title?.setAttribute("aria-hidden", String(!mini));
    const current = currentTrack();
    const likeTrackId = current?.id ?? null;
    const liked = !!current && getState().likes.has(current.id);
    if (likeTrackId !== shownLikeTrack) {
      shownLikeTrack = likeTrackId;
      if (likeSyncFrame !== null) window.cancelAnimationFrame(likeSyncFrame);
      dock?.classList.add("is-syncing-mini-like");
      likeSyncFrame = window.requestAnimationFrame(() => {
        likeSyncFrame = null;
        dock?.classList.remove("is-syncing-mini-like");
      });
    }
    dock?.classList.toggle("is-mini-liked", liked);
    if (current) {
      dock?.style.setProperty("--mini-liked-colour", colourFor(current));
    } else {
      dock?.style.removeProperty("--mini-liked-colour");
    }
    const track = mini && settings.miniCoverBackground ? current : undefined;
    const cover = track ? artworkUrlFor(track, "now") : null;
    const trackId = track?.id ?? null;
    if (trackId !== shownTrack) {
      coverChanged = shownTrack !== null && trackId !== null;
      previousCover = shownCover;
      shownTrack = trackId;
    }
    shownCover = cover;
    if (track) {
      const snapshot = player.snapshot();
      prefetchArtwork(nearbyArtwork(snapshot.order, snapshot.cursor, snapshot.repeat !== "off"));
    } else {
      stopCoverWipe();
    }
    dock?.classList.toggle("has-mini-cover", !!cover);
    if (cover) {
      dock?.style.setProperty("--mini-cover", `url(${JSON.stringify(cover)})`);
    } else {
      dock?.style.removeProperty("--mini-cover");
    }
  };

  title?.addEventListener("pointerdown", (event) => {
    if (!root.classList.contains("is-mini-player") || event.button !== 0 || !isTauri()) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    void getCurrentWindow().startDragging().catch(() => {});
  });

  subscribe(render);
  player.onChange(render);
  render();
  return { startCoverWipe, stopCoverWipe };
}
