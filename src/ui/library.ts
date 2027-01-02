import { uiActive } from "../lib/activity";
import { chapterIndex, type PlaybackChapter } from "../lib/audiobook";
import { mediaTypeOf } from "../lib/audiobook-identification";
import { COLLECTION_FILTERS, filterCollections, isCollectionVisible, isPinned, isUnknownCollection, playlistGenres, visibleCollections } from "../lib/collections";
import { device, isTouch } from "../lib/device";
import { escapeHtml, formatDuration, formatTotalDuration, plural, songCount } from "../lib/format";
import { withProfileWork } from "../lib/ipc";
import { SKELETON_PREVIEW } from "../lib/loading-preview";
import { bounce } from "../lib/motion";
import { trackPluginActions } from "../lib/plugins";
import {
  collectionById,
  createPlaylist,
  deletePlaylist,
  deleteTracks,
  downloadPending,
  generatePlaylist,
  getState,
  loadAudiobookChapters,
  playAudiobookChapter,
  playCollection,
  playFromCollection,
  playTrackInContext,
  player,
  refreshRecommendStatus,
  replaceTrackCover,
  removeTracksFromPlaylist,
  renamePlaylist,
  reorderPlaylist,
  setFilter,
  setNotice,
  setQuery,
  setSort,
  setTracksLiked,
  shuffleCollection,
  subscribe,
  toggleLibrary,
  toggleLikeTrack,
  type AppState,
} from "../lib/state";
import {
  SWELL_NAME,
  SWELL_PERIODS,
  bucketLabel,
  listeningTimeAxis,
  loadSwell,
  loadSwellHistory,
  loadSwellPeriod,
  sprintSeries,
  sprintTotal,
  swellAxis,
  swellHeading,
  swellPeriodLabel,
  swellWindow,
  tickLabel,
  type SwellLoad,
  type SwellWindow,
} from "../lib/swell";
import type {
  Collection,
  CollectionFilter,
  CollectionKind,
  CollectionSort,
  ImportProgress,
  PendingTrack,
  SwellBucket,
  SwellPeriod,
  SwellSummary,
  Track,
} from "../types";
import { closeAddToPlaylist, openAddToPlaylist } from "./popup-add-to-playlist";
import { collectionCoverHtml, plainCoverStyle } from "./artwork";
import { openBookmarks } from "./modal-bookmarks";
import { openChapterPicker } from "./popup-chapter-picker";
import { confirmDialog, promptDialog } from "./popup-confirm";
import { coverPlayHtml, syncCoverPlay } from "./cover-play";
import { hydrateCovers } from "./covers";
import { fillIcons } from "./icons";
import { highlightHtml } from "./highlight";
import { createLibrarySortMotion } from "./library-sort-motion";
import { openImport } from "./modal-import";
import { closeMenu, openMenu, type MenuItem, type MenuPoint } from "./popup-menu";
import { collectionShareItems, openShare } from "./popup-share";
import { openSwellShare } from "./popup-swell-share";
import { openTrackShare, trackShareItems } from "./popup-track-share";
import { animateNavigation, onHorizontalSwipe } from "./modal-navigation";
import { paintMovingHighlight } from "./moving-highlight";
import { animateSwellSwap, animateSwellWash, clearSwellSwap, dropSwellPicker, snapshotSwell, type SwellTransition } from "./swell-motion";
import { openSeekTime } from "./popup-seek-time";
import { openTrackEditor } from "./modal-track-editor";
import { openTrackAutomixEditor } from "./modal-track-automix";
import { openDuplicateReview } from "./modal-duplicates";
import { pathLinkHtml } from "./path-links";
import { WindowedList } from "./windowed";

/** What the sort button calls each order. */
const SORT_LABELS: Record<CollectionSort, string> = {
  name: "A to Z",
  size: "Most songs",
  plays: "Most played",
  recent: "Recently downloaded",
};

/** The pseudo-collection the Wave Swell pane is filed under. */
const SWELL_ID = "swell";

interface SwellPicker {
  open: boolean;
  year: number;
  months: Map<string, number> | null;
  reading: boolean;
  error: string | null;
}

interface SwellView {
  load: SwellLoad;
  period: SwellPeriod;
  at: Date | null;
}

const swellPainted = new WeakMap<HTMLElement, { head: string; content: string }>();

/** Set while the sheet is mounted, so a shortcut can open Wave Swell. */
let openSwellPane: (() => void) | null = null;
let openLibraryCollectionAction: ((id: string) => void) | null = null;

/** The three windows, read together; `null` until the first read lands. */
let swellLoad: SwellLoad | null = null;
let swellPeriod: SwellPeriod = "year";
let swellReading = false;
let swellError: string | null = null;

/** Opens Wave Swell, opening the library if it is shut. */
export function openSwell(): void {
  openSwellPane?.();
}

export function openLibraryCollection(id: string): void {
  openLibraryCollectionAction?.(id);
}

