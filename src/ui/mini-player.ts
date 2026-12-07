import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { device } from "../lib/device";
import { artworkUrlFor, currentTrack, getState, player, subscribe } from "../lib/state";
import { dismissPopup } from "./popups";

export function mountMiniPlayer(): void {
  const root = document.documentElement;
  const dock = document.getElementById("dock");
  const title = document.getElementById("dock-title");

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
}
