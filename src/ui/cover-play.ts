import { escapeHtml } from "../lib/format";
import type { Collection } from "../types";

export function coverPlayHtml(collection: Collection): string {
  if (collection.kind === "generated" && collection.trackIds.length === 0) {
    return "";
  }

  return `<button class="cover-play" type="button" data-play="${escapeHtml(collection.id)}" aria-label="Play ${escapeHtml(collection.name)}">
            <span class="btn-icon" data-icon="play"></span>
          </button>`;
}
