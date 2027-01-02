import { filterCollections, visibleCollections } from "../lib/collections";
import { escapeHtml, plural } from "../lib/format";
import { searchTracks } from "../lib/search";
import { getState, playCollection, playTrackInContext, setSearch, type AppState } from "../lib/state";
import type { Collection, SearchAlgorithm, Track } from "../types";
import { resultCoverHtml } from "./artwork";
import { hydrateCovers } from "./covers";
import { highlightHtml } from "./highlight";
import { openTrackMenu } from "./library";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";

const RESULT_LIMIT = 40;
const COLLECTION_LIMIT = 8;
const SEARCH_MODAL_MS = 220;
let openSearchModal: (() => void) | null = null;

export function focusSearch(): void {
  openSearchModal?.();
}

export function mountSearchPopup(
  searchButton: HTMLButtonElement,
  searchModal: HTMLElement,
  searchPanel: HTMLElement,
  searchWrap: HTMLElement,
  search: HTMLInputElement,
  results: HTMLElement,
  resultsList: HTMLElement,
): () => void {
  let resultsOpen = false;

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
    if (closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (claimOverlay(closeSearch, "modal") === "blocked") return;
    // Start collapsed, then let the stylesheet play it in.
    searchModal.classList.add("is-closed");
    searchModal.hidden = false;
    fitDrop();
    setOrigin();
    void searchModal.offsetWidth;
    searchModal.classList.remove("is-closed");
    search.focus();
    if (search.value.trim()) {
      resultsOpen = true;
      syncResults();
    }
  };

  const closeSearch = (animate = true): boolean => {
    if (searchModal.hidden) {
      releaseOverlay(closeSearch, "modal");
      return true;
    }
    const alreadyClosing = searchModal.classList.contains("is-closed");
    if (!alreadyClosing) {
      setOrigin();
      searchModal.classList.add("is-closed");
      resultsOpen = false;
      search.value = "";
      setSearch("");
      syncResults();
    }
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      searchModal.hidden = true;
      releaseOverlay(closeSearch, "modal");
      return true;
    }
    if (alreadyClosing || closeTimer !== null) return true;
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      searchModal.hidden = true;
      releaseOverlay(closeSearch, "modal");
    }, SEARCH_MODAL_MS);
    return true;
  };

  openSearchModal = openSearch;
  searchButton.addEventListener("click", openSearch);

  search.addEventListener("input", () => {
    resultsOpen = true;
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

  results.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement;
    const trackRow = target.closest<HTMLElement>("[data-track]");
    const trackId = trackRow?.dataset.track;
    if (!trackRow || !trackId) {
      return;
    }

    event.preventDefault();
    openTrackMenu(trackRow, null, [trackId], { x: event.clientX, y: event.clientY });
  });

  resultsList.addEventListener("scroll", () => {
    updateResultsOverflow();
  });

  document.addEventListener("pointerdown", (event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    const target = event.target as Node;
    if (resultsOpen && !results.contains(target) && !search.contains(target)) {
      resultsOpen = false;
      syncResults();
    }
  });

  window.addEventListener("resize", () => {
    fitDrop();
    updateResultsOverflow();
  });

  return syncResults;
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
      <span class="result-cover">${resultCoverHtml(collection, state.tracksById, state.pendingById)}</span>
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

