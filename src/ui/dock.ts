import { createIcon } from "../assets/icons/index";
import { mediaTypeOf } from "../lib/analytics";
import { audiobookRewindMs } from "../lib/audiobook";
import { device, insets, isTouch } from "../lib/device";
import { formatDuration } from "../lib/format";
import { SKELETON_PREVIEW } from "../lib/loading-preview";
import { bounce, reduceMotionActive } from "../lib/motion";
import { MAX_VOLUME, MIN_VOLUME, SEEK_STEP_MS } from "../lib/player";
import {
  currentTrack,
  audiobookModesAllowed,
  getState,
  player,
  setVolume,
  stepVolume,
  subscribe,
  toggleLikeTrack,
  toggleQueue,
} from "../lib/state";
import { mountLyricsSheet, type LyricsSheet } from "./lyrics-sheet";
import { openBookmarkEditor } from "./popup-bookmark-editor";
import type { MiniPlayer } from "./mini-player";
import { openSeekTime } from "./popup-seek-time";
import type { SheetVisibility } from "./sheet-visibility";
import { mountTouch } from "./touch";


const VOLUME_FILL_MS = 200;
const FOCUS_CLICK_MS = 200;
const REWIND_ANIMATION_MS = 550;
const TRACK_RESET_MS = 300;

let markVolumeStep: (() => void) | null = null;

const isLoading = (): boolean => SKELETON_PREVIEW || !getState().ready;

export function stepVolumeFromKey(direction: number): void {
  if (isLoading()) return;
  markVolumeStep?.();
  stepVolume(direction);
}

export function toggleCurrentLike(): void {
  if (isLoading()) return;
  const track = currentTrack();
  if (track) {
    bounce(element("like"));
    void toggleLikeTrack(track.id);
  }
}

