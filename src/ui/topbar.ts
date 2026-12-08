import { filterCollections, isCollectionVisible, visibleCollections } from "../lib/collections";
import { device } from "../lib/device";
import { escapeHtml, plural } from "../lib/format";
import {
  getState,
  playCollection,
  playTrackInContext,
  player,
  setSearch,
  subscribe,
  toggleLibrary,
  type AppState,
} from "../lib/state";
import { searchTracks } from "../lib/search";
import type { Collection, SearchAlgorithm, Track } from "../types";
import { collectionCoverHtml, resultCoverHtml } from "./artwork";
import { coverPlayHtml, syncCoverPlay } from "./cover-play";
import { hydrateCovers } from "./covers";
import { highlightHtml } from "./highlight";
import { fillIcons } from "./icons";
import { listenForBackdropPress } from "./popups";

const RESULT_LIMIT = 40;

const COLLECTION_LIMIT = 8;

const SEARCH_MODAL_MS = 220;

/** Set while the topbar is mounted, so a shortcut can open the search modal. */
let openSearchModal: (() => void) | null = null;

/** Opens the search modal and puts the cursor in its field. */
export function focusSearch(): void {
  openSearchModal?.();
}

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

  let resultsOpen = false;
  let savedQuery = "";
  let savedResult = -1;
  let savedScrollTop = 0;

  const fitDrop = (): void => {
    const height = search.offsetHeight;
    if (height === 0) {
      return;
    }
    searchWrap.style.setProperty("--search-h", `${height}px`);
    searchWrap.style.setProperty("--search-radius", `${height / 2}px`);
  };

  let renderedResults = "";

  /** Which result the arrow keys are on, `-1` while nothing is picked. */
  let activeResult = -1;

  const resultRows = (): HTMLElement[] =>
    Array.from(resultsList.querySelectorAll<HTMLElement>(".result"));

  /** Moves the highlight, clamped to the list, and keeps it in view. */
  const activateResult = (index: number): void => {
    const rows = resultRows();
    if (rows.length === 0) {
      activeResult = -1;
      return;
    }

    activeResult = Math.max(0, Math.min(index, rows.length - 1));
    rows.forEach((row, position) => {
      const on = position === activeResult;
      row.classList.toggle("is-active", on);
      if (on) {
        row.setAttribute("aria-current", "true");
      } else {
        row.removeAttribute("aria-current");
      }
    });
    rows[activeResult]?.scrollIntoView({ block: "nearest" });
  };

  /** Moves the highlight by `step`, wrapping around the ends of the list. */
  const stepResult = (step: number): void => {
    const rows = resultRows();
    if (rows.length === 0) {
      activateResult(-1);
      return;
    }

    const from = activeResult < 0 ? (step > 0 ? -1 : 0) : activeResult;
    activateResult((from + step + rows.length) % rows.length);
  };

  const playTrackResult = (trackId: string): void => {
    closeSearch();
    playTrackInContext(trackId);
  };

  const playCollectionResult = (collectionId: string): void => {
    closeSearch();
    playCollection(collectionId);
  };

  /** The list hides its scrollbar, so a faded bottom edge flags more results. */
  const updateResultsOverflow = (): void => {
    const more = resultsList.scrollHeight - resultsList.scrollTop - resultsList.clientHeight > 1;
    resultsList.classList.toggle("is-more", more);
  };

  const syncResults = (): void => {
    const state = getState();
    const open = resultsOpen && state.search.trim().length > 0;
    searchWrap.classList.toggle("is-open", open);

    // Scoring the library is only worth doing when the matches can have moved,
    // which is what stops a progress event or a colour batch from re-scoring it.
    const signature = open
      ? `${state.search}\u0000${state.settings.searchAlgorithm}\u0000${state.settings.showAutomaticCollections}\u0000${state.collectionsRevision}`
      : "";

    // Only re-rendering when the matches change keeps any scroll position.
    if (signature !== renderedResults) {
      renderedResults = signature;
      const html = open ? resultsHtml(state) : "";
      resultsList.innerHTML = html;
      if (open) {
        hydrateCovers(resultsList);
        activateResult(0);
      }
    }
    updateResultsOverflow();
  };

  let closeTimer: number | null = null;

  /** Anchors the scale animation on the search button, so it pops from there. */
  const setOrigin = (): void => {
    const panelRect = searchPanel.getBoundingClientRect();
    const buttonRect = searchButton.getBoundingClientRect();
    const x = buttonRect.left + buttonRect.width / 2 - panelRect.left;
    const y = buttonRect.top + buttonRect.height / 2 - panelRect.top;
    searchPanel.style.transformOrigin = `${x}px ${y}px`;
  };

  const openSearch = (): void => {
    const reopening = searchModal.hidden || searchModal.classList.contains("is-closed");
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    // Start collapsed, then let the stylesheet play it in.
    searchModal.classList.add("is-closed");
    searchModal.hidden = false;
    fitDrop();
    setOrigin();
    void searchModal.offsetWidth;
    searchModal.classList.remove("is-closed");
    if (reopening) {
      search.value = savedQuery;
      resultsOpen = savedQuery.trim().length > 0;
      if (resultsOpen) setSearch(savedQuery);
    }
    search.focus();
    if (search.value.trim()) {
      resultsOpen = true;
      syncResults();
      if (reopening) {
        if (savedResult >= 0) activateResult(savedResult);
        resultsList.scrollTop = savedScrollTop;
        updateResultsOverflow();
      }
    }
  };

  const closeSearch = (): void => {
    if (searchModal.hidden || searchModal.classList.contains("is-closed")) {
      return;
    }
    savedQuery = search.value;
    savedResult = activeResult;
    if (resultsOpen) savedScrollTop = resultsList.scrollTop;
    setOrigin();
    searchModal.classList.add("is-closed");
    resultsOpen = false;
    search.value = "";
    setSearch("");
    syncResults();
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      searchModal.hidden = true;
    }, SEARCH_MODAL_MS);
  };

  openSearchModal = openSearch;
  searchButton.addEventListener("click", openSearch);

  search.addEventListener("input", () => {
    resultsOpen = true;
    savedQuery = search.value;
    savedScrollTop = 0;
    savedResult = -1;
    setSearch(search.value);
  });
  search.addEventListener("focus", () => {
    if (search.value.trim()) {
      resultsOpen = true;
      syncResults();
    }
  });
  search.addEventListener("keydown", (event) => {
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        closeSearch();
        return;
      case "ArrowDown":
        event.preventDefault();
        stepResult(1);
        return;
      case "ArrowUp":
        event.preventDefault();
        stepResult(-1);
        return;
      case "Enter": {
        event.preventDefault();
        const row = resultRows()[activeResult];
        const collectionId = row?.dataset.collection;
        const trackId = row?.dataset.track;
        if (collectionId) {
          playCollectionResult(collectionId);
        } else if (trackId) {
          playTrackResult(trackId);
        }
        return;
      }
      default:
        return;
    }
  });

  search.closest(".search-wrap")?.addEventListener("click", (event) => {
    if ((event.target as HTMLElement).closest(".results")) {
      return;
    }
    search.focus();
  });

  listenForBackdropPress(searchModal, closeSearch);

  results.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;

    const collectionRow = target.closest<HTMLElement>("[data-collection]");
    if (collectionRow?.dataset.collection) {
      playCollectionResult(collectionRow.dataset.collection);
      return;
    }

    const trackRow = target.closest<HTMLElement>("[data-track]");
    if (trackRow?.dataset.track) {
      playTrackResult(trackRow.dataset.track);
    }
  });

  resultsList.addEventListener("scroll", () => {
    if (resultsOpen && !searchModal.classList.contains("is-closed")) savedScrollTop = resultsList.scrollTop;
    updateResultsOverflow();
  });

  document.addEventListener("pointerdown", (event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    const target = event.target as Node;
    if (resultsOpen && !results.contains(target) && !search.contains(target)) {
      savedScrollTop = resultsList.scrollTop;
      resultsOpen = false;
      syncResults();
    }
  });

  window.addEventListener("resize", () => {
    fitDrop();
    updateResultsOverflow();
  });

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

    if (desktop) {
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
              ${collectionCoverHtml(collection, state.tracksById)}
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

function resultsHtml(state: AppState): string {
  const query = state.search;
  const needle = query.trim();
  if (!needle) {
    return "";
  }

  const algorithm = state.settings.searchAlgorithm;
  const collections = filterCollections(
    visibleCollections(state.collections, state.settings.showAutomaticCollections), "all", query, "name", algorithm,
  );
  const shownCollections = collections.slice(0, COLLECTION_LIMIT);
  const matches = searchTracks(state.tracks, query, algorithm);
  const shownTracks = matches.slice(0, RESULT_LIMIT);

  const parts: string[] = [];

  if (shownCollections.length > 0) {
    parts.push(`<p class="results-head">${plural(shownCollections.length, "collection")}</p>`);
    parts.push(
      shownCollections
        .map((collection) => collectionResultHtml(collection, state, query, algorithm))
        .join(""),
    );
  }

  if (shownTracks.length > 0) {
    parts.push(
      `<p class="results-head">${plural(matches.length, "song match", "song matches")}${
        matches.length > shownTracks.length ? `, showing ${shownTracks.length}` : ""
      }</p>`,
    );
    parts.push(shownTracks.map((track) => trackResultHtml(track, query, algorithm)).join(""));
  }

  return parts.length > 0
    ? parts.join("")
    : `<p class="results-head">Nothing matches "${escapeHtml(needle)}".</p>`;
}

function collectionResultHtml(
  collection: Collection,
  state: AppState,
  query: string,
  algorithm: SearchAlgorithm,
): string {
  return `
    <button class="result result-collection" type="button" data-collection="${escapeHtml(collection.id)}">
      <span class="result-cover">${resultCoverHtml(collection, state.tracksById)}</span>
      <span class="result-text">
        <span class="result-title">${highlightHtml(collection.name, query, algorithm)}</span>
        <span class="result-sub">${escapeHtml(collection.subtitle)}</span>
      </span>
    </button>`;
}

function trackResultHtml(track: Track, query: string, algorithm: SearchAlgorithm): string {
  return `
    <button class="result" type="button" data-track="${escapeHtml(track.id)}">
      <span class="result-title">${highlightHtml(track.title, query, algorithm)}</span>
      <span class="result-sub">${highlightHtml(
        track.artist ?? "Unknown artist",
        query,
        algorithm,
      )}${track.album ? ` - ${highlightHtml(track.album, query, algorithm)}` : ""}</span>
    </button>`;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
