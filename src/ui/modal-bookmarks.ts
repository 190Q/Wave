import { device } from "../lib/device";
import { escapeHtml, formatDuration, plural } from "../lib/format";
import {
  deleteBookmark,
  getState,
  playTrackInContext,
  player,
  subscribe,
} from "../lib/state";
import type { Track } from "../types";
import { mosaicHtml } from "./artwork";
import { confirmDialog } from "./popup-confirm";
import { hydrateCovers, releaseCovers } from "./covers";
import { animateNavigation, onHorizontalSwipe } from "./modal-navigation";
import { claimOverlay, listenForBackdropPress, releaseOverlay, withOverlayOpen } from "./overlay-coordinator";
import { mountBookmarkEditor, showBookmarkEditor } from "./popup-bookmark-editor";

const DIALOG_MS = 220;

let showBrowser: ((trackId?: string) => void) | null = null;

export function openBookmarks(trackId?: string): void {
  showBrowser?.(trackId);
}

export function mountBookmarks(): void {
  const dialog = element<HTMLDialogElement>("bookmark-dialog");
  const categories = element("bookmark-categories");
  const body = element("bookmark-body");
  const heading = element("bookmark-heading");
  const current = element("bookmark-current");
  const back = element<HTMLButtonElement>("bookmark-back");
  const close = element("bookmark-close");
  const editor = element<HTMLDialogElement>("bookmark-editor");
  if (!dialog || !categories || !body || !heading || !current || !back || !close || !editor) return;
  if (!mountBookmarkEditor(dialog, editor, openBookmarks)) return;

  let selected: string | null = null;
  let detail = device() === "desktop";
  let listScroll = 0;
  const bodyScroll = new Map<string, number>();
  let closeTimer: number | null = null;
  let painted = "";

  const books = (): Track[] => {
    const state = getState();
    return state.tracks.filter((track) => (state.bookmarks[track.id]?.length ?? 0) > 0 || track.id === selected);
  };

  const paintNavigation = (): void => {
    const phone = device() !== "desktop";
    const track = selected ? getState().tracksById.get(selected) : undefined;
    dialog.classList.toggle("is-detail", phone && detail);
    heading.textContent = phone && detail ? track?.title ?? "Bookmarks" : "Bookmarks";
    current.textContent = track?.title ?? "";
    back.hidden = !phone || !detail;
  };

  const render = (force = false): void => {
    const state = getState();
    const tracks = books();
    const key = JSON.stringify([selected, detail, tracks.map((track) =>
      [track.id, track.title, track.artist, track.artworkPath, state.bookmarks[track.id] ?? []])]);
    if (!force && painted === key) return;
    painted = key;
    const previousList = categories.scrollTop;
    const previousBody = body.scrollTop;
    categories.innerHTML = tracks.length ? tracks.map((track) => {
      const count = state.bookmarks[track.id]?.length ?? 0;
      return `<button class="tabbed-nav-item" type="button" data-book="${escapeHtml(track.id)}"${track.id === selected ? ' aria-current="page"' : ""} title="${escapeHtml(track.title)}">
        <span class="bookmark-cover">${mosaicHtml([track.id], state.tracksById)}</span>
        <span class="tabbed-nav-text">
          <span class="tabbed-nav-label">${escapeHtml(track.title)}</span>
          <span class="tabbed-nav-hint">${plural(count, "bookmark")}</span>
        </span>
        <span class="settings-category-chevron" aria-hidden="true"></span>
      </button>`;
    }).join("") : `<p class="settings-hint">No bookmarks saved yet.</p>`;
    hydrateCovers(categories);

    const track = selected ? state.tracksById.get(selected) : undefined;
    const bookmarks = track ? [...(state.bookmarks[track.id] ?? [])].sort((a, b) => a.positionMs - b.positionMs) : [];
    body.innerHTML = track ? `
      <section class="settings-section">
        <h3 class="settings-title">Bookmarks</h3>
        ${bookmarks.length ? bookmarks.map((bookmark) => `
          <div class="settings-row bookmark-row">
            <button class="bookmark-play" type="button" data-bookmark-play="${escapeHtml(bookmark.id)}" aria-label="Play ${escapeHtml(bookmark.name)}">
              <span class="settings-label bookmark-name">${escapeHtml(bookmark.name)}</span>
              <span class="settings-hint">${formatDuration(bookmark.positionMs)}</span>
            </button>
            <span class="bookmark-actions">
              <button class="pill" type="button" data-bookmark-edit="${escapeHtml(bookmark.id)}" aria-label="Edit ${escapeHtml(bookmark.name)}">Edit</button>
              <button class="pill" type="button" data-bookmark-delete="${escapeHtml(bookmark.id)}" aria-label="Delete ${escapeHtml(bookmark.name)}">Delete</button>
            </span>
          </div>`).join("") : `<p class="settings-hint">No bookmarks for this audiobook yet.</p>`}
        <div class="settings-actions"><button class="pill" type="button" data-bookmark-add>Add bookmark</button></div>
      </section>` : `<p class="settings-hint">${tracks.length ? "Select an audiobook to see its bookmarks." : "Save a bookmark while listening to an audiobook."}</p>`;
    categories.scrollTop = previousList;
    body.scrollTop = previousBody;
    paintNavigation();
  };

  const centreSelected = (): void => {
    const row = Array.from(categories.querySelectorAll<HTMLElement>("[data-book]"))
      .find((item) => item.dataset.book === selected);
    if (row && categories.clientHeight) {
      categories.scrollTop = row.offsetTop - categories.offsetTop - (categories.clientHeight - row.offsetHeight) / 2;
      listScroll = categories.scrollTop;
    }
  };

  const closeBrowser = (animate = true): boolean => {
    if (!dialog.open) {
      releaseOverlay(closeBrowser, "modal");
      return true;
    }
    if (selected && (device() === "desktop" || detail)) bodyScroll.set(selected, body.scrollTop);
    if (device() === "desktop" || !detail) listScroll = categories.scrollTop;
    if (!animate) {
      if (closeTimer !== null) {
        window.clearTimeout(closeTimer);
        closeTimer = null;
      }
      dialog.close();
      releaseCovers(categories);
      releaseOverlay(closeBrowser, "modal");
      return true;
    }
    if (dialog.classList.contains("is-closed")) return true;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseCovers(categories);
      releaseOverlay(closeBrowser, "modal");
    }, DIALOG_MS);
    return true;
  };

  showBrowser = (trackId) => {
    if (trackId && !getState().tracksById.has(trackId)) return;
    if (closeTimer !== null) window.clearTimeout(closeTimer);
    closeTimer = null;
    if (claimOverlay(closeBrowser, "modal") === "blocked") return;
    selected = trackId ?? books().find((track) => (getState().bookmarks[track.id]?.length ?? 0) > 0)?.id ?? null;
    detail = device() === "desktop" || Boolean(trackId);
    dialog.classList.add("is-closed");
    if (!dialog.open) dialog.showModal();
    render(true);
    categories.scrollTop = listScroll;
    body.scrollTop = selected ? bodyScroll.get(selected) ?? 0 : 0;
    if (trackId && device() === "desktop") centreSelected();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
  };

  const backToBooks = (): void => {
    if (device() === "desktop" || !detail) return;
    if (selected) bodyScroll.set(selected, body.scrollTop);
    detail = false;
    paintNavigation();
    categories.scrollTop = listScroll;
    centreSelected();
    animateNavigation(categories, -1);
  };

  categories.addEventListener("click", (event) => {
    const id = (event.target as HTMLElement).closest<HTMLElement>("[data-book]")?.dataset.book;
    if (!id) return;
    if (selected && (device() === "desktop" || detail)) bodyScroll.set(selected, body.scrollTop);
    listScroll = categories.scrollTop;
    selected = id;
    detail = true;
    render(true);
    body.scrollTop = bodyScroll.get(id) ?? 0;
    if (device() !== "desktop") animateNavigation(body, 1);
  });

  body.addEventListener("click", (event) => {
    const target = event.target as HTMLElement;
    const trackId = selected;
    if (!trackId) return;
    const bookmarkId = target.closest<HTMLElement>("[data-bookmark-play], [data-bookmark-edit], [data-bookmark-delete]");
    const id = bookmarkId?.dataset.bookmarkPlay ?? bookmarkId?.dataset.bookmarkEdit ?? bookmarkId?.dataset.bookmarkDelete;
    const bookmark = (getState().bookmarks[trackId] ?? []).find((entry) => entry.id === id);
    if (bookmarkId?.dataset.bookmarkPlay && bookmark) {
      if (player.currentId !== trackId) playTrackInContext(trackId);
      if (player.currentId === trackId) {
        player.seek(bookmark.positionMs);
        player.play();
        closeBrowser();
      }
    } else if (bookmarkId?.dataset.bookmarkEdit && bookmark) {
      void withOverlayOpen(dialog, closeBrowser, () => showBookmarkEditor(trackId, bookmark), "modal");
    } else if (bookmarkId?.dataset.bookmarkDelete && bookmark) {
      void withOverlayOpen(dialog, closeBrowser, () => confirmDialog({
        title: "Delete bookmark",
        message: `Delete "${bookmark.name}"?`,
        confirmLabel: "Delete",
        danger: true,
      }), "modal").then((confirmed) => {
        if (confirmed) void deleteBookmark(trackId, bookmark.id);
      });
    } else if (target.closest("[data-bookmark-add]")) {
      void withOverlayOpen(dialog, closeBrowser, () => showBookmarkEditor(trackId), "modal");
    }
  });

  close.addEventListener("click", () => closeBrowser());
  back.addEventListener("click", backToBooks);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (device() !== "desktop" && detail) backToBooks();
    else closeBrowser();
  });
  listenForBackdropPress(dialog, () => {
    if (device() === "desktop") closeBrowser();
  });
  onHorizontalSwipe(dialog, (direction) => {
    if (direction === "right") backToBooks();
  }, () => device() !== "desktop" && dialog.open && detail && !editor.open);
  subscribe(() => {
    if (dialog.open && !dialog.classList.contains("is-closed")) render();
  });
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
