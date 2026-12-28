import { isTouch } from "../lib/device";
import { formatDuration } from "../lib/format";
import { getState, player, saveBookmark } from "../lib/state";
import type { Bookmark } from "../types";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";
import { parseSeekTime } from "./popup-seek-time";

const DIALOG_MS = 220;
let showEditor: ((trackId: string, bookmark?: Bookmark) => Promise<void>) | null = null;

export function openBookmarkEditor(trackId: string): void {
  void showEditor?.(trackId);
}

export function showBookmarkEditor(trackId: string, bookmark?: Bookmark): Promise<void> {
  return showEditor?.(trackId, bookmark) ?? Promise.resolve();
}

export function nextBookmarkName(bookmarks: readonly Bookmark[]): string {
  const highest = bookmarks.reduce((max, bookmark) => {
    const number = /^Bookmark (\d+)$/.exec(bookmark.name)?.[1];
    return number ? Math.max(max, Number(number)) : max;
  }, 0);
  return `Bookmark ${highest + 1}`;
}

export function mountBookmarkEditor(
  dialog: HTMLDialogElement,
  editor: HTMLDialogElement,
  openBookmarks: (trackId?: string) => void,
): boolean {
  const form = element<HTMLFormElement>("bookmark-form");
  const editorTitle = element("bookmark-editor-title");
  const hint = element("bookmark-hint");
  const name = element<HTMLInputElement>("bookmark-name");
  const time = element<HTMLInputElement>("bookmark-time");
  const error = element("bookmark-error");
  const manage = element<HTMLButtonElement>("bookmark-manage");
  const cancel = element("bookmark-cancel");
  const save = element<HTMLButtonElement>("bookmark-save");
  if (!form || !editorTitle || !hint || !name || !time || !error || !manage || !cancel || !save) return false;

  let editorTimer: number | null = null;
  let editorTrack = "";
  let editing: Bookmark | undefined;
  let finishEditor: (() => void) | null = null;
  let saving = false;
  let editorVersion = 0;

  const clearError = (): void => {
    error.hidden = true;
    error.textContent = "";
    name.removeAttribute("aria-invalid");
    time.removeAttribute("aria-invalid");
    time.setCustomValidity("");
    name.setCustomValidity("");
  };

  const finishClose = (): void => {
    editorTimer = null;
    editor.close();
    releaseOverlay(closeEditor, "modal");
    const finish = finishEditor;
    finishEditor = null;
    finish?.();
  };

  const closeEditor = (animate = true): boolean => {
    if (saving) return false;
    if (!editor.open) {
      releaseOverlay(closeEditor, "modal");
      const finish = finishEditor;
      finishEditor = null;
      finish?.();
      return true;
    }
    if (!animate) {
      if (editorTimer !== null) {
        window.clearTimeout(editorTimer);
        editorTimer = null;
      }
      finishClose();
      return true;
    }
    if (editor.classList.contains("is-closed")) return true;
    editor.classList.add("is-closed");
    editorTimer = window.setTimeout(() => {
      finishClose();
    }, DIALOG_MS);
    return true;
  };

  showEditor = (trackId, bookmark) => {
    const track = getState().tracksById.get(trackId);
    if (!track) return Promise.resolve();
    const replacingEditor = editor.open || editorTimer !== null;
    if (claimOverlay(closeEditor, "modal", replacingEditor) === "blocked") return Promise.resolve();
    if (editorTimer !== null) {
      window.clearTimeout(editorTimer);
      editorTimer = null;
    }
    editorVersion += 1;
    editorTrack = trackId;
    editing = bookmark;
    saving = false;
    save.disabled = false;
    manage.hidden = Boolean(bookmark) || dialog.open;
    editorTitle.textContent = bookmark ? "Edit bookmark" : "Add bookmark";
    name.value = bookmark?.name ?? nextBookmarkName(getState().bookmarks[trackId] ?? []);
    time.value = formatDuration(bookmark?.positionMs ?? (player.currentId === trackId ? player.positionMs : 0));
    hint.textContent = `Enter seconds, m:ss or h:mm:ss${track.durationMs > 0 ? `, up to ${formatDuration(track.durationMs)}` : ""}.`;
    clearError();
    editor.classList.add("is-closed");
    if (!editor.open) editor.showModal();
    void editor.offsetWidth;
    editor.classList.remove("is-closed");
    name.focus({ preventScroll: true });
    if (!isTouch()) name.select();
    return new Promise((resolve) => { finishEditor = resolve; });
  };

  cancel.addEventListener("click", () => closeEditor());
  editor.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeEditor();
  });
  listenForBackdropPress(editor, closeEditor);
  name.addEventListener("input", clearError);
  time.addEventListener("input", clearError);
  manage.addEventListener("click", () => {
    const trackId = editorTrack;
    closeEditor();
    openBookmarks(trackId);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (saving) return;
    const track = getState().tracksById.get(editorTrack);
    if (!track) {
      closeEditor();
      return;
    }
    const position = parseSeekTime(time.value);
    const message = !name.value.trim() ? "Enter a bookmark name."
      : position === null ? "Enter a time in seconds, m:ss or h:mm:ss."
        : track.durationMs > 0 && position > track.durationMs ? `Enter a time up to ${formatDuration(track.durationMs)}.`
          : "";
    if (message) {
      const input = !name.value.trim() ? name : time;
      error.textContent = message;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.setCustomValidity(message);
      input.focus();
      return;
    }
    const bookmark: Bookmark = {
      id: editing?.id ?? `bookmark-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
      name: name.value.trim(),
      positionMs: position!,
    };
    saving = true;
    save.disabled = true;
    const version = editorVersion;
    void saveBookmark(editorTrack, bookmark).then((saved) => {
      if (version !== editorVersion) return;
      saving = false;
      save.disabled = false;
      if (saved) closeEditor();
    });
  });
  return true;
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