export function mountLibrary(): void {
  const sheet = element("sheet");
  const list = element("library");
  const listRows = element("library-rows");
  const listPane = element("library-pane");
  const count = element("sheet-count");
  const chips = element("chips");
  const filterInput = element<HTMLInputElement>("sheet-search");
  const sortButton = element<HTMLButtonElement>("sheet-sort");
  const sortLabel = element("sheet-sort-label");
  const folders = element("folders");
  const back = element<HTMLButtonElement>("sheet-back");
  const newPlaylist = element("new-playlist");
  const title = element("sheet-title");

  if (!sheet || !list || !listRows || !listPane || !count || !chips || !filterInput || !sortButton || !sortLabel || !folders || !back) {
    return;
  }

  // The inline editors keep their inputs uncontrolled, so re-rendering never
  // steals focus mid-typing.
  let creating = false;
  let renaming: string | null = null;
  let openCollectionId: string | null = null;
  let directlyOpenedCollectionId: string | null = null;
  let analyticsRevision = getState().analyticsRevision;
  let swellRefreshPending = false;
  let swellAt: Date | null = null;
  let swellView: SwellView | null = null;
  let swellVersion = 0;
  let swellHistoryVersion = 0;
  let swellChoosePeriod = false;
  let swellPeriodTouched = false;
  let swellTransition: SwellTransition | null = null;
  const swellPicker: SwellPicker = {
    open: false,
    year: new Date().getFullYear(),
    months: null,
    reading: false,
    error: null,
  };
  let view: string | null = null;
  let dragIds: string[] | null = null;
  let dropAt: { index: number; after: boolean } | null = null;
  let dragChip: HTMLElement | null = null;
  let activeId: string | null = null;
  let listScroll = 0;
  let listToTop = false;
  let deferRender = false;
  const selection = new Set<string>();
  let selectAnchor: string | null = null;

  /** What the rows were drawn from, so a list that has not changed is left alone. */
  let listPainted = "";
  let listCount = "";
  let listFrom: Collection[] | null = null;
  let listTracks: Map<string, Track> | null = null;
  let listPlays: Map<string, number> | null = null;
  let listSort: CollectionSort | null = null;
  const sortMotion = createLibrarySortMotion(list, listRows);

  /** The collections the list is showing, in the order they are drawn. */
  let shownCollections: Collection[] = [];
  let loadingEntryCount = 0;
  /** 1 while the pinned Wave Swell entry sits above the collections. */
  let entryOffset = 0;
  /** The songs the detail pane is showing, in the order they are drawn. */
  let shownIds: string[] = [];
  let selectionSource: string[] | null = null;
  let bookDetails: { track: Track; status: "loading" | "ready" | "error"; chapters: PlaybackChapter[] } | null = null;
  let chapterHost: HTMLElement | null = null;
  let activeChapter: HTMLElement | null = null;
  let activeChapterIndex = -1;

  /**
   * The rows near the viewport, with a spacer standing in for the rest, so a
   * collection of fifty thousand songs does not become fifty thousand elements.
   */
  const entryWindow = new WindowedList({
    scroller: list,
    host: listRows,
    rowHeight: 60,
    spacerTag: "div",
    onDraw: (host) => {
      fillIcons(host);
      hydrateCovers(host);
    },
  });

  /** The same for the open collection's songs, rebuilt with the pane. */
  let detailWindow: WindowedList | null = null;

  const trackRows = (ids: string[]): HTMLElement[] => {
    const wanted = new Set(ids);
    return Array.from(list.querySelectorAll<HTMLElement>("[data-track]")).filter((row) => {
      const id = row.dataset.track;
      return id !== undefined && wanted.has(id);
    });
  };

  /** The songs the detail is showing, in the order they are drawn. */
  const shownTrackIds = (): string[] => shownIds;

  /** Repaints the selected rows in place, and forgets any that have gone. */
  const syncSelection = (): void => {
    // What is selected is judged against the collection, not against the rows
    // that happen to be drawn, so a windowed list keeps an off-screen selection.
    if (selectionSource !== shownIds) {
      selectionSource = shownIds;
      if (selection.size > 0) {
        const shown = new Set(shownIds);
        for (const id of selection) {
          if (!shown.has(id)) {
            selection.delete(id);
          }
        }
      }
    }
    for (const row of list.querySelectorAll<HTMLElement>("[data-track]")) {
      const id = row.dataset.track;
      if (id !== undefined) {
        row.classList.toggle("is-selected", selection.has(id));
      }
    }
  };

  openLibraryCollectionAction = (id) => {
    if (!collectionById(id)) return;
    openEntry(id, true);
    if (!getState().libraryOpen) toggleLibrary(true);
  };

  const selectAll = (): void => {
    selection.clear();
    for (const id of shownTrackIds()) {
      selection.add(id);
    }
    selectAnchor = null;
    syncSelection();
  };

  /** The selected songs, in the order they appear in the list. */
  const selectedTrackIds = (): string[] => shownTrackIds().filter((id) => selection.has(id));

  /** The selected songs the library does not hold yet. */
  const selectedPendingIds = (): string[] =>
    selectedTrackIds().filter((id) => getState().pendingById.has(id));

  /** Drops the selection without touching the rows, for a re-render. */
  const resetSelection = (): void => {
    selection.clear();
    selectAnchor = null;
  };

  const clearSelection = (): void => {
    if (selection.size === 0) {
      return;
    }
    resetSelection();
    syncSelection();
  };

  const toggleSelected = (trackId: string): void => {
    if (selection.has(trackId)) {
      selection.delete(trackId);
    } else {
      selection.add(trackId);
    }
    selectAnchor = trackId;
    syncSelection();
  };

  /** Selects the run between the anchor and `trackId`, both ends included. */
  const selectRange = (trackId: string): void => {
    const ids = shownTrackIds();
    const to = ids.indexOf(trackId);
    if (to < 0) {
      return;
    }

    const from = selectAnchor === null ? to : ids.indexOf(selectAnchor);
    const start = from < 0 ? to : Math.min(from, to);
    const end = from < 0 ? to : Math.max(from, to);

    selection.clear();
    for (const id of ids.slice(start, end + 1)) {
      selection.add(id);
    }
    syncSelection();
  };

  /** Makes one row the whole selection, for a right-click outside it. */
  const selectOnly = (trackId: string): void => {
    resetSelection();
    selection.add(trackId);
    selectAnchor = trackId;
    syncSelection();
  };

  const activeIndex = (): number =>
    shownCollections.findIndex((collection) => collection.id === activeId);

  const activateEntry = (index: number): void => {
    if (shownCollections.length === 0) {
      activeId = null;
      return;
    }

    const at = Math.max(0, Math.min(index, shownCollections.length - 1));
    activeId = shownCollections[at].id;
    entryWindow.scrollToIndex(at + entryOffset);
  };

  /** Moves the highlight by `step`, wrapping around the ends of the list. */
  const stepEntry = (step: number): void => {
    if (shownCollections.length === 0) {
      activeId = null;
      return;
    }

    const at = activeIndex();
    const from = at < 0 ? (step > 0 ? -1 : 0) : at;
    activateEntry((from + step + shownCollections.length) % shownCollections.length);
  };

  const restoreEntry = (): void => {
    if (shownCollections.length === 0) {
      activeId = null;
      return;
    }

    if (activeIndex() < 0) {
      activeId = shownCollections[0].id;
      entryWindow.refresh();
    }
  };

  const syncSwellPicker = (content = false): void => {
    const panel = listPane.querySelector<HTMLElement>(".swell-picker");
    const trigger = listPane.querySelector<HTMLButtonElement>("[data-swell-picker]");
    const pending = swellPicker.open && swellTransition?.kind === "wipe";
    if (content) {
      const inner = panel?.querySelector<HTMLElement>(".swell-picker-inner");
      if (inner) inner.innerHTML = swellPickerHtml(swellPicker, swellPeriod, swellAt);
    }
    panel?.classList.toggle("is-open", swellPicker.open);
    panel?.toggleAttribute("inert", !swellPicker.open);
    panel?.setAttribute("aria-hidden", String(!swellPicker.open));
    if (pending) panel?.setAttribute("aria-busy", "true");
    else panel?.removeAttribute("aria-busy");
    trigger?.setAttribute("aria-expanded", String(swellPicker.open));
  };

  const readSwellHistory = async (): Promise<void> => {
    if (swellPicker.reading || swellPicker.months) return;
    const version = swellHistoryVersion;
    swellPicker.reading = true;
    swellPicker.error = null;
    syncSwellPicker(true);
    try {
      const points = await loadSwellHistory();
      if (version === swellHistoryVersion) {
        swellPicker.months = new Map(points.map((point) => [point.key, point.ms]));
      }
    } catch (error) {
      if (version === swellHistoryVersion) {
        swellPicker.error = error instanceof Error ? error.message : String(error);
      }
    }
    swellPicker.reading = false;
    if (version !== swellHistoryVersion && swellPicker.open) {
      void readSwellHistory();
    } else if (swellPicker.open) {
      syncSwellPicker(true);
    }
  };

  /** Reads the windows the pane opens on, so the switcher rarely waits. */
  const readSwell = async (): Promise<void> => {
    if (swellReading) {
      swellRefreshPending = true;
      return;
    }
    const version = swellVersion;
    const at = swellAt ?? new Date();
    const choosePeriod = swellChoosePeriod;
    swellChoosePeriod = false;
    swellReading = true;
    swellError = null;
    render();

    try {
      const load = await loadSwell(at);
      if (version === swellVersion) {
        swellLoad = load;
        if (choosePeriod && !swellPeriodTouched) swellPeriod = load.period;
      }
    } catch (error) {
      if (version === swellVersion) {
        swellLoad = null;
        swellError = error instanceof Error ? error.message : String(error);
      }
    }

    swellReading = false;
    if (swellRefreshPending) {
      swellRefreshPending = false;
      void readSwell();
      return;
    }
    render();

    if (swellLoad && !swellLoad.summaries[swellPeriod]) {
      void readSwellPeriod(swellPeriod);
    }
  };

  /** Reads one window the pane is not holding yet, all time included. */
  const readSwellPeriod = async (period: SwellPeriod): Promise<void> => {
    if (!swellLoad || swellLoad.summaries[period] || swellReading) {
      return;
    }

    const version = swellVersion;
    const at = swellAt ?? new Date();
    swellReading = true;
    swellError = null;
    render();

    try {
      const summary = await loadSwellPeriod(period, at);
      if (version === swellVersion && swellLoad) {
        swellLoad = { ...swellLoad, summaries: { ...swellLoad.summaries, [period]: summary } };
      }
    } catch (error) {
      if (version === swellVersion && period === swellPeriod) {
        swellError = error instanceof Error ? error.message : String(error);
      }
    }

    swellReading = false;
    if (swellRefreshPending) {
      swellRefreshPending = false;
      void readSwell();
      return;
    }
    render();
    if (version !== swellVersion || period !== swellPeriod) {
      void readSwellPeriod(swellPeriod);
    }
  };

  openSwellPane = () => {
    toggleLibrary(true);
    openEntry(SWELL_ID);
  };

  const openEntry = (id: string, direct = false): void => {
    if (id !== openCollectionId) bookDetails = null;
    openCollectionId = id;
    directlyOpenedCollectionId = direct ? id : null;
    renaming = null;
    creating = false;
    resetSelection();
    if (id === SWELL_ID) {
      swellAt = null;
      swellLoad = null;
      swellView = null;
      swellVersion += 1;
      swellChoosePeriod = true;
      swellPeriodTouched = false;
      swellPicker.open = false;
      swellTransition = null;
    }
    render();
    if (id === SWELL_ID) {
      void readSwell();
    }
  };

  const showCollectionMenu = (anchor: HTMLElement, id: string, at?: MenuPoint): void => {
    if (id === SWELL_ID) {
      const periods = (): MenuItem[] => SWELL_PERIODS.map((period) => ({
        label: swellPeriodLabel(period),
        action: () => {
          void withProfileWork(async () => {
            if (!getState().settings.analyticsEnabled) return;
            const summary = await loadSwellPeriod(period);
            if (anchor.isConnected && getState().settings.analyticsEnabled) openSwellShare(anchor, period, summary);
          }).catch((error: unknown) => {
            setNotice(`Could not share Wave Swell: ${error instanceof Error ? error.message : String(error)}`, true);
          });
        },
      }));
      openMenu(anchor, [
        { label: "Open Wave Swell", action: () => openEntry(SWELL_ID) },
        {
          label: "Share",
          disabled: !getState().settings.analyticsEnabled,
          action: () => openMenu(anchor, periods(), undefined, { fitViewport: true, phoneSheet: true, title: "Choose a period" }),
          submenu: periods,
        },
      ], at, { fitViewport: true, phoneSheet: true, title: SWELL_NAME });
      return;
    }
    openCollectionMenu(anchor, id, () => {
      renaming = id;
      creating = false;
      render();
    }, at);
  };

  element("sheet-close")?.addEventListener("click", () => toggleLibrary(false));
  const backToLibrary = (): void => {
    swellPicker.open = false;
    swellTransition = null;
    openCollectionId = null;
    directlyOpenedCollectionId = null;
    bookDetails = null;
    resetSelection();
    render();
  };
  back.addEventListener("click", backToLibrary);
  onHorizontalSwipe(sheet, (direction) => {
    if (direction === "right") backToLibrary();
  }, () => getState().libraryOpen && openCollectionId !== null);

  newPlaylist?.addEventListener("click", () => {
    const createEmpty = (): void => {
      if (device() !== "desktop") {
        void promptDialog("New playlist", "Playlist name", "Create").then((name) => {
          if (name) void createPlaylist(name);
        });
        return;
      }
      creating = true;
      renaming = null;
      render();
    };
    if (device() === "desktop") {
      openNewPlaylistMenu(newPlaylist, createEmpty);
    } else {
      openMenu(newPlaylist, [
        { label: "New playlist", icon: "library", action: createEmpty },
        { label: "Generate playlist", icon: "swell", action: () => openNewPlaylistMenu(newPlaylist, createEmpty, false) },
        { label: "Import music", icon: "import", action: () => openImport(newPlaylist) },
      ], undefined, { phoneSheet: true, title: "Add" });
    }
  });

  filterInput.addEventListener("input", () => {
    activeId = null;
    listToTop = true;
    setQuery(filterInput.value);
  });

  filterInput.addEventListener("keydown", (event) => {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        stepEntry(1);
        return;
      case "ArrowUp":
        event.preventDefault();
        stepEntry(-1);
        return;
      case "Enter": {
        event.preventDefault();
        const id = shownCollections[activeIndex()]?.id;
        if (id) {
          openEntry(id);
        }
        return;
      }
      default:
        return;
    }
  });

  sortButton.addEventListener("click", () => {
    if (sortButton.getAttribute("aria-expanded") === "true") {
      closeMenu();
      return;
    }
    const current = getState().sort;
    const opened = openMenu(sortButton, [
      { label: "A to Z", active: current === "name", action: () => setSort("name") },
      { label: "Most songs", active: current === "size", action: () => setSort("size") },
      { label: "Most played", active: current === "plays", action: () => setSort("plays") },
      {
        label: "Recently downloaded",
        active: current === "recent",
        action: () => setSort("recent"),
      },
    ], undefined, {
      phoneSheet: true,
      title: "Sort by",
      picker: true,
      toggleAnchor: true,
      onClose: () => sortButton.setAttribute("aria-expanded", "false"),
    });
    if (opened) sortButton.setAttribute("aria-expanded", "true");
  });

  chips.addEventListener("click", (event) => {
    const chip = (event.target as HTMLElement).closest<HTMLElement>("[data-filter]");
    const filter = chip?.dataset.filter as CollectionFilter | undefined;
    if (filter) {
      listToTop = true;
      setFilter(filter);
    }
  });

  list.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;

    const chapterButton = target.closest<HTMLElement>("[data-book-chapter]");
    if (chapterButton && openCollectionId && bookDetails?.status === "ready" &&
        getState().tracksById.get(bookDetails.track.id) === bookDetails.track) {
      playAudiobookChapter(openCollectionId, Number(chapterButton.dataset.bookChapter));
      return;
    }

    const pickerTrigger = target.closest<HTMLElement>("[data-swell-picker]");
    if (pickerTrigger) {
      swellPicker.open = !swellPicker.open;
      if (swellPicker.open) {
        listPane.querySelector<HTMLElement>(".swell-picker")?.classList.remove("is-dropping");
        swellPicker.year = (swellAt ?? new Date()).getFullYear();
        syncSwellPicker(true);
        void readSwellHistory();
      } else {
        if (swellTransition?.kind === "wipe") swellTransition = null;
        syncSwellPicker();
      }
      return;
    }

    const pickerStep = target.closest<HTMLElement>("[data-swell-step]");
    if (pickerStep?.dataset.swellStep) {
      const step = Number(pickerStep.dataset.swellStep);
      const previous = snapshotSwell(listPane.querySelector<HTMLElement>(".swell-picker-grid"), "grid");
      swellPicker.year += step;
      syncSwellPicker(true);
      const direction = step > 0 ? 1 : -1;
      animateSwellSwap(listPane.querySelector<HTMLElement>(".swell-picker-grid"), previous, { kind: "slide", direction });
      const year = listPane.querySelector<HTMLElement>(".swell-picker-year span");
      if (year) animateNavigation(year, direction);
      listPane.querySelector<HTMLElement>(`[data-swell-step="${pickerStep.dataset.swellStep}"]:not(:disabled)`)?.focus();
      return;
    }

    if (target.closest("[data-swell-history-retry]")) {
      void readSwellHistory();
      return;
    }

    const pickerChoice = target.closest<HTMLElement>("[data-swell-year]");
    const backToNow = target.closest<HTMLElement>("[data-swell-now]");
    if (pickerChoice?.dataset.swellYear || backToNow) {
      const now = new Date();
      let at: Date | null = null;
      if (pickerChoice?.dataset.swellYear) {
        const year = Number(pickerChoice.dataset.swellYear);
        let month = Number(pickerChoice.dataset.swellMonth);
        if (month < 0) {
          month = 11;
          while (month > 0 && !swellPicker.months?.get(swellMonthKey(year, month))) month -= 1;
        }
        if (year !== now.getFullYear() || (swellPeriod === "month" && month !== now.getMonth())) {
          at = new Date(year, month, 1);
        }
      }
      const currentWindow = swellWindow(swellPeriod, swellAt ?? now);
      const nextWindow = swellWindow(swellPeriod, at ?? now);
      const changed = currentWindow.from !== nextWindow.from;
      if (!changed) {
        swellPicker.open = false;
        if (swellTransition?.kind === "wipe") swellTransition = null;
        syncSwellPicker();
        listPane.querySelector<HTMLElement>("[data-swell-picker]")?.focus();
        if (swellError) {
          swellError = null;
          render();
          void readSwellPeriod(swellPeriod);
        }
        return;
      }
      swellTransition = { kind: "wipe" };
      swellAt = at;
      swellVersion += 1;
      swellError = null;
      if (swellLoad) {
        swellLoad = { ...swellLoad, summaries: { all: swellLoad.summaries.all } };
      }
      syncSwellPicker();
      const choice = pickerChoice ?? backToNow;
      listPane.querySelector(".swell-picker-loading")?.remove();
      if (choice) {
        const loading = document.createElement("span");
        loading.className = "swell-picker-loading";
        loading.setAttribute("role", "status");
        loading.textContent = "Reading...";
        choice.append(loading);
        choice.focus();
      }
      render();
      void readSwellPeriod(swellPeriod);
      return;
    }

    const period = target.closest<HTMLElement>("[data-swell-period]");
    if (period?.dataset.swellPeriod) {
      swellPicker.open = false;
      syncSwellPicker();
      const next = period.dataset.swellPeriod as SwellPeriod;
      swellPeriodTouched = true;
      if (next === swellPeriod) {
        if (swellError) {
          swellError = null;
          render();
          void readSwellPeriod(swellPeriod);
        }
        return;
      }
      clearSwellSwap(listPane.querySelector<HTMLElement>(".swell-head-stage"));
      const displayed = swellView?.period ?? swellPeriod;
      const difference = SWELL_PERIODS.indexOf(next) - SWELL_PERIODS.indexOf(displayed);
      swellTransition = difference === 0 ? null : { kind: "slide", direction: difference > 0 ? 1 : -1 };
      swellPeriod = next;
      swellError = null;
      render();
      void readSwellPeriod(swellPeriod);
      return;
    }

    const swellShare = target.closest<HTMLButtonElement>("[data-swell-share]");
    if (swellShare && !swellShare.disabled) {
      const summary = swellLoad?.summaries[swellPeriod];
      if (summary) openSwellShare(swellShare, swellPeriod, summary);
      return;
    }

    const swellTrack = target.closest<HTMLElement>("[data-swell-track]");
    if (swellTrack?.dataset.swellTrack) {
      playTrackInContext(swellTrack.dataset.swellTrack);
      return;
    }

    const menuButton = target.closest<HTMLElement>("[data-menu]");
    if (menuButton?.dataset.menu) {
      showCollectionMenu(menuButton, menuButton.dataset.menu);
      return;
    }

    const playButton = target.closest<HTMLElement>("[data-play]");
    if (playButton?.dataset.play) {
      playCollection(playButton.dataset.play);
      return;
    }

    const shuffleButton = target.closest<HTMLElement>("[data-shuffle]");
    if (shuffleButton?.dataset.shuffle) {
      shuffleCollection(shuffleButton.dataset.shuffle);
      return;
    }

    const downloadButton = target.closest<HTMLElement>("[data-track-download]");
    if (downloadButton?.dataset.trackDownload && openCollectionId) {
      const id = downloadButton.dataset.trackDownload;
      // Downloading a row that is part of a selection takes the whole selection.
      const wanted = selection.has(id) && selection.size > 1 ? selectedPendingIds() : [id];
      if (wanted.length > 0) {
        void downloadPending(openCollectionId, wanted);
      }
      return;
    }

    const downloadAll = target.closest<HTMLElement>("[data-download]");
    if (downloadAll?.dataset.download) {
      // An empty list is every pending entry in the playlist.
      void downloadPending(downloadAll.dataset.download, []);
      return;
    }

    const likeButton = target.closest<HTMLElement>("[data-like]");
    if (likeButton?.dataset.like) {
      bounce(likeButton);
      void toggleLikeTrack(likeButton.dataset.like);
      return;
    }

    const addButton = target.closest<HTMLElement>("[data-track-add]");
    if (addButton?.dataset.trackAdd) {
      const id = addButton.dataset.trackAdd;
      const wanted = selection.has(id) && selection.size > 1 ? selectedTrackIds() : [id];
      openAddToPlaylist(addButton, wanted);
      return;
    }

    const trackRow = target.closest<HTMLElement>("[data-track]");
    if (trackRow?.dataset.track && openCollectionId) {
      const trackId = trackRow.dataset.track;

      if (isTouch()) {
        if (selection.size === 1 && selection.has(trackId)) {
          if (getState().tracksById.has(trackId)) {
            playFromCollection(openCollectionId, trackId);
          }
          return;
        }
        toggleSelected(trackId);
        return;
      }

      if (event.shiftKey) {
        event.preventDefault();
        selectRange(trackId);
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        toggleSelected(trackId);
        return;
      }

      // A plain click picks the row out; clicking it again plays it.
      if (selection.size === 1 && selection.has(trackId)) {
        if (getState().tracksById.has(trackId)) {
          playFromCollection(openCollectionId, trackId);
        }
        return;
      }
      selectOnly(trackId);
      return;
    }

    const row = target.closest<HTMLElement>("[data-collection]");
    if (row?.dataset.collection) {
      openEntry(row.dataset.collection);
    }
  });

  list.addEventListener("contextmenu", (event) => {
    const target = event.target as HTMLElement;
    const row = target.closest<HTMLElement>("[data-track]");
    const trackId = row?.dataset.track;
    if (!row || !trackId || !openCollectionId) {
      const entry = !openCollectionId ? target.closest<HTMLElement>("[data-collection]") : null;
      const id = entry?.dataset.collection;
      if (entry && id && (id === SWELL_ID || collectionById(id))) {
        event.preventDefault();
        showCollectionMenu(entry, id, { x: event.clientX, y: event.clientY });
      }
      return;
    }
    event.preventDefault();

    if (!selection.has(trackId)) {
      selectOnly(trackId);
    }

    openTrackMenu(row, openCollectionId, selectedTrackIds(), { x: event.clientX, y: event.clientY }, {
      selectAll,
      clear: clearSelection,
    });
  });

  list.addEventListener("keydown", (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) {
      return;
    }

    if (event.key === "Escape") {
      creating = false;
      renaming = null;
      deferRender = false;
      render();
      return;
    }

    if (event.key !== "Enter") {
      return;
    }

    const name = input.value.trim();
    if (!name) {
      return;
    }

    if (creating) {
      creating = false;
      void createPlaylist(name);
    } else if (renaming) {
      const id = renaming;
      renaming = null;
      void renamePlaylist(id, name);
    }
    deferRender = false;
    render();
  });

  list.addEventListener("focusout", (event) => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    const input = event.target;
    if (input instanceof HTMLInputElement && (creating || renaming)) {
      creating = false;
      renaming = null;
      deferRender = false;
      render();
    }
  });

  /** Puts the drag back down, whichever way it ended. */
  const endDrag = (): void => {
    dragIds = null;
    dropAt = null;
    clearDragState(list);
    dragChip?.remove();
    dragChip = null;
  };

  list.addEventListener("dragstart", (event) => {
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-track-index]");
    if (!row || !openCollectionId) {
      return;
    }

    const trackId = row.dataset.track ?? "";
    // Dragging a row that is part of a selection takes the whole selection.
    const dragging = selection.has(trackId) ? selectedTrackIds() : [trackId];
    if (dragging.length === 0) {
      return;
    }

    dragIds = dragging;
    for (const moving of trackRows(dragging)) {
      moving.classList.add("is-dragging");
    }

    // Without a payload and a permitted effect some engines refuse the drag.
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", "");
      dragChip = dragChipFor(getState().tracksById.get(trackId), dragging.length);
      event.dataTransfer.setDragImage(dragChip, 16, 24);
    }
  });

  list.addEventListener("dragover", (event) => {
    if (dragIds === null) {
      return;
    }
    const row = (event.target as HTMLElement).closest<HTMLElement>("[data-track-index]");
    if (!row) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "move";
    }

    // The half of the row the pointer is in picks the gap to land in.
    const rect = row.getBoundingClientRect();
    const index = Number(row.dataset.trackIndex);
    const after = event.clientY > rect.top + rect.height / 2;
    if (dropAt?.index === index && dropAt.after === after) {
      return;
    }

    dropAt = { index, after };
    clearDropTargets(list);
    row.classList.add(after ? "is-drop-after" : "is-drop-before");
  });

  list.addEventListener("drop", (event) => {
    if (dragIds === null || !openCollectionId) {
      return;
    }
    event.preventDefault();

    const collection = collectionById(openCollectionId);
    const moving = dragIds;
    const gap = dropAt === null ? null : dropAt.index + (dropAt.after ? 1 : 0);
    const order = shownTrackIds();
    endDrag();

    if (!collection || gap === null) {
      return;
    }

    const reordered = moveWithin(order, moving, gap);
    if (reordered.every((id, at) => id === order[at])) {
      return;
    }
    void reorderPlaylist(collection.id, reordered);
  });

  list.addEventListener("dragend", endDrag);

  folders.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("[data-check-duplicates]")) {
      openDuplicateReview();
    } else if (target.closest("#sheet-add-folder")) {
      const button = target.closest<HTMLElement>("#sheet-add-folder");
      if (button) openImport(button);
    }
  });

  // Clicking outside the sheet dismisses it, the way a side panel should behave.
  document.addEventListener("pointerdown", (event) => {
    if (!getState().libraryOpen || document.documentElement.classList.contains("is-mini-player")) {
      return;
    }
    const target = event.target as HTMLElement;
    if (
      sheet.contains(target) ||
      target.closest(
        ".menu, .menu-scrim, .results, .theme-dialog, .settings-dialog, .import-dialog, .confirm-dialog, .duplicate-dialog, .track-editor-dialog, .song-editor-modal, .seek-dialog, .add-to",
      )
    ) {
      return;
    }
    if (element("library-open")?.contains(target)) {
      return;
    }
    toggleLibrary(false);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && swellPicker.open && getState().libraryOpen && openCollectionId === SWELL_ID) {
      event.preventDefault();
      swellPicker.open = false;
      if (swellTransition?.kind === "wipe") swellTransition = null;
      syncSwellPicker();
      listPane.querySelector<HTMLElement>("[data-swell-picker]")?.focus();
      return;
    }
    if (event.key !== "Escape" || selection.size === 0 ||
        document.documentElement.classList.contains("is-mini-player")) {
      return;
    }
    // A menu or a dialog owns Escape while it is up.
    if (document.querySelector(".menu, dialog[open]")) {
      return;
    }
    clearSelection();
  });

  const syncChapterHighlight = (positionMs: number, animate = true, force = false): void => {
    if (!getState().libraryOpen || document.documentElement.classList.contains("is-mini-player") ||
        !chapterHost || bookDetails?.status !== "ready") return;
    const index = player.currentId === bookDetails.track.id ? chapterIndex(bookDetails.chapters, positionMs) : -1;
    if (index === activeChapterIndex && !force) return;

    const next = index < 0 ? null : chapterHost.querySelector<HTMLElement>(`[data-book-chapter="${index}"]`);
    const bounds = list.getBoundingClientRect();
    const visible = (row: HTMLElement | null): boolean => {
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    };
    const slide = animate && uiActive() && visible(activeChapter) && visible(next);
    if (activeChapter !== next) {
      activeChapter?.removeAttribute("aria-current");
      next?.setAttribute("aria-current", "true");
    }
    activeChapter = next;
    activeChapterIndex = index;
    paintMovingHighlight(chapterHost, next, slide);
  };

  /** Draws the open collection, with its rows windowed when they are uniform. */
  const paintDetail = (collection: Collection | undefined): void => {
    const state = getState();
    const book = collection?.kind === "audiobook" ? state.tracksById.get(collection.trackIds[0]) : undefined;
    if (book && state.settings.audiobookChaptersEnabled && bookDetails?.track !== book) {
      const entry: NonNullable<typeof bookDetails> = { track: book, status: "loading", chapters: [] };
      bookDetails = entry;
      void loadAudiobookChapters(book).then((chapters) => {
        if (bookDetails !== entry) return;
        entry.status = "ready";
        entry.chapters = chapters;
        render();
      }).catch(() => {
        if (bookDetails !== entry) return;
        entry.status = "error";
        render();
      });
    } else if (!book || !state.settings.audiobookChaptersEnabled) {
      bookDetails = null;
    }
    const signature = collection
      ? `${collection.id}\u0000${state.collectionsRevision}\u0000${renaming === collection.id}\u0000${bookDetails?.status ?? ""}`
      : "";

    if (listPane.dataset.detail === signature) {
      syncLikes(listPane, state);
      syncProgress(listPane, state, collection);
      const snapshot = player.snapshot();
      syncCoverPlay(listPane, snapshot.sourceId, snapshot.playing);
      return;
    }

    const scrollTop = collection && listPane.dataset.detail?.startsWith(`${collection.id}\u0000`)
      ? list.scrollTop
      : 0;
    delete listPane.dataset.swell;
    listPane.dataset.detail = signature;
    listPane.innerHTML = collection ? renderDetail(state, collection, renaming === collection.id, bookDetails) : "";
    chapterHost = listPane.querySelector<HTMLElement>(".chapter-list");
    activeChapter = null;
    activeChapterIndex = -1;

    detailWindow?.destroy();
    detailWindow = null;
    shownIds = [];

    const host = listPane.querySelector<HTMLElement>(".tracks");
    if (collection && host) {
      shownIds = detailIds(state, collection);

      // A generated playlist mixes waiting rows with downloaded ones, which are
      // not the same height, so it is drawn whole instead.
      if (collection.kind !== "audiobook" && collection.kind !== "generated" && !collection.entries.some((id) => state.pendingById.has(id))) {
        detailWindow = new WindowedList({
          scroller: list,
          host,
          rowHeight: 34,
          spacerTag: "li",
          onDraw: (drawn) => {
            fillIcons(drawn);
            hydrateCovers(listPane);
            syncSelection();
          },
        });
        detailWindow.set(shownIds.length, (index) =>
          detailRowHtml(state, collection, shownIds, index),
        );
      }
    }

    if (scrollTop > 0) {
      list.scrollTop = scrollTop;
      detailWindow?.refresh();
    }
    fillIcons(listPane);
    hydrateCovers(listPane);
    syncProgress(listPane, state, collection);
    {
      const snapshot = player.snapshot();
      syncCoverPlay(listPane, snapshot.sourceId, snapshot.playing);
    }
    if (collection && renaming === collection.id) {
      const input = listPane.querySelector<HTMLInputElement>(".detail-rename");
      input?.focus();
      input?.select();
    }
  };

  const render = (): void => {
    if (document.documentElement.classList.contains("is-mini-player")) return;
    const state = getState();
    if (deferRender && state.libraryOpen) return;
    deferRender = false;
    const loading = SKELETON_PREVIEW || !state.ready;
    if (loading) {
      const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      loadingEntryCount = Math.max(1, Math.min(16, Math.ceil(list.clientHeight / (3.55 * rootPx))));
    }

    if (!state.settings.showAutomaticCollections && state.filter !== "all" && state.filter !== "playlists") {
      setFilter("all");
      return;
    }

    const openCollection = openCollectionId && openCollectionId !== SWELL_ID
      ? collectionById(openCollectionId)
      : undefined;
    if (
      openCollectionId &&
      openCollectionId !== SWELL_ID &&
      (!openCollection || (
        !isCollectionVisible(openCollection, state.settings.showAutomaticCollections) &&
        directlyOpenedCollectionId !== openCollectionId
      ))
    ) {
      openCollectionId = null;
      directlyOpenedCollectionId = null;
      resetSelection();
    }

    // The sheet slides itself in, so the content only swipes once it is up.
    const wasOpen = sheet.classList.contains("is-open");
    const wasList = view !== null && viewCollection(view) === "";
    const nextView = viewKey(state.filter, openCollectionId);
    const swipe = wasOpen && view !== null ? swipeDirection(view, nextView) : 0;
    view = state.libraryOpen ? nextView : null;

    if (wasList) {
      listScroll = listToTop ? 0 : list.scrollTop;
    }
    listToTop = false;

    sheet.classList.toggle("is-open", state.libraryOpen);
    sheet.classList.toggle("is-detail", openCollectionId !== null);
    sheet.classList.toggle("is-recap", openCollectionId === SWELL_ID);
    back.hidden = openCollectionId === null;
    if (title) {
      title.textContent = device() !== "desktop" && openCollectionId
        ? openCollectionId === SWELL_ID ? SWELL_NAME : collectionById(openCollectionId)?.name ?? "Library"
        : "Library";
    }
    if (newPlaylist) {
      newPlaylist.hidden = openCollectionId !== null;
    }

    for (const chip of chips.querySelectorAll<HTMLElement>("[data-filter]")) {
      chip.hidden = !state.settings.showAutomaticCollections &&
        chip.dataset.filter !== "all" && chip.dataset.filter !== "playlists";
      chip.classList.toggle("is-on", chip.dataset.filter === state.filter);
    }
    sortLabel.textContent = SORT_LABELS[state.sort];

    if (!state.libraryOpen || openCollectionId === null) {
      closeAddToPlaylist(true);
    }

    if (!state.libraryOpen) {
      sortMotion.clear();
      return;
    }

    if (openCollectionId) {
      sortMotion.clear();
      listRows.hidden = true;
      listPane.hidden = false;
      count.textContent = "";
      folders.innerHTML = "";

      if (listPainted !== "") {
        entryWindow.clear();
        shownCollections = [];
        listPainted = "";
        listSort = null;
      }

      if (openCollectionId === SWELL_ID) {
        detailWindow?.destroy();
        detailWindow = null;
        shownIds = [];
        const transition = swellTransition && (!state.settings.analyticsEnabled || swellError || swellLoad?.summaries[swellPeriod])
          ? swellTransition
          : null;
        const oldContent = transition ? snapshotSwell(listPane.querySelector<HTMLElement>(".swell-content"), "content") : null;
        const drop = transition?.kind === "wipe" && swellPicker.open
          ? dropSwellPicker(listPane.querySelector<HTMLElement>(".swell-picker"))
          : null;
        if (transition?.kind === "wipe" && swellPicker.open) {
          swellPicker.open = false;
          syncSwellPicker();
        }
        if (swellLoad?.summaries[swellPeriod] && !swellError) {
          swellView = { load: swellLoad, period: swellPeriod, at: swellAt };
        }
        paintSwell(listPane, state, swellLoad, swellPeriod, swellReading, swellError, swellAt, swellPicker, swellView);
        if (transition) {
          swellTransition = null;
          const content = listPane.querySelector<HTMLElement>(".swell-content");
          if (transition.kind === "slide") animateSwellSwap(content, oldContent, transition);
          else {
            animateSwellWash(content, oldContent, drop);
            listPane.querySelector<HTMLElement>("[data-swell-picker]")?.focus();
          }
        }
      } else {
        paintDetail(collectionById(openCollectionId));
        syncChapterHighlight(player.positionMs, wasOpen, !wasOpen);
        syncSelection();
      }
    } else {
      listRows.hidden = false;
      listPane.hidden = true;
      delete listPane.dataset.detail;
      delete listPane.dataset.swell;
      detailWindow?.destroy();
      detailWindow = null;
      shownIds = [];

      // Coming back from a pane leaves the rows that are already drawn alone.
      const key = loading ? `loading\u0000${loadingEntryCount}` : listKey(state, creating, renaming);
      let sortSnapshot: ReturnType<typeof sortMotion.capture> = null;
      if (
        key !== listPainted ||
        state.collections !== listFrom ||
        state.tracksById !== listTracks ||
        state.playCounts !== listPlays
      ) {
        const sorting = wasOpen && wasList && !loading && !creating && !renaming && listSort !== null &&
          (listSort !== state.sort || (state.sort === "plays" && key === listPainted && state.playCounts !== listPlays));
        if (sorting) sortSnapshot = sortMotion.capture();
        else sortMotion.clear();
        const collections = loading ? [] : filterCollections(
          visibleCollections(state.collections, state.settings.showAutomaticCollections),
          state.filter,
          state.query,
          state.sort,
          state.settings.searchAlgorithm,
          { tracksById: state.tracksById, plays: state.playCounts },
        );
        listPainted = key;
        listCount = loading ? "" : plural(collections.length, "collection");
        listFrom = state.collections;
        listTracks = state.tracksById;
        listPlays = state.playCounts;
        listSort = loading ? null : state.sort;
        shownCollections = collections;

        if (loading) {
          entryOffset = 0;
          entryWindow.clear();
          listRows.innerHTML = loadingEntriesHtml(loadingEntryCount);
        } else if (creating || renaming || collections.length === 0) {
          // The editors are a different height from the rows, and there is only
          // ever one of them, so the list is drawn whole while one is up.
          entryOffset = 0;
          entryWindow.clear();
          listRows.innerHTML = renderList(state, collections, creating, renaming, activeId);
          fillIcons(listRows);
          hydrateCovers(listRows);
        } else {
          const pinned = state.filter === "all" && state.query.trim() === "";
          entryOffset = pinned ? 1 : 0;
          entryWindow.set(collections.length + entryOffset, (index) =>
            pinned && index === 0
              ? swellEntryHtml()
              : entryRowHtml(state, collections[index - entryOffset], activeId),
          );
        }
        if (!loading) restoreEntry();
      }
      count.textContent = listCount;
      folders.innerHTML = loading
        ? `<div class="library-loading-footer" aria-hidden="true"><span class="skeleton-shape"></span></div>`
        : renderLibrary(state);
      list.scrollTop = listScroll;
      if (!wasOpen && shownCollections.length > 0 && !creating && !renaming) {
        entryWindow.refresh();
      }
      if ((creating || renaming) && !listRows.contains(document.activeElement)) {
        const input = listRows.querySelector<HTMLInputElement>(".entry-editor input");
        input?.focus();
        input?.select();
      }
      sortMotion.play(sortSnapshot);
    }

    if (swipe !== 0) {
      animateNavigation(openCollectionId ? listPane : listRows, swipe);
    }
  };

  const paintCoverPlay = (): void => {
    if (!getState().libraryOpen) return;
    const snapshot = player.snapshot();
    syncCoverPlay(list, snapshot.sourceId, snapshot.playing);
    syncCoverPlay(listPane, snapshot.sourceId, snapshot.playing);
  };

  subscribe(() => {
    const revision = getState().analyticsRevision;
    if (revision !== analyticsRevision) {
      analyticsRevision = revision;
      swellVersion += 1;
      swellHistoryVersion += 1;
      swellPicker.months = null;
      swellPicker.error = null;
      swellLoad = null;
      if (!swellAt) {
        swellChoosePeriod = true;
        swellPeriodTouched = false;
      }
      if (openCollectionId === SWELL_ID) {
        if (swellReading) swellRefreshPending = true;
        else void readSwell();
        if (swellPicker.open) void readSwellHistory();
      }
    }
    render();
  });
  player.onChange((snapshot) => {
    paintCoverPlay();
    syncChapterHighlight(snapshot.positionMs);
  });
  player.onProgress((positionMs) => syncChapterHighlight(positionMs));
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => {
      if ((SKELETON_PREVIEW || !getState().ready) && getState().libraryOpen && openCollectionId === null) render();
      syncChapterHighlight(player.positionMs, false, true);
    });
    observer.observe(listPane);
    observer.observe(list);
  }
  window.addEventListener("wave-mini-player-restored", () => {
    syncChapterHighlight(player.positionMs, false, true);
    deferRender = getState().libraryOpen && (creating || renaming !== null);
    if (!deferRender) render();
  });
  render();
}