export function mountDock(visibility?: SheetVisibility, miniPlayer?: MiniPlayer): void {
  const dock = element("dock");
  const controls = dock?.querySelector<HTMLElement>(".dock-row");
  const fill = dock?.querySelector<HTMLElement>(".dock-fill");
  const edge = dock?.querySelector<HTMLElement>(".dock-edge");
  const timeNow = element<HTMLButtonElement>("time-now");
  const timePhone = element("time-now-phone");
  const timeTotal = element("time-total");
  const like = element<HTMLButtonElement>("like");
  const shuffle = element<HTMLButtonElement>("shuffle");
  const seekBack = element<HTMLButtonElement>("seek-back");
  const previous = element<HTMLButtonElement>("prev");
  const play = element<HTMLButtonElement>("play");
  const next = element<HTMLButtonElement>("next");
  const seekForward = element<HTMLButtonElement>("seek-forward");
  const repeat = element<HTMLButtonElement>("repeat");
  const queueToggle = element<HTMLButtonElement>("queue-toggle");
  const volume = element<HTMLInputElement>("volume");
  const volumeBars = element("volume-bars");
  const timeNowSkeleton = element<HTMLSpanElement>("time-now-skeleton");
  const timeTotalSkeleton = element<HTMLSpanElement>("time-total-skeleton");
  const position = element("dock-position");
  const grab = element<HTMLButtonElement>("dock-grab");

  if (
    !dock || !controls || !fill || !edge || !timeNow || !timePhone || !timeTotal || !like || !shuffle || !seekBack ||
    !previous || !play || !next || !seekForward || !repeat || !queueToggle || !volume || !volumeBars ||
    !timeNowSkeleton || !timeTotalSkeleton || !position
  ) {
    return;
  }

  mountTouch();
  timeNow.addEventListener("click", () => {
    if (!isLoading() && device() === "desktop") openSeekTime();
  });
  const sheet: LyricsSheet | null = device() !== "desktop" ? mountLyricsSheet(visibility) : null;

  let scrubbing = false;
  let scrubFraction = 0;
  let catchingUp = false;
  let paintedPosition = 0;
  let paintedTrack: string | null = null;
  let paintedTravel: number | null = null;
  let rewindTimer: number | null = null;
  let resetTimer: number | null = null;
  let showPercentage = false;
  let percentageOnElapsed = false;

  const setProgress = (fraction: number): void => {
    fill.style.transform = `translateX(calc(${fraction * 100}% - 100%))`;
  };

  const clearTime = (): void => {
    timeNow.textContent = "";
    timeNow.setAttribute("aria-label", "Playback time loading");
    timePhone.textContent = "";
    timeTotal.textContent = "";
  };

  const stopReset = (): void => {
    if (resetTimer !== null) {
      window.clearTimeout(resetTimer);
      resetTimer = null;
    }
    dock.classList.remove("is-resetting");
    miniPlayer?.stopCoverWipe();
  };

  const setTime = (positionMs: number, durationMs: number): void => {
    const percentage = !showPercentage ? "" : durationMs > 0
      ? `${(Math.floor(Math.min(Math.max(positionMs / durationMs, 0), 1) * 1000) / 10).toFixed(1)}%`
      : "--%";
    const time = showPercentage && percentageOnElapsed ? percentage : formatDuration(positionMs);
    if (timeNow.textContent !== time) {
      timeNow.textContent = time;
      timeNow.setAttribute("aria-label", `${showPercentage && percentageOnElapsed ? "Progress" : "Elapsed time"} ${time}. Jump to time`);
    }
    if (timePhone.textContent !== time) {
      timePhone.textContent = time;
    }
    const total = showPercentage && !percentageOnElapsed ? percentage : formatDuration(durationMs);
    if (timeTotal.textContent !== total) {
      timeTotal.textContent = total;
    }
  };

  const fractionAt = (clientX: number): number => {
    const rect = dock.getBoundingClientRect();
    if (rect.width <= 0) {
      return 0;
    }
    const edge = isTouch() ? Math.min(24, rect.width / 4) : 0;
    return Math.min(Math.max((clientX - rect.left - edge) / (rect.width - edge * 2), 0), 1);
  };

  /** Follows the pointer while the dock is held, without moving the track. */
  const previewSeek = (fraction: number): void => {
    scrubFraction = fraction;
    stopReset();
    dock.classList.remove("is-rewinding");
    const durationMs = player.snapshot().durationMs;
    paintedPosition = fraction * durationMs;
    setProgress(fraction);
    setTime(paintedPosition, durationMs);
  };

  /** Gives the seek preview up, for a drag that has turned into the sheet. */
  const dropScrub = (): void => {
    scrubbing = false;
    dock.classList.remove("is-scrubbing");
    paintProgress(player.snapshot().positionMs, player.snapshot().durationMs);
  };

  let pressing = false;
  let pressedId: number | null = null;
  let suppressControlClick = false;
  let focusedAt = -Infinity;
  let activationPress = false;
  let unfocusedPress = false;

  window.addEventListener("focus", (event) => {
    focusedAt = unfocusedPress ? -Infinity : event.timeStamp;
  });
  window.addEventListener("keydown", () => {
    focusedAt = -Infinity;
  }, true);
  window.addEventListener("pointerdown", (event) => {
    unfocusedPress = !document.hasFocus();
    // The click that focuses the window can arrive after the focus event.
    activationPress = unfocusedPress || event.timeStamp - focusedAt < FOCUS_CLICK_MS;
    focusedAt = -Infinity;
  }, true);
  window.addEventListener("blur", () => {
    focusedAt = -Infinity;
    unfocusedPress = false;
    if (!document.documentElement.classList.contains("is-mini-player") || !scrubbing) {
      return;
    }
    pressing = false;
    if (pressedId !== null && dock.hasPointerCapture(pressedId)) {
      dock.releasePointerCapture(pressedId);
    }
    pressedId = null;
    dropScrub();
  });

  dock.addEventListener("pointerdown", (event) => {
    if (isLoading() || event.button !== 0) {
      return;
    }
    suppressControlClick = false;
    if (event.clientY >= window.innerHeight - insets().bottom) {
      return;
    }
    // The volume slider is the one control that drags itself.
    if (event.target instanceof HTMLInputElement) {
      return;
    }
    if (document.documentElement.classList.contains("is-mini-player") && activationPress) {
      return;
    }

    pressing = true;
    sheet?.press(event);

    const button = (event.target as HTMLElement).closest("button");
    const touch = isTouch();
    const aboveControls = touch && event.clientY < controls.getBoundingClientRect().top;

    // Touch target adjustment can send a seek-area press to a nearby button.
    if (button && !(aboveControls && controls.contains(button))) {
      return;
    }

    suppressControlClick = aboveControls;
    pressedId = event.pointerId;
    dock.setPointerCapture(event.pointerId);

    if (touch && !aboveControls) {
      return;
    }

    scrubbing = true;
    dock.classList.add("is-scrubbing");
    previewSeek(fractionAt(event.clientX));
  });

  dock.addEventListener("click", (event) => {
    if (!suppressControlClick) {
      return;
    }
    suppressControlClick = false;
    const button = (event.target as HTMLElement).closest("button");
    if (event.detail !== 0 && button && controls.contains(button)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  window.addEventListener("pointermove", (event) => {
    if (!pressing) {
      return;
    }
    if (isLoading()) {
      pressing = false;
      scrubbing = false;
      dock.classList.remove("is-scrubbing");
      if (pressedId !== null && dock.hasPointerCapture(pressedId)) {
        dock.releasePointerCapture(pressedId);
      }
      pressedId = null;
      return;
    }
    if (!sheet) {
      if (scrubbing) {
        previewSeek(fractionAt(event.clientX));
      }
      return;
    }
    sheet.move(event);
    if (sheet.owned()) {
      if (scrubbing) {
        dropScrub();
      }
      return;
    }
    if (scrubbing) {
      previewSeek(fractionAt(event.clientX));
    }
  });

  const stopPress = (event: PointerEvent, commit: boolean): void => {
    if (!pressing) {
      return;
    }
    pressing = false;
    if (pressedId !== null && dock.hasPointerCapture(pressedId)) {
      dock.releasePointerCapture(pressedId);
    }
    pressedId = null;

    const dragged = sheet?.owned() ?? false;
    const sought = scrubbing && !dragged;
    if (dragged && commit) {
      suppressControlClick = true;
    }
    sheet?.release(event);

    if (!scrubbing) {
      return;
    }
    scrubbing = false;
    dock.classList.remove("is-scrubbing");
    if (commit && sought && !isLoading()) {
      player.seekFraction(scrubFraction);
    }
    paintProgress(player.snapshot().positionMs, player.snapshot().durationMs);
  };

  window.addEventListener("pointerup", (event) => {
    unfocusedPress = false;
    stopPress(event, true);
  });
  window.addEventListener("pointercancel", (event) => {
    unfocusedPress = false;
    suppressControlClick = false;
    stopPress(event, false);
  });

  play.addEventListener("click", () => { if (!isLoading()) player.toggle(); });
  previous.addEventListener("click", () => { if (!isLoading()) player.previous(); });
  next.addEventListener("click", () => { if (!isLoading()) player.next(); });
  shuffle.addEventListener("click", () => { if (!isLoading()) player.setShuffle(!player.snapshot().shuffle); });
  repeat.addEventListener("click", () => { if (!isLoading()) player.cycleRepeat(); });
  seekBack.addEventListener("click", () => { if (!isLoading()) player.seek(player.snapshot().positionMs - SEEK_STEP_MS); });
  seekForward.addEventListener("click", () => { if (!isLoading()) player.seek(player.snapshot().positionMs + SEEK_STEP_MS); });
  queueToggle.addEventListener("click", () => { if (!isLoading()) toggleQueue(); });

  const barCount = 10;
  const bars = Array.from({ length: barCount }, (_, index) => {
    const bar = document.createElement("span");
    bar.className = "volume-bar";
    bar.style.height = `${((7 + index) / 16) * 100}%`;
    bar.style.setProperty("--index", `${index}`);
    return bar;
  });
  volumeBars.replaceChildren(...bars);

  volume.min = String(MIN_VOLUME);
  volume.max = String(MAX_VOLUME);

  const paintVolume = (level: number): void => {
    volumeBars.style.setProperty("--level", `${(level / MAX_VOLUME) * barCount}`);
  };

  let steppingTimer: number | null = null;
  const markStepping = (): void => {
    if (reduceMotionActive()) {
      return;
    }
    volumeBars.classList.add("is-stepping");
    if (steppingTimer !== null) {
      window.clearTimeout(steppingTimer);
    }
    // A little longer than the stylesheet's fill, so it is never cut short.
    steppingTimer = window.setTimeout(() => {
      steppingTimer = null;
      volumeBars.classList.remove("is-stepping");
    }, VOLUME_FILL_MS);
  };
  markVolumeStep = markStepping;

  let draggingVolume = false;

  const commitVolume = (): void => {
    if (isLoading()) return;
    draggingVolume = false;
    setVolume(Number(volume.value));
  };

  volume.addEventListener("pointerdown", () => {
    if (isLoading()) return;
    draggingVolume = true;
  });

  volume.addEventListener("input", () => {
    if (isLoading()) return;
    draggingVolume = true;
    paintVolume(Number(volume.value));
  });

  volume.addEventListener("change", commitVolume);

  volume.addEventListener("pointerup", () => {
    if (draggingVolume && !isLoading()) {
      commitVolume();
    }
  });

  volume.addEventListener("pointercancel", () => {
    draggingVolume = false;
  });

  volume.addEventListener("blur", () => {
    draggingVolume = false;
  });

  // The slider's own arrows step by one, so the shortcut takes them over.
  volume.addEventListener("keydown", (event) => {
    if (isLoading()) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      stepVolumeFromKey(event.key === "ArrowUp" ? 1 : -1);
    }
  });

  like.addEventListener("click", () => {
    if (isLoading()) return;
    const track = currentTrack();
    if (track && mediaTypeOf(track, getState().settings) === "audiobook") {
      bounce(like);
      openBookmarkEditor(track.id);
    } else {
      toggleCurrentLike();
    }
  });

  const paintProgress = (positionMs: number, durationMs: number): void => {
    if (isLoading()) {
      setProgress(0);
      clearTime();
      return;
    }
    if ((visibility && !visibility.visible("stack")) ||
        (!catchingUp && document.documentElement.classList.contains("is-theming")) || scrubbing) {
      return;
    }
    const snapshot = player.snapshot();
    if (resetTimer !== null && (catchingUp || reduceMotionActive())) {
      stopReset();
    }
    if (snapshot.currentId !== paintedTrack || (paintedTravel !== null && snapshot.travel !== paintedTravel)) {
      dock.classList.remove("is-rewinding");
      if (!catchingUp && paintedTrack && snapshot.currentId && positionMs < 1000 && !reduceMotionActive()) {
        if (resetTimer === null) {
          miniPlayer?.startCoverWipe(edge);
          dock.classList.add("is-resetting");
          setProgress(0);
          resetTimer = window.setTimeout(() => {
            stopReset();
            const current = player.snapshot();
            paintProgress(current.positionMs, current.durationMs);
          }, TRACK_RESET_MS);
        }
      } else {
        stopReset();
      }
    } else if (resetTimer === null && positionMs < paintedPosition - 100 &&
        audiobookRewindMs(currentTrack(), getState().settings) > 0 &&
        !reduceMotionActive()) {
      dock.classList.add("is-rewinding");
      if (rewindTimer !== null) window.clearTimeout(rewindTimer);
      rewindTimer = window.setTimeout(() => {
        rewindTimer = null;
        dock.classList.remove("is-rewinding");
      }, REWIND_ANIMATION_MS);
    }
    paintedTrack = snapshot.currentId;
    paintedTravel = snapshot.travel;
    paintedPosition = positionMs;
    const fraction = durationMs > 0 ? Math.min(positionMs / durationMs, 1) : 0;
    if (resetTimer === null) setProgress(fraction);
    setTime(positionMs, durationMs);
  };

  let lastPlaying: boolean | null = null;
  let lastLikeIcon = "";

  const swap = document.createElement("span");
  swap.className = "icon-swap";
  swap.append(createIcon("play"), createIcon("pause"));
  play.replaceChildren(swap);

  const renderTransport = (): void => {
    const loading = isLoading();
    dock.classList.toggle("is-loading", loading);
    timeNowSkeleton.hidden = !loading;
    timeTotalSkeleton.hidden = !loading;
    if (loading) {
      clearTime();
      setProgress(0);
      position.textContent = "";
      timeNow.disabled = true;
      volume.disabled = true;
      for (const control of [like, previous, play, next, shuffle, repeat, seekBack, seekForward, queueToggle]) {
        control.disabled = true;
      }
      if (grab) {
        grab.hidden = true;
        grab.disabled = true;
      }
    }
    if (visibility && !visibility.visible("stack")) return;
    const snapshot = player.snapshot();
    const track = currentTrack();
    const idle = !track;
    const modesAllowed = audiobookModesAllowed(track);
    shuffle.hidden = !modesAllowed;
    repeat.hidden = !modesAllowed;
    seekBack.hidden = modesAllowed;
    seekForward.hidden = modesAllowed;
    showPercentage = !!track && getState().settings.audiobookProgressPercentage && mediaTypeOf(track, getState().settings) === "audiobook";
    percentageOnElapsed = getState().settings.audiobookPercentageOnElapsed;
    timeNow.disabled = idle || loading;

    // The handle only leads somewhere while the song has lyrics to show.
    if (grab) {
      const lyricState = getState();
      grab.hidden = loading || (lyricState.lyrics.length === 0 &&
        !(SKELETON_PREVIEW || (lyricState.lyricsLoading && track !== null)));
      grab.disabled = loading;
    }

    if (snapshot.playing !== lastPlaying) {
      lastPlaying = snapshot.playing;
      play.classList.toggle("is-playing", snapshot.playing);
      play.setAttribute("aria-label", snapshot.playing ? "Pause" : "Play");
    }

    const liked = track ? getState().likes.has(track.id) : false;
    const book = !!track && mediaTypeOf(track, getState().settings) === "audiobook";
    const icon = book ? "bookmark" : liked ? "like-filled" : "like";
    if (icon !== lastLikeIcon) {
      lastLikeIcon = icon;
      like.replaceChildren(createIcon(icon));
      like.classList.toggle("is-on", !book && liked);
      like.setAttribute("aria-label", book ? "Add bookmark" : liked ? "Remove from Liked Songs" : "Add to Liked Songs");
      if (book) like.setAttribute("aria-haspopup", "dialog");
      else like.removeAttribute("aria-haspopup");
    }

    shuffle.classList.toggle("is-on", snapshot.shuffle);
    shuffle.setAttribute("aria-pressed", String(snapshot.shuffle));

    repeat.classList.toggle("is-on", snapshot.repeat !== "off");
    repeat.setAttribute("aria-pressed", String(snapshot.repeat !== "off"));
    repeat.setAttribute("aria-label", snapshot.repeat === "off" ? "Repeat off" : "Repeat all");

    queueToggle.classList.toggle("is-on", getState().queueOpen);

    volume.disabled = idle || loading;
    if (!draggingVolume) {
      volume.value = String(snapshot.volume);
      paintVolume(snapshot.volume);
    }

    position.textContent = track && !loading
      ? `${snapshot.cursor + 1} / ${snapshot.order.length}`
      : "";

    for (const control of [like, previous, play, next, shuffle, repeat, seekBack, seekForward, queueToggle]) {
      control.toggleAttribute("disabled", idle || loading);
    }
    shuffle.disabled = idle || loading || !modesAllowed;
    repeat.disabled = idle || loading || !modesAllowed;
    seekBack.disabled = idle || loading || modesAllowed;
    seekForward.disabled = idle || loading || modesAllowed;

    if (scrubbing) setTime(paintedPosition, snapshot.durationMs);
    else paintProgress(snapshot.positionMs, snapshot.durationMs);
  };

  player.onProgress(paintProgress);
  player.onSeek(() => {
    if (resetTimer === null) return;
    stopReset();
    const snapshot = player.snapshot();
    paintProgress(snapshot.positionMs, snapshot.durationMs);
  });
  player.onChange(renderTransport);
  subscribe(renderTransport);
  visibility?.subscribe((view, visible) => {
    if (view !== "stack" || !visible) return;
    catchingUp = true;
    dock.classList.add("is-catching-up");
    renderTransport();
    void dock.offsetWidth;
    dock.classList.remove("is-catching-up");
    catchingUp = false;
  });
  renderTransport();
}

function element<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}
