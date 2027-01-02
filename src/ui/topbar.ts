import { isCollectionVisible } from "../lib/collections";
import { device } from "../lib/device";
import { escapeHtml } from "../lib/format";
import { SKELETON_PREVIEW } from "../lib/loading-preview";
import { getState, playCollection, player, subscribe, toggleLibrary } from "../lib/state";
import type { Collection } from "../types";
import { collectionCoverHtml } from "./artwork";
import { coverPlayHtml, syncCoverPlay } from "./cover-play";
import { hydrateCovers } from "./covers";
import { fillIcons } from "./icons";
import { mountSearchPopup } from "./popup-search";

export function mountTopbar(): void {
  const libraryButton = element("library-open");
  const searchButton = element<HTMLButtonElement>("search-open");
  const searchModal = element("search-modal");
  const searchPanel = element("search-panel");
  const searchWrap = element("search-wrap");
  const search = element<HTMLInputElement>("search");
  const results = element("results");
  const resultsList = element("results-list");
  const recents = element("recents");

  if (
    !libraryButton ||
    !searchButton ||
    !searchModal ||
    !searchPanel ||
    !searchWrap ||
    !search ||
    !results ||
    !resultsList ||
    !recents
  ) {
    return;
  }

  const desktop = device() === "desktop";

  if (!desktop) {
    recents.setAttribute("aria-hidden", "true");
  }

  libraryButton.addEventListener("click", () => toggleLibrary());

  const syncResults = mountSearchPopup(searchButton, searchModal, searchPanel, searchWrap, search, results, resultsList);

  recents.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-play]");
    if (button?.dataset.play) {
      playCollection(button.dataset.play);
    }
  });

  let cratesNatural: number | null = null;
  let cratesFitAt = Number.POSITIVE_INFINITY;

  const measureCrates = (): void => {
    if (recents.clientWidth === 0) {
      cratesNatural = null;
      cratesFitAt = Number.POSITIVE_INFINITY;
      return;
    }

    const compact = recents.classList.contains("is-compact");
    recents.classList.add("no-anim");
    recents.classList.remove("is-compact");
    const natural = recents.scrollWidth;
    recents.classList.toggle("is-compact", compact);
    void recents.offsetWidth;
    recents.classList.remove("no-anim");

    if (natural > recents.clientWidth + 1) {
      cratesNatural = natural;
    } else {
      cratesNatural = null;
      cratesFitAt = recents.clientWidth;
    }
  };

  const decideCrates = (): void => {
    if (recents.clientWidth === 0) {
      return;
    }

    if (cratesNatural === null && recents.clientWidth >= cratesFitAt) {
      recents.classList.remove("is-compact");
      return;
    }

    if (cratesNatural === null) {
      measureCrates();
    }

    const natural = cratesNatural;
    recents.classList.toggle("is-compact", natural !== null && natural > recents.clientWidth + 1);
  };

  const fitCrates = (): void => {
    measureCrates();
    decideCrates();
  };

  if (desktop && typeof ResizeObserver !== "undefined") {
    new ResizeObserver(decideCrates).observe(recents);
  }
  // Text metrics settle once the display font has loaded.
  if (desktop) {
    void document.fonts?.ready.then(fitCrates);
  }

  let renderedCrates = "";
  let cratesFrom: Collection[] | null = null;
  let cratesById: Map<string, Collection> | null = null;
  const loadingCrates = Array.from({ length: 3 }, () => `
    <div class="crate-skeleton" aria-hidden="true">
      <span class="skeleton-shape crate-skeleton-cover"></span>
      <span class="crate-skeleton-text">
        <span class="skeleton-shape crate-skeleton-name"></span>
        <span class="skeleton-shape crate-skeleton-sub"></span>
      </span>
    </div>`).join("");

  /** A lookup of the collections, built once per set rather than per crate. */
  const collectionLookup = (collections: Collection[]): Map<string, Collection> => {
    if (cratesById === null || cratesFrom !== collections) {
      cratesFrom = collections;
      cratesById = new Map(collections.map((collection) => [collection.id, collection]));
    }
    return cratesById;
  };

  const render = (): void => {
    const state = getState();
    const loading = SKELETON_PREVIEW || !state.ready;
    recents.classList.toggle("is-loading", loading);

    if (desktop) {
      if (loading) {
        if (renderedCrates !== loadingCrates) {
          renderedCrates = loadingCrates;
          recents.innerHTML = loadingCrates;
        }
      } else {
        const lookup = collectionLookup(state.collections);
        const playback = player.snapshot();
        const crates = state.recents
          .map((id) => lookup.get(id))
          .filter((collection): collection is Collection => collection !== undefined &&
            isCollectionVisible(collection, state.settings.showAutomaticCollections))
          .map(
            (collection) => `
            <div class="crate" data-collection="${escapeHtml(collection.id)}">
              <span class="crate-cover">
                ${collectionCoverHtml(collection, state.tracksById, "background", state.pendingById)}
                ${collection.trackIds.length > 0
                  ? coverPlayHtml(collection, playback.playing && playback.sourceId === collection.id)
                  : ""}
              </span>
              <span class="crate-text">
                <span class="crate-name">${escapeHtml(collection.name)}</span>
                <span class="crate-sub">${escapeHtml(collection.subtitle)}</span>
              </span>
            </div>`,
          )
          .join("");

        if (crates !== renderedCrates) {
          renderedCrates = crates;
          recents.innerHTML = crates;
          fillIcons(recents);
          hydrateCovers(recents);
          fitCrates();
        } else {
          syncCoverPlay(recents, playback.sourceId, playback.playing);
        }
      }
    }

    syncResults();
  };

  subscribe(render);
  player.onChange(() => {
    if (!desktop) return;
    const snapshot = player.snapshot();
    syncCoverPlay(recents, snapshot.sourceId, snapshot.playing);
  });
  render();
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