function viewKey(filter: CollectionFilter, collectionId: string | null): string {
  return `${filter}\u0000${collectionId ?? ""}`;
}

function viewCollection(key: string): string {
  return key.split("\u0000")[1];
}

/** Everything the rows are drawn from that is not the state itself. */
function listKey(state: AppState, creating: boolean, renaming: string | null): string {
  return [
    state.filter,
    state.query,
    state.sort,
    state.settings.searchAlgorithm,
    state.settings.showAutomaticCollections,
    creating ? "new" : "",
    renaming ?? "",
  ].join("\u0000");
}

function swipeDirection(from: string, to: string): 1 | -1 | 0 {
  const [fromFilter, fromId] = from.split("\u0000");
  const [toFilter, toId] = to.split("\u0000");

  if (fromId !== toId) {
    return toId ? 1 : -1;
  }

  const before = COLLECTION_FILTERS.indexOf(fromFilter as CollectionFilter);
  const after = COLLECTION_FILTERS.indexOf(toFilter as CollectionFilter);
  return after === before ? 0 : after > before ? 1 : -1;
}

/** The ids the detail pane draws, in the order it draws them. */
function detailIds(state: AppState, collection: Collection): string[] {
  if (collection.kind === "generated" || collection.kind === "playlist") {
    return collection.entries;
  }
  return collection.trackIds.filter((id) => state.tracksById.has(id));
}

