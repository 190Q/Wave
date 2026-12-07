import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { nearbyArtwork } from "../lib/artwork-priority";
import { device } from "../lib/device";
import { artworkUrlFor, currentTrack, getState, player, prefetchArtwork, subscribe } from "../lib/state";
import { dismissPopup } from "./popups";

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
  let previousCover: string | null = null;
  let coverChanged = false;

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
    if (mini && !root.classList.contains("is-mini-player")) {
      dismissPopup();
    }
    root.classList.toggle("is-mini-player", mini);
    root.classList.toggle("show-mini-shuffle-repeat", mini && settings.miniShowShuffleRepeat);
    title?.setAttribute("aria-hidden", String(!mini));
    const track = mini && settings.miniCoverBackground ? currentTrack() : undefined;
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
