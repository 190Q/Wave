import { visibleCollections } from "../lib/collections";
import { escapeHtml } from "../lib/format";
import { scoreItems } from "../lib/search";
import { getState } from "../lib/state";
import type { Collection } from "../types";
import { highlightHtml } from "./highlight";
import { mountSuggestionPicker } from "./suggestion-picker";

/** Same five-result, name-ranked collection search used by import fetches. */
export function mountCollectionPicker(
  body: HTMLElement,
  selector: string,
  choose: (collection: Collection) => void,
  current: () => Collection | undefined,
): { close(): void; readonly isOpen: boolean } {
  return mountSuggestionPicker(body, selector, {
    query: (input) => input.value,
    proposals: (_input, query) => {
      const state = getState();
      const collections = visibleCollections(state.collections, state.settings.showAutomaticCollections);
      return scoreItems(
        collections, query, state.settings.searchAlgorithm,
        (collection) => [collection.name], collections,
      ).slice(0, 5).map((entry) => entry.item);
    },
    option: (collection, query) => `
      <span class="slot-option-name">${highlightHtml(collection.name, query, getState().settings.searchAlgorithm)}</span>
      <span class="slot-option-sub">${escapeHtml(collection.subtitle)}</span>`,
    choose,
    empty: "No collection matches.",
    onOpen: (input) => input.select(),
    onClose: (input) => { input.value = current()?.name ?? ""; },
    openWithEmptyQuery: true,
    highlightFirst: true,
    cycleOnTab: true,
  });
}