/** One row of the detail pane, at the position it is drawn in. */
function detailRowHtml(
  state: AppState,
  collection: Collection,
  ids: string[],
  index: number,
): string {
  const id = ids[index];
  const track = state.tracksById.get(id);
  if (track) {
    return trackRowHtml(state, track, index, collection.kind === "playlist");
  }

  const pending = state.pendingById.get(id);
  return pending ? pendingRowHtml(pending, index) : "";
}

/** Fills the line under a generated playlist's header, without repainting its rows. */
function syncProgress(list: HTMLElement, state: AppState, collection: Collection | undefined): void {
  const holder = list.querySelector<HTMLElement>("#detail-progress");
  if (!holder) {
    return;
  }

  const progress =
    collection && state.downloadPlaylistId === collection.id ? state.downloadProgress : null;
  const signature = progress
    ? `${progress.phase}\u0000${progress.done}\u0000${progress.total}\u0000${progress.message}\u0000${progress.failures.join("\u0000")}`
    : "";
  if (holder.dataset.progress === signature) {
    return;
  }

  holder.dataset.progress = signature;
  holder.innerHTML = progress ? progressHtml(progress) : "";
}

/** One job's line, with the last few failures under it. */
function progressHtml(progress: ImportProgress): string {
  const counted = progress.total > 0 ? `${progress.done} of ${progress.total}` : "";
  const line = [counted, progress.message].filter(Boolean).join(" - ");
  const failures = progress.failures.slice(-4);
  const rest = progress.failures.length - failures.length;
  const failed = progress.phase === "failed";

  return `
    <div class="sheet-progress${failed ? " is-failed" : ""}" aria-live="polite">
      <p class="sheet-progress-line">${escapeHtml(line)}</p>
      ${
        failures.length > 0
          ? `<ul class="sheet-progress-failures">
        ${failures.map((failure) => `<li>${escapeHtml(failure)}</li>`).join("")}
        ${rest > 0 ? `<li>and ${rest} more</li>` : ""}
      </ul>`
          : ""
      }
    </div>`;
}

