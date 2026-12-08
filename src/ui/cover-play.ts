import { escapeHtml } from "../lib/format";
import type { Collection } from "../types";
import { fillIcons } from "./icons";

export function coverPlayHtml(collection: Collection, playing = false): string {
  if (collection.kind === "generated" && collection.trackIds.length === 0) {
    return "";
  }

  const action = playing ? "Pause" : "Play";
  return `<button class="cover-play" type="button" data-play="${escapeHtml(collection.id)}" data-name="${escapeHtml(collection.name)}" aria-label="${action} ${escapeHtml(collection.name)}">
            <span class="btn-icon" data-icon="${playing ? "pause" : "play"}"></span>
          </button>`;
}

/** Keeps cover play buttons in step with the active source. */
export function syncCoverPlay(root: ParentNode, sourceId: string | null, playing: boolean): void {
  for (const button of root.querySelectorAll<HTMLElement>("button.cover-play[data-play]")) {
    const id = button.dataset.play;
    if (!id) continue;
    const on = playing && sourceId === id;
    const name = button.dataset.name ?? "";
    const label = `${on ? "Pause" : "Play"}${name ? ` ${name}` : ""}`;
    if (button.getAttribute("aria-label") !== label) {
      button.setAttribute("aria-label", label);
    }
    const wanted = on ? "pause" : "play";
    const holder = button.querySelector<HTMLElement>("[data-icon]");
    if (holder && holder.dataset.icon !== wanted) {
      holder.dataset.icon = wanted;
      fillIcons(button);
    }
  }
}
