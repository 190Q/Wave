import { chapterIndex, type PlaybackChapter } from "../lib/audiobook";
import { formatDuration } from "../lib/format";
import { getState, loadAudiobookChapters, playFromCollection, playTrackInContext, player } from "../lib/state";
import type { Track } from "../types";
import { claimOverlay, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";

const DIALOG_MS = 220;
let open: ((trackId: string, collectionId: string | null) => void) | null = null;

export function openChapterPicker(trackId: string, collectionId: string | null): void {
  open?.(trackId, collectionId);
}

export function mountChapterPicker(): void {
  const dialog = document.getElementById("chapter-dialog") as HTMLDialogElement | null;
  const form = document.getElementById("chapter-form") as HTMLFormElement | null;
  const slider = document.getElementById("chapter-slider") as HTMLInputElement | null;
  const name = document.getElementById("chapter-name");
  const position = document.getElementById("chapter-position");
  const cancel = document.getElementById("chapter-cancel");
  const play = document.getElementById("chapter-play") as HTMLButtonElement | null;
  if (!dialog || !form || !slider || !name || !position || !cancel || !play) return;

  let chapters: readonly PlaybackChapter[] = [];
  let selectedTrack = "";
  let selectedMetadata: Track | undefined;
  let selectedCollection: string | null = null;
  let sequence = 0;
  let closeTimer: number | null = null;

  const close = (): void => {
    if (!dialog.open || dialog.classList.contains("is-closed")) return;
    sequence += 1;
    dialog.classList.add("is-closed");
    closeTimer = window.setTimeout(() => {
      closeTimer = null;
      dialog.close();
      releaseOverlay(close);
    }, DIALOG_MS);
  };
  const paint = (): void => {
    const index = Number(slider.value);
    const chapter = chapters[index];
    name.textContent = chapter?.title ?? "No chapters found.";
    position.textContent = chapter ? `${index + 1} / ${chapters.length} · ${formatDuration(chapter.startMs)}` : "";
    slider.setAttribute("aria-valuetext", chapter?.title ?? "No chapters");
  };

  open = (trackId, collectionId) => {
    const track = getState().tracksById.get(trackId);
    if (!track || !getState().settings.audiobookChaptersEnabled) return;
    const request = ++sequence;
    selectedTrack = trackId;
    selectedMetadata = track;
    selectedCollection = collectionId;
    chapters = [];
    slider.disabled = true;
    play.disabled = true;
    name.textContent = "Reading chapters...";
    position.textContent = "";
    if (closeTimer !== null) window.clearTimeout(closeTimer);
    closeTimer = null;
    claimOverlay(close);
    dialog.classList.add("is-closed");
    if (!dialog.open) dialog.showModal();
    void dialog.offsetWidth;
    dialog.classList.remove("is-closed");
    void loadAudiobookChapters(track).then((found) => {
      if (request !== sequence) return;
      chapters = found;
      slider.max = String(Math.max(0, found.length - 1));
      slider.value = String(player.currentId === trackId ? Math.max(0, chapterIndex(found, player.positionMs)) : 0);
      slider.disabled = found.length === 0;
      play.disabled = found.length === 0;
      paint();
      if (found.length) slider.focus({ preventScroll: true });
    }).catch(() => {
      if (request === sequence) name.textContent = "Could not read chapters.";
    });
  };

  slider.addEventListener("input", paint);
  cancel.addEventListener("click", close);
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  listenForBackdropPress(dialog, close);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!chapters.length || !getState().settings.audiobookChaptersEnabled) return;
    if (getState().tracksById.get(selectedTrack) !== selectedMetadata) {
      open?.(selectedTrack, selectedCollection);
      return;
    }
    if (player.currentId !== selectedTrack) {
      if (selectedCollection) playFromCollection(selectedCollection, selectedTrack);
      else playTrackInContext(selectedTrack);
    }
    if (player.currentId === selectedTrack) {
      player.seek(chapters[Number(slider.value)].startMs);
      player.play();
    }
    close();
  });
}