/** Flips the hearts in place, leaving the rows themselves alone. */
function syncLikes(root: ParentNode, state: AppState): void {
  for (const button of root.querySelectorAll<HTMLElement>("[data-like]")) {
    const id = button.dataset.like;
    if (!id) {
      continue;
    }

    const liked = state.likes.has(id);
    button.classList.toggle("is-on", liked);
    button.setAttribute("aria-pressed", String(liked));
    button.setAttribute("aria-label", liked ? "Remove from Liked Songs" : "Add to Liked Songs");

    const wanted = liked ? "like-filled" : "like";
    const holder = button.querySelector<HTMLElement>("[data-icon]");
    if (holder && holder.dataset.icon !== wanted) {
      holder.dataset.icon = wanted;
      fillIcons(button);
    }
  }
}

/** One collection's row, which is what a windowed list draws. */
function entryRowHtml(state: AppState, collection: Collection, activeId: string | null): string {
  const active = state.query.trim() !== "" && collection.id === activeId;
  const snapshot = player.snapshot();
  const playing = snapshot.playing && snapshot.sourceId === collection.id;

  return `
      <div class="entry${isPinned(collection) ? " is-pinned" : ""}${active ? " is-active" : ""}" data-collection="${escapeHtml(collection.id)}" role="button" tabindex="0"${active ? ' aria-current="true"' : ""}>
        <span class="entry-cover">
          ${collectionCover(state, collection)}
          ${coverPlayHtml(collection, playing)}
        </span>
        <span class="entry-text">
          <span class="crate-name">${highlightHtml(collection.name, state.query, state.settings.searchAlgorithm)}</span>
          <span class="crate-sub">${escapeHtml(collection.subtitle)}</span>
        </span>
        <button class="row-more" type="button" data-menu="${escapeHtml(collection.id)}" aria-label="Actions for ${escapeHtml(collection.name)}">...</button>
      </div>`;
}

/**
 * The whole list, drawn in one go. Only used while an inline editor is up and
 * for an empty list, since the editors are not the height of a row.
 */
function renderList(
  state: AppState,
  collections: Collection[],
  creating: boolean,
  renaming: string | null,
  activeId: string | null,
): string {
  const rows: string[] = [];

  // Wave Swell sits with the other pinned entries, and only in the full list.
  if (state.filter === "all" && state.query.trim() === "") {
    rows.push(swellEntryHtml());
  }

  if (creating) {
    rows.push(`<div class="entry-editor">
      <input class="search" type="text" placeholder="Playlist name" aria-label="New playlist name">
    </div>`);
  }

  for (const collection of collections) {
    if (renaming === collection.id) {
      rows.push(`<div class="entry-editor">
        <input class="search" type="text" value="${escapeHtml(collection.name)}" aria-label="Rename playlist">
      </div>`);
      continue;
    }

    rows.push(entryRowHtml(state, collection, activeId));
  }

  if (rows.length === 0) {
    rows.push(`<p class="empty">No collection matches.</p>`);
  }

  return rows.join("");
}

function loadingEntriesHtml(count: number): string {
  return Array.from({ length: count }, () => `
    <div class="entry loading-entry" aria-hidden="true">
      <span class="loading-entry-cover skeleton-shape"></span>
      <span class="entry-text">
        <span class="loading-entry-title skeleton-shape"></span>
        <span class="loading-entry-subtitle skeleton-shape"></span>
      </span>
      <span class="loading-entry-action skeleton-shape"></span>
    </div>`).join("");
}

function renderDetail(
  state: AppState,
  collection: Collection,
  renaming = false,
  bookDetails: { status: "loading" | "ready" | "error"; chapters: PlaybackChapter[] } | null = null,
): string {
  const generated = collection.kind === "generated";
  const hasPending = collection.entries.some((id) => state.pendingById.has(id));
  const tracks = collection.trackIds
    .map((id) => state.tracksById.get(id))
    .filter((track): track is Track => track !== undefined);
  const totalMs = tracks.reduce((sum, track) => sum + track.durationMs, 0);
  const pendingCount = collection.entries.filter((id) => state.pendingById.has(id)).length;

  const summary = [
    collection.kind === "audiobook"
      ? bookDetails?.status === "ready" ? plural(bookDetails.chapters.length, "chapter") : null
      : songCount(collection.entries.length),
    totalMs > 0 ? formatTotalDuration(totalMs) : null,
    pendingCount > 0 ? `${pendingCount} ${device() === "android" ? "waiting for audio" : "to download"}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(", ");

  const rows = collection.kind === "audiobook" && bookDetails?.status === "ready"
    ? bookDetails.chapters.map((chapter, index) => `
        <li><button class="track-row chapter-row" type="button" data-book-chapter="${index}">
          <span class="track-index">${index + 1}</span>
          <span class="track-title">${escapeHtml(chapter.title)}</span>
          <span class="track-time">${formatDuration(chapter.endMs - chapter.startMs)}</span>
        </button></li>`).join("")
    : generated || hasPending
    ? collection.entries
        .map((id, index) => {
          const track = state.tracksById.get(id);
          if (track) {
            return trackRowHtml(state, track, index, collection.kind === "playlist" && !hasPending);
          }
          const pending = state.pendingById.get(id);
          return pending ? pendingRowHtml(pending, index) : "";
        })
        .join("")
    : "";

  const snapshot = player.snapshot();
  const playing = snapshot.playing && snapshot.sourceId === collection.id;

  return `
    <div class="detail">
      <div class="detail-head">
        <span class="detail-cover">
          ${collectionCover(state, collection)}
          ${coverPlayHtml(collection, playing)}
        </span>
        <div class="detail-meta">
          <p class="detail-kind">${escapeHtml(kindLabel(collection.kind))}</p>
          ${renaming
            ? `<input class="search detail-rename" type="text" value="${escapeHtml(collection.name)}" aria-label="Rename playlist">`
            : `<h3 class="detail-name">${escapeHtml(collection.name)}</h3>`}
          <p class="detail-sub">${escapeHtml(summary)}</p>
          <div class="detail-actions">${detailActions(collection, pendingCount)}</div>
        </div>
      </div>
      ${generated || collection.kind === "playlist" ? `<div class="detail-progress" id="detail-progress"></div>` : ""}
      ${collection.kind === "audiobook"
        ? bookDetails?.status === "ready" && bookDetails.chapters.length > 0
          ? `<ol class="tracks chapter-list moving-highlight">${rows}</ol>`
          : `<p class="empty">${!state.settings.audiobookChaptersEnabled ? "Enable chapters in audiobook settings." : bookDetails?.status === "error" ? "Could not read chapters." : bookDetails?.status === "ready" ? "No chapters found." : "Reading chapters..."}</p>`
        : collection.entries.length > 0 ? `<ol class="tracks">${rows}</ol>` : `<p class="empty">Nothing in here yet.</p>`}
    </div>`;
}

/** One library song's row. */
function trackRowHtml(state: AppState, track: Track, index: number, reorderable: boolean): string {
  const liked = state.likes.has(track.id);
  const canAddToPlaylist = state.settings.audiobooksInAutomaticCollections ||
    mediaTypeOf(track, state.settings) !== "audiobook";
  return `
    <li class="track-row${reorderable ? " is-reorderable" : ""}"${reorderable ? ' draggable="true"' : ""} data-track-index="${index}" data-track="${escapeHtml(track.id)}">
      ${reorderable ? `<span class="track-grip" aria-hidden="true"><span class="btn-icon" data-icon="grip"></span></span>` : `<span class="track-grip"></span>`}
      <button class="track-like${liked ? " is-on" : ""}" type="button" data-like="${escapeHtml(track.id)}" aria-pressed="${liked}" aria-label="${liked ? "Remove from Liked Songs" : "Add to Liked Songs"}">
        <span class="btn-icon" data-icon="${liked ? "like-filled" : "like"}"></span>
      </button>
      <span class="track-index">${index + 1}</span>
      <span class="track-title">${escapeHtml(track.title)}</span>
      <span class="track-artist">${escapeHtml(track.artist ?? "")}</span>
      <span class="track-time">${formatDuration(track.durationMs)}</span>
      ${canAddToPlaylist ? `<button class="track-add" type="button" data-track-add="${escapeHtml(track.id)}" aria-label="Add ${escapeHtml(track.title)} to a playlist">
        <span class="btn-icon" data-icon="add"></span>
      </button>` : ""}
    </li>`;
}

/** One row of a generated playlist that has not been downloaded yet. */
function pendingRowHtml(pending: PendingTrack, index: number): string {
  const title = pending.title ?? "";
  const meta = [(pending.artists ?? []).join(", "), pending.album ?? ""]
    .filter(Boolean)
    .join(" - ");
  const cover = pending.coverPath ? ` data-cover="${escapeHtml(pending.coverPath)}"` : "";

  return `
    <li class="track-row is-pending" data-track-index="${index}" data-track="${escapeHtml(pending.id)}">
      <span class="track-grip"></span>
      <span class="pending-cover"${cover}></span>
      <span class="track-index">${index + 1}</span>
      <span class="pending-text">
        <span class="track-title">${escapeHtml(title)}</span>
        <span class="pending-sub">${escapeHtml(meta)}</span>
      </span>
      <span class="pending-mark" title="Not downloaded" aria-hidden="true"></span>
      <button class="track-download" type="button" data-track-download="${escapeHtml(pending.id)}" aria-label="Download ${escapeHtml(title)}">
        <span class="btn-icon" data-icon="import"></span>
      </button>
    </li>`;
}

/** The detail header's buttons: Play and Shuffle, or Download while songs are pending. */
function detailActions(collection: Collection, pendingCount: number): string {
  const id = escapeHtml(collection.id);
  const menu = `<button class="pill icon-only" type="button" data-menu="${id}" aria-label="Collection actions">...</button>`;

  if (collection.kind === "generated" && pendingCount > 0 && device() !== "android") {
    return `
            <button class="pill pill-strong" type="button" data-download="${id}">
              <span class="btn-icon" data-icon="import"></span>
              <span>Download ${plural(pendingCount, "song")}</span>
            </button>
            ${menu}`;
  }

  return `
            <button class="pill pill-strong" type="button" data-play="${id}"${collection.trackIds.length === 0 ? " disabled" : ""}>
              <span class="btn-icon" data-icon="play"></span>
              <span>Play</span>
            </button>
            ${collection.kind !== "audiobook" ? `<button class="pill" type="button" data-shuffle="${id}"${collection.trackIds.length === 0 ? " disabled" : ""}>
              <span class="btn-icon" data-icon="shuffle"></span>
              <span>Shuffle</span>
            </button>` : ""}
            ${pendingCount > 0 ? `
            <button class="pill" type="button" data-download="${id}">
              <span class="btn-icon" data-icon="import"></span>
              <span>Download ${plural(pendingCount, "song")}</span>
            </button>` : ""}
            ${menu}`;
}

/** A collection's cover, from its library songs or from the picks still to download. */
function collectionCover(state: AppState, collection: Collection): string {
  if (collection.kind !== "generated" || collection.trackIds.length > 0) {
    return collectionCoverHtml(collection, state.tracksById);
  }

  return pendingMosaicHtml(pendingCoverPaths(state, collection));
}

/**
 * The covers of the first few entries the catalogue still has to fetch, one per
 * record. Three songs off the same album would otherwise fill the mosaic with
 * the same picture three times over.
 */
function pendingCoverPaths(state: AppState, collection: Collection): string[] {
  const paths: string[] = [];
  for (const id of collection.entries) {
    const path = state.pendingById.get(id)?.coverPath;
    if (path && !paths.includes(path)) {
      paths.push(path);
    }
    if (paths.length === 4) {
      break;
    }
  }
  return paths;
}

/** The same mosaic a collection of library songs gets, from covers on disk. */
function pendingMosaicHtml(paths: string[]): string {
  if (paths.length === 0) {
    return `<span class="generated-cover"><span class="btn-icon" data-icon="import"></span></span>`;
  }

  const cells = paths.length === 3 ? [...paths, paths[0]] : paths;
  const layout = cells.length === 1 ? "mosaic single" : cells.length === 2 ? "mosaic pair" : "mosaic";
  const tiles = cells.map(() => `<span class="mosaic-cell"></span>`).join("");

  return `<span class="${layout}" data-cover="${escapeHtml(paths.join("|"))}">${tiles}</span>`;
}

/** A playlist the user can rename and delete; a generated one included. */
function isEditable(collection: Collection): boolean {
  return collection.kind === "playlist" || collection.kind === "generated";
}

/** The pinned entry that opens the pane. */
function swellEntryHtml(): string {
  return `
    <div class="entry entry-swell is-pinned" data-collection="${SWELL_ID}" role="button" tabindex="0">
      <span class="entry-cover">
        <span class="swell-mark"><span class="btn-icon" data-icon="swell"></span></span>
      </span>
      <span class="entry-text">
        <span class="crate-name">${escapeHtml(SWELL_NAME)}</span>
        <span class="crate-sub">Your listening, in numbers</span>
      </span>
      <button class="row-more" type="button" data-menu="${SWELL_ID}" aria-label="Actions for Wave Swell">...</button>
    </div>`;
}

/** Repaints the pane, and only when something about it has changed. */
function paintSwell(
  list: HTMLElement,
  state: AppState,
  load: SwellLoad | null,
  period: SwellPeriod,
  reading: boolean,
  error: string | null,
  at: Date | null,
  picker: SwellPicker,
  previous: SwellView | null,
): void {
  const summary = load?.summaries[period] ?? null;
  const pending = state.settings.analyticsEnabled && !summary && !error;
  const shown = pending ? previous : null;
  const shownLoad = shown?.load ?? load;
  const shownPeriod = shown?.period ?? period;
  const shownAt = shown ? shown.at : at;
  const shownSummary = shownLoad?.summaries[shownPeriod] ?? null;
  const signature = [
    period,
    at?.getTime() ?? "now",
    summary ? `${summary.listens}:${summary.msListened}` : "none",
    load ? `${load.status.enough}:${load.status.note}` : "none",
    reading ? "reading" : "settled",
    error ?? "",
    String(state.settings.analyticsEnabled),
  ].join("\u0000");

  if (list.dataset.swell === signature) {
    return;
  }

  delete list.dataset.detail;
  list.dataset.swell = signature;
  const date = shownAt ?? new Date();
  const window = swellWindow(shownPeriod, shownPeriod === "all" ? new Date() : date);
  const head = swellHeadHtml(state, window, shownSummary, date, shownLoad !== null, error);
  const canShare = state.settings.analyticsEnabled && !reading && !error && summary !== null;
  const periods = swellPeriodsHtml(period, at !== null, canShare, pending);
  const content = swellContentHtml(state, shownLoad, shownSummary, window, reading, error);
  const oldHead = list.querySelector<HTMLElement>(".swell .detail-head");
  const oldPeriods = list.querySelector<HTMLElement>(".swell-periods");
  const oldContent = list.querySelector<HTMLElement>(".swell-content");
  const painted = swellPainted.get(list);
  if (oldHead && oldPeriods && oldContent) {
    const headFocused = oldHead.contains(document.activeElement);
    const shareFocused = document.activeElement?.hasAttribute("data-swell-share") === true;
    if (painted?.head !== head) {
      oldHead.outerHTML = head;
      const nextHead = list.querySelector<HTMLElement>(".swell .detail-head");
      if (nextHead) fillIcons(nextHead);
      if (headFocused) list.querySelector<HTMLElement>("[data-swell-picker]")?.focus();
    }
    for (const button of oldPeriods.querySelectorAll<HTMLButtonElement>("[data-swell-period]")) {
      const option = button.dataset.swellPeriod as SwellPeriod;
      const selected = option === period;
      const label = swellPeriodLabel(option, at !== null);
      button.classList.toggle("is-on", selected);
      button.setAttribute("aria-pressed", String(selected));
      if (selected && pending) button.setAttribute("aria-busy", "true");
      else button.removeAttribute("aria-busy");
      if (button.textContent !== label) button.textContent = label;
    }
    const share = oldPeriods.querySelector<HTMLButtonElement>("[data-swell-share]");
    if (share) {
      share.disabled = !canShare;
      if (shareFocused && !canShare) oldPeriods.querySelector<HTMLElement>(`[data-swell-period="${period}"]`)?.focus();
    }
    if (painted?.content !== content) oldContent.innerHTML = content;
  } else {
    list.innerHTML = `<div class="detail swell"><div class="swell-head-stage">${head}</div><div class="swell-controls">
      <div class="swell-periods">${periods}</div>
      <div class="swell-picker${picker.open ? " is-open" : ""}" id="swell-picker" aria-hidden="${!picker.open}"${picker.open ? "" : " inert"}>
        <div class="swell-picker-inner">${swellPickerHtml(picker, period, at)}</div>
      </div>
    </div><div class="swell-content-stage"><div class="swell-content">${content}</div></div></div>`;
    fillIcons(list);
  }
  const trigger = list.querySelector<HTMLButtonElement>("[data-swell-picker]");
  if (trigger) {
    trigger.disabled = !!shown && shown.period !== period;
    trigger.setAttribute("aria-expanded", String(picker.open));
  }
  swellPainted.set(list, { head, content });
}

function swellHeadHtml(
  state: AppState,
  window: SwellWindow,
  summary: SwellSummary | null,
  date: Date,
  loaded: boolean,
  error: string | null,
): string {
  const heading = escapeHtml(swellHeading(window, date));
  const title = window.period !== "all" && state.settings.analyticsEnabled && loaded
    ? `<button class="swell-picker-trigger" type="button" data-swell-picker aria-expanded="false" aria-controls="swell-picker" aria-label="Choose a ${window.period}, ${heading}">${heading}<span class="sort-chevron" aria-hidden="true"></span></button>`
    : heading;
  const headline = !state.settings.analyticsEnabled
    ? "Listening record switched off"
    : summary ? escapeHtml(swellHeadline(summary))
    : error ? "Could not read your listening"
    : `<span class="swell-headline-loading skeleton-shape" role="status" aria-label="Reading your listening"></span>`;
  return `
    <div class="detail-head">
      <span class="detail-cover swell-cover"><span class="btn-icon" data-icon="swell"></span></span>
      <div class="detail-meta">
        <p class="detail-kind">${escapeHtml(SWELL_NAME)}</p>
        <h3 class="detail-name">${title}</h3>
        <p class="detail-sub">${headline}</p>
      </div>
    </div>`;
}

function swellPeriodsHtml(period: SwellPeriod, historical: boolean, canShare: boolean, pending: boolean): string {
  return SWELL_PERIODS.map(
    (option) => `
      <button class="pill${option === period ? " is-on" : ""}" type="button" data-swell-period="${option}" aria-pressed="${option === period}"${option === period && pending ? ' aria-busy="true"' : ""}>${escapeHtml(swellPeriodLabel(option, historical))}</button>`,
  ).join("") + `
      <button class="pill icon-only" type="button" data-swell-share aria-label="Share Wave Swell" title="Share Wave Swell"${canShare ? "" : " disabled"}>
        <span class="btn-icon" data-icon="share"></span>
      </button>`;
}

function swellContentHtml(
  state: AppState,
  load: SwellLoad | null,
  summary: SwellSummary | null,
  window: SwellWindow,
  reading: boolean,
  error: string | null,
): string {
  if (!state.settings.analyticsEnabled) {
    return `<p class="empty">The listening record is switched off, so there is nothing to show. It can be turned back on in Settings.</p>`;
  }

  if (error) {
    return `<p class="empty">${escapeHtml(error)}</p>`;
  }

  if (!summary) {
    return `<p class="empty">${reading ? "Reading your listening..." : "Nothing in this window yet."}</p>`;
  }

  if (load && !load.status.enough) {
    return `
      ${summary.msListened > 0 ? listeningTimeBlock(summary, window) : ""}
      <p class="empty">Not enough here yet — ${escapeHtml(load.status.note)} across your listening record. Keep listening.</p>`;
  }

  return swellBody(summary, window);
}

function swellMonthKey(year: number, month: number): string {
  return `${year}-${String(month + 1).padStart(2, "0")}`;
}

function swellPickerHtml(picker: SwellPicker, period: SwellPeriod, at: Date | null): string {
  const now = new Date();
  const selected = at ?? now;
  const back = at ? `<button class="swell-picker-now" type="button" data-swell-now>Back to now</button>` : "";
  let content: string;

  if (picker.reading || (!picker.months && !picker.error)) {
    content = `<p class="swell-picker-message" role="status">Reading your listening history...</p>`;
  } else if (picker.error) {
    content = `<p class="swell-picker-message" role="alert">${escapeHtml(picker.error)}</p>
      <button class="swell-picker-now" type="button" data-swell-history-retry>Try again</button>`;
  } else {
    const months = picker.months ?? new Map<string, number>();
    const years = [...new Set([...months.keys()]
      .filter((key) => /^\d{4}-(0[1-9]|1[0-2])$/.test(key))
      .map((key) => Number(key.slice(0, 4)))
      .filter((year) => year <= now.getFullYear())
      .concat(now.getFullYear()))].sort((left, right) => right - left);
    const yearMs = (year: number): number => {
      let total = 0;
      for (let month = 0; month < 12; month += 1) total += months.get(swellMonthKey(year, month)) ?? 0;
      return total;
    };
    const cell = (label: string, fullLabel: string, ms: number, max: number, on: boolean, year: number, month: number): string => {
      const duration = ms > 0 ? listeningDuration(ms) : "No plays";
      const shortDuration = ms >= 3_600_000 ? `${Math.round(ms / 3_600_000)} h` : duration;
      return `<button class="swell-picker-cell${on ? " is-on" : ""}" type="button" data-swell-year="${year}" data-swell-month="${month}"
        aria-label="${escapeHtml(`${fullLabel}, ${duration}`)}" aria-pressed="${on}" style="--heat: ${Math.round(ms / max * 55)}%"${ms > 0 ? "" : " disabled"}>
        <b>${escapeHtml(label)}</b>${on ? '<small class="swell-picker-selection" aria-hidden="true">Selected</small>' : `<small>${escapeHtml(shortDuration)}</small>`}</button>`;
    };

    if (period === "year") {
      const max = Math.max(1, ...years.map(yearMs));
      content = `<div class="swell-picker-grid">${years.map((year) =>
        cell(String(year), String(year), yearMs(year), max, year === selected.getFullYear(), year, -1),
      ).join("")}</div>`;
    } else {
      const max = Math.max(1, ...months.values());
      const arrow = (step: number, label: string, disabled: boolean): string =>
        `<button class="swell-picker-arrow" type="button" data-swell-step="${step}" aria-label="${label}"${disabled ? " disabled" : ""}>${step < 0 ? "&#8249;" : "&#8250;"}</button>`;
      const firstYear = Math.min(...years);
      const cells = Array.from({ length: 12 }, (_, month) => {
        const date = new Date(picker.year, month, 1);
        return cell(
          date.toLocaleDateString(undefined, { month: "short" }),
          date.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
          months.get(swellMonthKey(picker.year, month)) ?? 0,
          max,
          picker.year === selected.getFullYear() && month === selected.getMonth(),
          picker.year,
          month,
        );
      }).join("");
      content = `<div class="swell-picker-year">${arrow(-1, "Previous year", picker.year <= firstYear)}<span>${picker.year}</span>${arrow(1, "Next year", picker.year >= now.getFullYear())}</div>
        <div class="swell-picker-pages"><div class="swell-picker-grid">${cells}</div></div>`;
    }
  }

  return `<div class="swell-picker-panel">${content}${back}</div>`;
}

function swellBody(summary: SwellSummary, window: SwellWindow): string {
  const duration = listeningDuration(summary.msListened);
  const note = plural(summary.listens, "listen");

  return [
    `<div class="swell-grid">
      <section class="swell-card">
        <h4 class="swell-label">Time listened</h4>
        <p class="swell-figure">${escapeHtml(duration)}</p>
        <p class="swell-note">${escapeHtml(note)}</p>
      </section>
      <section class="swell-card">
        <h4 class="swell-label">Genres explored</h4>
        <p class="swell-figure">${escapeHtml(formatCount(summary.genresExplored))}</p>
        <p class="swell-note">${escapeHtml(genreText(summary))}</p>
      </section>
    </div>`,
    rankBlock(
      "Top songs",
      summary.topSongs.slice(0, 5).map((song) => ({
        name: song.title,
        sub: song.artist,
        count: song.plays,
        trackId: song.trackId,
      })),
      "Nothing played in this window yet.",
    ),
    rankBlock(
      "Top artists",
      summary.topArtists.map((artist) => ({
        name: artist.artist,
        sub: null,
        count: artist.plays,
        trackId: null,
      })),
      "No artists to rank yet.",
    ),
    listeningTimeBlock(summary, window),
    sprintBlock(summary, window),
    rankBlock(
      "Top albums",
      summary.topAlbums.map((album) => ({
        name: album.album,
        sub: album.albumArtist,
        count: album.plays,
        trackId: null,
      })),
      "No albums to rank yet.",
    ),
    rankBlock(
      "Top genres",
      summary.topGenres.map((genre) => ({
        name: genre.genre,
        sub: null,
        count: genre.plays,
        trackId: null,
      })),
      "No genre tags to go on.",
    ),
  ].join("");
}

function listeningTimeBlock(summary: SwellSummary, window: SwellWindow): string {
  const axis = listeningTimeAxis(window, summary);
  if (axis.length < 2) {
    return "";
  }

  const totals = new Map(summary.listeningTime.map((point) => [point.key, point.ms]));
  const peak = Math.max(0, ...axis.map((key) => totals.get(key) ?? 0));
  const unit = window.timeBucket === "day" ? "day" : window.timeBucket === "year" ? "year" : "month";
  const bars = axis.map((key) => {
    const ms = totals.get(key) ?? 0;
    const fraction = ms > 0 && peak > 0 ? Math.max(ms / peak, 0.08) : 0;
    const label = `${bucketLabel(key, window.timeBucket)}: ${listeningDuration(ms)}`;
    return `<i class="swell-bar" style="--h: ${(fraction * 100).toFixed(1)}%" title="${escapeHtml(label)}"></i>`;
  }).join("");

  return `<section class="swell-block">
    <h4 class="swell-label">Time listened by ${unit}</h4>
    <div class="swell-time-bars">${bars}</div>
    ${sprintAxis(axis, window.timeBucket)}
  </section>`;
}

interface RankRow {
  name: string;
  sub: string | null;
  count: number;
  /** Set for a song that can be played from the row. */
  trackId: string | null;
}

function rankBlock(title: string, rows: RankRow[], empty: string): string {
  const heading = `<h4 class="swell-label">${escapeHtml(title)}</h4>`;

  if (rows.length === 0) {
    return `<section class="swell-block">${heading}<p class="empty">${escapeHtml(empty)}</p></section>`;
  }

  const items = rows
    .map((row, index) => {
      const playable = row.trackId !== null;
      return `
        <li class="swell-rank${playable ? " is-action" : ""}"${playable ? ` data-swell-track="${escapeHtml(row.trackId ?? "")}" role="button" tabindex="0"` : ""}>
          <span class="swell-rank-index">${index + 1}</span>
          <span class="swell-rank-text">
            <span class="swell-rank-name" title="${escapeHtml(row.name)}">${escapeHtml(row.name)}</span>
            ${row.sub ? `<span class="swell-rank-sub">${escapeHtml(row.sub)}</span>` : ""}
          </span>
          <span class="swell-rank-count" title="${escapeHtml(plural(row.count, "stream"))}">${escapeHtml(formatCount(row.count))}</span>
        </li>`;
    })
    .join("");

  return `<section class="swell-block">${heading}<ol class="swell-ranks">${items}</ol></section>`;
}

/** How the top five moved across the window, one row of bars each. */
function sprintBlock(summary: SwellSummary, window: SwellWindow): string {
  const axis = swellAxis(window, summary);

  // One bucket is not a shape, and the ranking above already names the artists.
  if (summary.artistSprint.length === 0 || axis.length < 2) {
    return "";
  }

  const unit = window.bucket === "day" ? "day" : "month";
  const rows = summary.artistSprint
    .slice(0, 5)
    .map((sprint, index) => {
      const bars = sprintSeries(sprint, axis)
        .map((bar) => {
          const label = `${bucketLabel(bar.key, window.bucket)}: ${plural(bar.count, "stream")}`;
          return `<i class="swell-bar" style="--h: ${(bar.fraction * 100).toFixed(1)}%" title="${escapeHtml(label)}"></i>`;
        })
        .join("");
      const total = sprintTotal(sprint);
      return `
        <li class="swell-rank swell-sprint-row">
          <span class="swell-rank-index">${index + 1}</span>
          <span class="swell-rank-name" title="${escapeHtml(sprint.artist)}">${escapeHtml(sprint.artist)}</span>
          <span class="swell-rank-count" title="${escapeHtml(plural(total, "stream"))}">${escapeHtml(formatCount(total))}</span>
          <span class="swell-sprint-bars">${bars}</span>
        </li>`;
    })
    .join("");

  const title = summary.artistSprint.length >= 5 ? "Top 5 artists" : "Top artists";
  return `<section class="swell-block">
    <h4 class="swell-label">${title} by ${unit}</h4>
    <ul class="swell-sprint">${rows}</ul>
    ${sprintAxis(axis, window.bucket)}
  </section>`;
}

/** The first, middle and last bucket named under the bars. */
function sprintAxis(axis: string[], bucket: SwellBucket): string {
  const last = axis.length - 1;
  const middle = axis.length >= 3 ? axis[Math.floor(last / 2)] : null;
  const withYear = bucket === "month" && axis[0].slice(0, 4) !== axis[last].slice(0, 4);
  const tick = (key: string): string => escapeHtml(tickLabel(key, bucket, withYear));

  return `<div class="swell-sprint-axis">
    <span>${tick(axis[0])}</span>
    <span>${middle === null ? "" : tick(middle)}</span>
    <span class="swell-sprint-axis-last">${tick(axis[last])}</span>
  </div>`;
}

function swellHeadline(summary: SwellSummary): string {
  if (summary.listens === 0) {
    return "Nothing here yet";
  }

  const parts = [formatTotalDuration(summary.msListened)];
  if (summary.plays > 0) {
    parts.push(plural(summary.plays, "stream"));
  }
  if (summary.uniqueArtists > 0) {
    parts.push(plural(summary.uniqueArtists, "artist"));
  }
  return parts.join(", ");
}

function listeningDuration(ms: number): string {
  return ms > 0 && ms < 60_000 ? "<1 min" : formatTotalDuration(ms);
}

function genreText(summary: SwellSummary): string {
  const top = summary.topGenres.slice(0, 3).map((genre) => genre.genre);
  return top.length > 0 ? `Mostly ${top.join(", ")}` : "No genre tags to go on";
}

function formatCount(value: number): string {
  return value.toLocaleString();
}

function renderLibrary(state: AppState): string {
  const notes: string[] = [];
  if (state.scanning) {
    notes.push("Scanning...");
  } else {
    notes.push(`${plural(state.tracks.length, "track")} in the library`);
    if (state.skipped > 0) {
      notes.push(`${state.skipped} non-audio file${state.skipped === 1 ? "" : "s"} skipped`);
    }
  }

  const errors = state.scanErrors
    .map((error) => `<li class="folder-error">${escapeHtml(error)}</li>`)
    .join("");

  if (device() !== "desktop") {
    return `<div class="folders-head"><span>Library</span><button class="pill" type="button" data-check-duplicates>Check duplicates</button></div>
      <p class="folders-note">${escapeHtml(notes.join(". "))}</p>
      ${state.root ? `<p class="folder-path">${pathLinkHtml(state.root, { kind: "directory", className: "folder-path" })}</p>` : ""}
      ${errors ? `<ul class="folder-list">${errors}</ul>` : ""}
      ${state.generateProgress ? progressHtml(state.generateProgress) : ""}`;
  }

  return `
    <div class="folders-head">
      <span>Library</span>
      <span class="folders-actions">
        <button class="pill" type="button" data-check-duplicates>Check duplicates</button>
        <button class="pill" type="button" id="sheet-add-folder">Import</button>
      </span>
    </div>
    ${state.root ? `<p class="folder-path">${pathLinkHtml(state.root, { kind: "directory", className: "folder-path" })}</p>` : ""}
    <p class="folders-note">${escapeHtml(notes.join(". "))}</p>
    ${errors ? `<ul class="folder-list">${errors}</ul>` : ""}
    ${state.generateProgress ? progressHtml(state.generateProgress) : ""}`;
}

/** The right-click menu for a song or a selection, opened where the pointer is. */
export function openTrackMenu(
  row: HTMLElement,
  collectionId: string | null,
  trackIds: string[],
  at: MenuPoint,
  actions?: { selectAll?: () => void; clear?: () => void; play?: () => void },
  context?: { queueItem?: boolean },
): void {
  const state = getState();
  const collection = collectionId ? collectionById(collectionId) : undefined;
  const many = trackIds.length > 1;
  const count = `${trackIds.length} songs`;
  const allLiked = trackIds.every((id) => state.likes.has(id));

  const everyHeld = trackIds.every((id) => state.tracksById.has(id));
  const everyPending = trackIds.every((id) => state.pendingById.has(id));
  const playlistTrackIds = trackIds.filter((id) => {
    const track = state.tracksById.get(id);
    return track !== undefined && (state.settings.audiobooksInAutomaticCollections ||
      mediaTypeOf(track, state.settings) !== "audiobook");
  });
  const everyQueueable = trackIds.length > 0 && everyHeld && trackIds.every((id) => {
    const track = state.tracksById.get(id);
    return track !== undefined && mediaTypeOf(track, state.settings) !== "audiobook";
  });
  const queue = player.snapshot();
  const sourceQueueIds = new Set(queue.sourceId ? collectionById(queue.sourceId)?.trackIds ?? [] : []);
  const nextTrackId = queue.order[queue.cursor + 1] ?? (queue.repeat === "all" ? queue.order[0] : undefined);
  const tracksToQueue = trackIds.filter((id) => {
    if (!queue.order.includes(id)) return true;
    return !context?.queueItem && sourceQueueIds.has(id) && id !== queue.currentId && id !== nextTrackId;
  });

  const items: MenuItem[] = [];

  if (everyHeld) {
    items.push({
      label: `${allLiked ? "Unlike" : "Like"}${many ? ` ${count}` : ""}`,
      action: () => {
        bounceHearts(row, trackIds);
        void setTracksLiked(trackIds, !allLiked);
      },
    });
  }

  const book = !many ? state.tracksById.get(trackIds[0]) : undefined;
  if (book && mediaTypeOf(book, state.settings) === "audiobook") {
    items.push({ label: "Manage bookmarks", action: () => openBookmarks(book.id) });
    if (state.settings.audiobookChaptersEnabled) {
      items.push({ label: "Play from a chapter", action: () => openChapterPicker(book.id, collectionId) });
    }
  }

  if (trackIds.length === 1 && everyHeld && queue.currentId !== trackIds[0]) {
    items.push({
      label: "Play",
      action: actions?.play ?? (() => {
        if (collectionId) {
          playFromCollection(collectionId, trackIds[0]);
        } else {
          playTrackInContext(trackIds[0]);
        }
      }),
    });
  }

  if (!many && everyHeld && queue.currentId === trackIds[0]) {
    items.push({
      label: "Jump to time",
      action: () => {
        if (player.snapshot().currentId === trackIds[0]) openSeekTime();
      },
    });
  }

  if (everyHeld) {
    if (playlistTrackIds.length > 0) {
      items.push({ label: "Add to playlist", action: () => openAddToPlaylist(addAnchor(row), playlistTrackIds) });
    }
    if (everyQueueable && tracksToQueue.length > 0 && (queue.currentId !== null || queue.order.length > 0)) {
      items.push({
        label: tracksToQueue.length > 1 ? `Add ${plural(tracksToQueue.length, "song")} to queue` : "Add to queue",
        action: () => {
          for (const id of [...tracksToQueue].reverse()) {
            player.insertAfterCurrent(id);
          }
        },
      });
    }
    if (context?.queueItem && trackIds.length === 1 && everyQueueable && queue.order.includes(trackIds[0])) {
      items.push({ label: "Remove from queue", action: () => player.removeFromQueue(trackIds[0]) });
    }
    if (!many) {
      const editItems: MenuItem[] = [
        { label: "Edit metadata", action: () => openTrackEditor(trackIds[0]) },
      ];
      if (state.settings.automix?.enabled) {
        editItems.push({ label: "Automix override", action: () => openTrackAutomixEditor(trackIds[0]) });
      }
      editItems.push({
        label: "Edit audio & lyrics",
        action: () => import("./page-song-editor").then(({ openSongEditor }) => openSongEditor(trackIds[0])),
      });
      editItems.push({ label: "Replace cover", action: () => void replaceTrackCover(trackIds[0]) });
      items.push({
        label: "Edit",
        action: () => openMenu(row, editItems, undefined, { fitViewport: true, phoneSheet: true, title: "Edit song" }),
        submenu: () => editItems,
      });
    }
  }

  if (everyPending && collectionId) {
    items.push({
      label: many ? `Download ${count}` : "Download",
      action: () => void downloadPending(collectionId, trackIds),
    });
  }

  // Only a playlist the user made can drop a song; a generated one cannot.
  if (collection?.kind === "playlist") {
    items.push({
      label: many ? `Remove ${count} from this playlist` : "Remove from this playlist",
      action: () => void removeFromPlaylist(collection.id, trackIds),
    });
  }

  if (everyHeld && trackIds.length > 0) {
    items.push(...trackPluginActions(trackIds));
  }

  if (actions?.selectAll) {
    items.push({ label: "Select all", action: actions.selectAll });
    if (actions.clear) {
      items.push({ label: "Clear selection", action: actions.clear });
    }
  }

  if (everyHeld) {
    if (!many) {
      items.push({
        label: "Share",
        action: () => openTrackShare(row, trackIds[0]),
        submenu: () => trackShareItems(trackIds[0]),
      });
    }
    items.push({
      label: many ? `Delete ${count} from the library` : "Delete song",
      danger: true,
      action: () => void removeTracks(trackIds),
    });
  }

  openMenu(row, items, at, { fitViewport: true, phoneSheet: true, wrap: true });
}

/** The menu the New playlist button opens. */
function openNewPlaylistMenu(anchor: HTMLElement, onEmpty: () => void, includeEmpty = true): void {
  const state = getState();
  const recommend = state.recommend;
  const genres = playlistGenres(state.collections);

  // Read again, so the taste entry is as current as the record allows.
  void refreshRecommendStatus();

  // The reason it cannot be offered yet sits in the label, where the pointer is.
  const taste = recommend
    ? recommend.enough
      ? { label: "Generate from my taste", disabled: false }
      : { label: `Generate from my taste (${recommend.note})`, disabled: true }
    : { label: "Generate from my taste (reading your listening)", disabled: true };

  openMenu(anchor, [
    ...(includeEmpty ? [{ label: "Empty playlist", action: onEmpty }] : []),
    {
      ...taste,
      action: () => void generatePlaylist("taste", null),
    },
    {
      label: genres.length > 0 ? "Generate by genre" : "Generate by genre (no genre tags yet)",
      disabled: genres.length === 0,
      action: () => openGenreMenu(anchor, genres),
    },
    {
      label: "Generate by artist",
      action: () => {
        const state = getState();
        const items = state.collections.filter((collection) =>
          collection.kind === "artist" && !isUnknownCollection(collection),
        );
        void promptDialog("Generate by artist", "Artist name", "Generate", {
          items,
          algorithm: state.settings.searchAlgorithm,
        }).then((artist) => {
          if (artist) void generatePlaylist("artist", artist);
        });
      },
    },
  ], undefined, { phoneSheet: true, title: includeEmpty ? "New playlist" : "Generate playlist" });
}

/** The genre list hangs off the same button the menu did. */
function openGenreMenu(anchor: HTMLElement, genres: string[]): void {
  openMenu(
    anchor,
    genres.map((genre) => ({ label: genre, action: () => void generatePlaylist("genre", genre) })),
    undefined,
    { phoneSheet: true, title: "Choose a genre" },
  );
}

/** Flips every heart in the selection, so the rows follow the menu. */
function bounceHearts(row: HTMLElement, trackIds: string[]): void {
  const list = row.closest(".tracks");
  if (!list) {
    return;
  }

  const wanted = new Set(trackIds);
  for (const candidate of list.querySelectorAll<HTMLElement>("[data-track]")) {
    const id = candidate.dataset.track;
    if (id !== undefined && wanted.has(id)) {
      bounce(candidate.querySelector<HTMLElement>("[data-like]"));
    }
  }
}

/** Touch hides the add button, so the visible row anchors the panel instead. */
function addAnchor(row: HTMLElement): HTMLElement {
  return isTouch() ? row : row.querySelector<HTMLElement>("[data-track-add]") ?? row;
}

/** Takes songs out of the playlist on screen. A batch is asked about first. */
async function removeFromPlaylist(collectionId: string, trackIds: string[]): Promise<void> {
  const collection = collectionById(collectionId);
  if (!collection) {
    return;
  }

  if (trackIds.length > 1) {
    const confirmed = await confirmDialog({
      title: "Remove from playlist",
      message: `Are you sure you want to remove ${trackIds.length} songs from "${collection.name}"? They stay in your library.`,
      confirmLabel: "Remove",
      danger: true,
    });
    if (!confirmed) {
      return;
    }
  }

  await removeTracksFromPlaylist(collectionId, trackIds);
}

async function removeTracks(trackIds: string[]): Promise<void> {
  if (trackIds.length === 0) {
    return;
  }

  const titles = trackIds.map((id) => getState().tracksById.get(id)?.title ?? "this song");
  const many = trackIds.length > 1;

  const confirmed = await confirmDialog({
    title: many ? `Delete ${trackIds.length} songs` : "Delete song",
    message: many
      ? `Are you sure you want to delete ${trackIds.length} songs? Library copies and playlist entries are removed; linked original files are kept.`
      : `Are you sure you want to delete "${titles[0]}"? Its library copy and playlist entries are removed; a linked original file is kept.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!confirmed) {
    return;
  }

  await deleteTracks(trackIds);
}

function openCollectionMenu(anchor: HTMLElement, id: string, onRename: () => void, at?: MenuPoint): void {
  const collection = collectionById(id);
  if (!collection) {
    return;
  }

  const items: MenuItem[] = [
    { label: "Play", disabled: collection.trackIds.length === 0, action: () => playCollection(id) },
  ];
  if (collection.kind !== "audiobook") {
    items.push({ label: "Shuffle", disabled: collection.trackIds.length === 0, action: () => shuffleCollection(id) });
  }
  if (isEditable(collection)) {
    items.push({ label: "Rename", action: onRename });
  }
  items.push({
    label: "Share",
    disabled: collection.entries.length === 0,
    action: () => openShare(anchor, id),
    submenu: () => collectionShareItems(id),
  });
  if (isEditable(collection)) {
    items.push({ label: "Delete playlist", danger: true, action: () => void removePlaylist(id) });
  }
  openMenu(anchor, items, at, { fitViewport: true, phoneSheet: true });
}

async function removePlaylist(id: string): Promise<void> {
  const collection = collectionById(id);
  if (collection && collection.entries.length > 0) {
    const confirmed = await confirmDialog({
      title: "Delete playlist",
      message: `Are you sure you want to delete "${collection.name}"? The songs in it stay in your library.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!confirmed) {
      return;
    }
  }

  await deletePlaylist(id);
}

function clearDropTargets(root: HTMLElement): void {
  for (const row of root.querySelectorAll<HTMLElement>(".is-drop-before, .is-drop-after")) {
    row.classList.remove("is-drop-before", "is-drop-after");
  }
}

/** Lifts `moving` out of `order` and drops it back in at the gap before it. */
function moveWithin(order: string[], moving: string[], gap: number): string[] {
  const wanted = new Set(moving);
  const block = order.filter((id) => wanted.has(id));
  const rest = order.filter((id) => !wanted.has(id));
  // The gap is counted in the old order, so the lifted rows above it are gone.
  const lifted = order.slice(0, gap).filter((id) => wanted.has(id)).length;
  const at = Math.max(0, Math.min(gap - lifted, rest.length));
  return [...rest.slice(0, at), ...block, ...rest.slice(at)];
}

function dragChipFor(track: Track | undefined, count = 1): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "drag-chip";
  chip.innerHTML = `
    <span class="drag-chip-cover"${track ? ` style="${plainCoverStyle(track)}"` : ""}></span>
    <span class="drag-chip-text">
      <span class="drag-chip-title">${escapeHtml(count > 1 ? `${count} songs` : track?.title ?? "")}</span>
      <span class="drag-chip-artist">${escapeHtml(count > 1 ? "" : track?.artist ?? "")}</span>
    </span>`;
  document.body.appendChild(chip);
  return chip;
}

function clearDragState(root: HTMLElement): void {
  clearDropTargets(root);
  for (const row of root.querySelectorAll<HTMLElement>(".is-dragging")) {
    row.classList.remove("is-dragging");
  }
}

function kindLabel(kind: CollectionKind): string {
  switch (kind) {
    case "all":
      return "All songs";
    case "liked":
      return "Playlist";
    case "playlist":
      return "Playlist";
    case "generated":
      return "Generated playlist";
    case "artist":
      return "Artist";
    case "album":
      return "Album";
    case "audiobook":
      return "Audiobook";
    case "genre":
      return "Genre";
  }
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
