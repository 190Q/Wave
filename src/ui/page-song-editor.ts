import "../styles/song-editor.css";
import { assetUrl, CutAudioPreview, prepareDirectAudio } from "../lib/audio";
import { device } from "../lib/device";
import { EditHistory } from "../lib/edit-history";
import { decodeEditorWaveform } from "../lib/editor-waveform";
import { escapeHtml } from "../lib/format";
import * as ipc from "../lib/ipc";
import { reduceMotionActive } from "../lib/motion";
import {
  editedTime, editedWaveform, formatEditTime, parseEditTime, readEditableLyrics, sourceCutRanges, sourceTime,
  validateCuts, writeEditableLyrics,
  type EditableLyric, type EditableLyrics,
} from "../lib/song-edit";
import {
  connectPreviewAudio, createCutPreviewOutput, getState, player, previewAudioPath, previewStagedAudioPath, saveEditedSong,
} from "../lib/state";
import type { AudioCut, EditorCutRecord, Track } from "../types";
import { confirmDialog } from "./popup-confirm";
import { fillIcons } from "./icons";
import { closeMenu, openMenu, type MenuItem } from "./popup-menu";
import { animateNavigation, onHorizontalSwipe } from "./modal-navigation";
import { paintMovingHighlight } from "./moving-highlight";
import { claimOverlay, isOtherOverlayShowing, listenForBackdropPress, releaseOverlay } from "./overlay-coordinator";
import { createSongEditor } from "./page-song-editor-markup";

interface EditorSnapshot {
  lyrics: EditorLyrics;
  lyricsRemoved: boolean;
  cuts: EditorCut[];
  stagedAudio: string | null;
  sourceDuration: number;
  source: string;
}

interface EditorLyric extends EditableLyric {
  id: number;
}

interface EditorLyrics extends EditableLyrics {
  lines: EditorLyric[];
}

interface EditorCut extends AudioCut {
  ranges: AudioCut[];
  lyricRanges: AudioCut[];
  withLyrics: boolean;
  removedLyrics: { line: EditorLyric; sourceMs: number }[];
}

interface EditorView {
  tab: "lyrics" | "cuts";
  position: number;
  zoom: number;
  followPlayback: boolean;
  timelineScroll: number;
  bodyScroll: number;
  lyricsScroll: number;
  cutsScroll: number;
}

let openEditor: ((id: string) => void) | null = null;

export function openSongEditor(id: string): void {
  if (!openEditor) mountSongEditor();
  openEditor?.(id);
}

function mountSongEditor(): void {
  const modal = createSongEditor();
  fillIcons(modal);
  const byId = <T extends HTMLElement = HTMLElement>(id: string): T =>
    modal.querySelector<T>(`#song-editor-${id}`)!;
  const panel = modal.querySelector<HTMLElement>(".song-editor-panel")!;
  const body = modal.querySelector<HTMLElement>(".song-editor-body")!;
  const lower = byId("lower");
  const lyricsPanel = byId("lyrics-panel");
  const lyricActions = modal.querySelector<HTMLElement>(".song-editor-lyric-actions")!;
  const cutsPanel = byId("cuts-panel");
  const tabs = modal.querySelector<HTMLElement>(".song-editor-tabs")!;
  const lyricsTab = byId<HTMLButtonElement>("tab-lyrics");
  const cutsTab = byId<HTMLButtonElement>("tab-cuts");
  const selectModeButton = byId<HTMLButtonElement>("select-mode");
  const clearSelection = byId<HTMLButtonElement>("clear-selection");
  const timingToggle = byId<HTMLButtonElement>("timing-toggle");
  const timingControls = byId("timing-controls");
  const shortcutsBackdrop = byId("shortcuts-backdrop");
  const shortcutsClose = byId<HTMLButtonElement>("shortcuts-close");
  const shortcutsContent = byId("shortcuts-content");
  const title = byId("song");
  const source = byId("source");
  const phoneSource = byId("phone-source");
  const error = byId("error");
  const save = byId<HTMLButtonElement>("save");
  const undo = byId<HTMLButtonElement>("undo");
  const redo = byId<HTMLButtonElement>("redo");
  const play = byId<HTMLButtonElement>("play");
  const playIcon = byId("play-icon");
  const playLabel = byId("play-label");
  const position = byId("position");
  const durationLabel = byId("duration");
  const viewport = byId("viewport");
  const inner = byId("timeline-inner");
  const ruler = byId("ruler");
  const waveTrack = byId("wave-track");
  const wave = byId<HTMLCanvasElement>("wave");
  const waveStatus = byId("wave-status");
  const selection = byId("selection");
  const lyricTrack = byId("lyric-track");
  const playhead = byId("playhead");
  const start = byId<HTMLInputElement>("cut-start");
  const end = byId<HTMLInputElement>("cut-end");
  const audioOnly = byId<HTMLButtonElement>("cut-audio-only");
  const audioLyrics = byId<HTMLButtonElement>("cut-audio-lyrics");
  const cutModeHint = byId("cut-mode-hint");
  const cutsList = byId("cuts");
  const lines = byId("lines");
  const linesContent = byId("lines-content");
  const previewLines = byId("preview-lines");
  const followButton = byId<HTMLButtonElement>("follow");
  const lyricFile = byId<HTMLInputElement>("lyrics-file");
  const removeLyrics = byId<HTMLButtonElement>("remove-lyrics");
  const shiftFromBack = byId<HTMLButtonElement>("shift-from-back");
  const shiftFromForward = byId<HTMLButtonElement>("shift-from-forward");
  const shiftFromBackLarge = byId<HTMLButtonElement>("shift-from-back-large");
  const shiftFromForwardLarge = byId<HTMLButtonElement>("shift-from-forward-large");
  let audio: HTMLAudioElement;
  let preview: CutAudioPreview | null = null;
  let previewReady = false;
  let previewGeneration = 0;
  let disconnectPreview: (() => void) | null = null;
  let cancelPreviewReplacement: (() => void) | null = null;
  let wantsPlayback = false;
  let playRequest = 0;
  let pendingSeek: number | null = null;

  let track: Track | null = null;
  let originalLyrics: string | null = null;
  let lyricsRemoved = false;
  let initialLyrics = "";
  let initialCuts = "";
  let lyrics: EditorLyrics = { metadata: [], lines: [] };
  let lyricSerial = 0;
  let cutWithLyrics = false;
  let cuts: EditorCut[] = [];
  let stagedAudio: string | null = null;
  let sourceDuration = 0;
  let history: EditHistory<EditorSnapshot> | null = null;
  let stages = new Set<string>();
  let waveTasks = new Map<string, Promise<number[]>>();
  let sourcePeaks: number[] = [];
  let peaks: number[] = [];
  let busy = false;
  let loaded = false;
  let confirming = false;
  let editorMenuOpen = false;
  let generation = 0;
  let waveGeneration = 0;
  let frame: number | null = null;
  let closeTimer: number | null = null;
  let pixelsPerSecond = 10;
  let timelineWidth = 0;
  let timelineDuration = 0;
  let waveStart = 0;
  let waveEnd = 0;
  let rulerSignature = "";
  let followPlayback = true;
  let followOffset = 0;
  let followTarget: number | null = null;
  let selectedLine: number | null = null;
  let selectedRange: AudioCut | null = null;
  let editorMode: "normal" | "range" = "normal";
  let rangeAnchor: number | null = null;
  let rangeFixed = false;
  let rangeEdge: "startMs" | "endMs" = "endMs";
  let activeLine: number | null = null;
  let activeRow: HTMLElement | null = null;
  let previewOrder: number[] = [];
  let previewActive = -1;
  let previewSignature = "";
  let stopAt: number | null = null;
  let timingOpen = false;
  let shortcutsFocus: HTMLElement | null = null;
  let transportDown = false;
  let transportFast = false;
  let pauseOnTransportRelease = false;
  let transportTimer: number | null = null;
  let pendingSequence: string | null = null;
  let sequenceTimer: number | null = null;
  let sequenceLine: { line: number | null; tab: "lyrics" | "cuts"; scroll: number } | null = null;
  let groupShiftScope: { kind: "line" | "all"; from: number } | null = null;
  let typedJ: { input: HTMLInputElement; time: number } | null = null;
  let selectingRange = false;
  let lyricsScroll = 0;
  let cutsScroll = 0;
  const views = new Map<string, EditorView>();

  const closeTiming = (): void => {
    const restoreFocus = timingOpen && timingControls.contains(document.activeElement);
    timingOpen = false;
    timingControls.hidden = true;
    timingToggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) timingToggle.focus({ preventScroll: true });
  };
  const closeShortcuts = (restoreFocus = true): void => {
    if (shortcutsBackdrop.hidden) return;
    clearPendingSequence();
    shortcutsBackdrop.hidden = true;
    if (restoreFocus) shortcutsFocus?.focus({ preventScroll: true });
    shortcutsFocus = null;
  };
  const openShortcuts = (): void => {
    clearPendingSequence();
    groupShiftScope = null;
    closeTiming();
    resetTransport();
    shortcutsFocus = document.activeElement as HTMLElement | null;
    shortcutsBackdrop.hidden = false;
    shortcutsContent.scrollTop = 0;
    shortcutsClose.focus({ preventScroll: true });
  };
  const positionTiming = (): void => {
    if (!timingOpen) return;
    const anchor = timingToggle.getBoundingClientRect();
    const width = timingControls.offsetWidth;
    const height = timingControls.offsetHeight;
    const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
    const below = anchor.bottom + 8;
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, anchor.top - height - 8);
    timingControls.style.left = `${left}px`;
    timingControls.style.top = `${top}px`;
  };
  const setTab = (tab: "lyrics" | "cuts", animate = false): void => {
    const changed = lower.dataset.tab !== tab;
    if (tab !== "lyrics" && timingOpen) closeTiming();
    if (changed && loaded && device() !== "desktop") {
      if (lower.dataset.tab === "lyrics") lyricsScroll = lines.scrollTop;
      else cutsScroll = cutsList.scrollTop;
    }
    lower.dataset.tab = tab;
    lyricsTab.setAttribute("aria-pressed", String(tab === "lyrics"));
    cutsTab.setAttribute("aria-pressed", String(tab === "cuts"));
    if (changed && loaded && device() !== "desktop") {
      if (tab === "lyrics") lines.scrollTop = lyricsScroll;
      else cutsList.scrollTop = cutsScroll;
    }
    if (tab === "lyrics") paintHighlight(activeRow);
    if (changed && animate && device() !== "desktop") {
      animateNavigation(tab === "lyrics" ? lyricsPanel : cutsPanel, tab === "lyrics" ? -1 : 1);
    }
  };
  const setSource = (value: string): void => {
    source.textContent = value;
    phoneSource.textContent = value;
  };
  const setSelectMode = (on: boolean): void => {
    selectingRange = on;
    selectModeButton.classList.toggle("is-on", on);
    selectModeButton.setAttribute("aria-pressed", String(on));
    viewport.classList.toggle("is-selecting", on);
    if (device() !== "desktop") {
      viewport.setAttribute("aria-label", on
        ? "Timeline. Drag the waveform to select a cut."
        : "Timeline. Swipe to scroll or tap the waveform to seek.");
    }
  };

  const clearPendingSequence = (): void => {
    if (sequenceTimer !== null) window.clearTimeout(sequenceTimer);
    sequenceTimer = null;
    pendingSequence = null;
    sequenceLine = null;
  };
  const setPendingSequence = (prefix: string, timeout = 400, onTimeout?: () => void): void => {
    clearPendingSequence();
    pendingSequence = prefix;
    sequenceTimer = window.setTimeout(() => {
      sequenceTimer = null;
      pendingSequence = null;
      sequenceLine = null;
      onTimeout?.();
    }, timeout);
  };
  const showError = (message: string): void => {
    error.textContent = message;
    error.hidden = !message;
  };
  const describe = (reason: unknown): string => reason instanceof Error ? reason.message : String(reason);
  const cutRanges = (items: EditorCut[] = cuts): AudioCut[] => items.flatMap((cut) => cut.ranges);
  // Audio-only cuts do not change the lyric timeline.
  const lyricCutRanges = (items: EditorCut[] = cuts): AudioCut[] => items.flatMap((cut) => cut.lyricRanges);
  const duration = (): number => {
    if (previewReady && preview) return Math.round(preview.durationMs);
    if (previewReady && Number.isFinite(audio.duration) && audio.duration > 0) return Math.floor(audio.duration * 1000);
    return Math.max(0, sourceDuration - cutRanges().reduce((total, cut) => total + cut.endMs - cut.startMs, 0));
  };
  const current = (): number => pendingSeek ?? Math.round(preview
    ? preview.positionMs
    : Number.isFinite(audio?.currentTime) ? audio.currentTime * 1000 : 0);
  const playing = (): boolean => preview ? preview.playing : !!audio && !audio.paused;
  const snapshot = (): EditorSnapshot => ({
    lyrics, lyricsRemoved, cuts, stagedAudio, sourceDuration, source: source.textContent ?? "",
  });
  const lyricContent = (): EditableLyrics => ({
    metadata: lyrics.metadata, lines: lyrics.lines.map(({ timeMs, text }) => ({ timeMs, text })),
  });
  const numberLyrics = (value: EditableLyrics): EditorLyrics => ({
    ...value, lines: value.lines.map((line) => ({ ...line, id: lyricSerial++ })),
  });
  const lyricsChanged = (): boolean => lyricsRemoved || JSON.stringify(lyricContent()) !== initialLyrics;
  const dirty = (): boolean => lyricsChanged() || JSON.stringify(cuts) !== initialCuts || stagedAudio !== null
    || lines.querySelector("input:invalid") !== null;
  const hasLyrics = (): boolean => lyrics.lines.length > 0 || lyrics.metadata.length > 0
    || cuts.some((cut) => cut.removedLyrics.length > 0) || (!lyricsRemoved && !!originalLyrics?.trim());
  const updateShiftFrom = (): void => {
    shiftFromBack.disabled = shiftFromForward.disabled = shiftFromBackLarge.disabled = shiftFromForwardLarge.disabled =
      busy || !loaded || !previewReady || selectedLine === null;
  };
  const updateSave = (): void => {
    save.disabled = busy || !loaded || !previewReady || !dirty();
    removeLyrics.disabled = busy || !loaded || !hasLyrics();
    undo.disabled = busy || !loaded || !previewReady || !history?.canUndo;
    redo.disabled = busy || !loaded || !previewReady || !history?.canRedo;
    body.inert = busy || !loaded || !previewReady;
    updateShiftFrom();
  };
  const record = (group: string | null = null): void => {
    history?.record(snapshot(), group);
    updateSave();
  };
  const setCutMode = (withLyrics: boolean): void => {
    cutWithLyrics = withLyrics;
    audioOnly.classList.toggle("is-on", !withLyrics);
    audioLyrics.classList.toggle("is-on", withLyrics);
    audioOnly.setAttribute("aria-pressed", String(!withLyrics));
    audioLyrics.setAttribute("aria-pressed", String(withLyrics));
    cutModeHint.textContent = withLyrics
      ? "Timed lines in the cut are removed; later lines move with the audio."
      : "Lyrics keep their times from the start.";
  };
  const resetTransport = (): void => {
    if (transportTimer !== null) window.clearTimeout(transportTimer);
    transportTimer = null;
    transportDown = false;
    pauseOnTransportRelease = false;
    if (transportFast) {
      transportFast = false;
      preview?.setPlaybackRate(1);
      if (audio) audio.playbackRate = 1;
      play.classList.remove("is-fast");
    }
  };
  const clearAudio = (): void => {
    if (!audio) return;
    resetTransport();
    stopAt = null;
    cancelPreviewReplacement?.();
    cancelPreviewReplacement = null;
    previewGeneration += 1;
    previewReady = false;
    preview?.dispose();
    preview = null;
    wantsPlayback = false;
    pendingSeek = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    disconnectPreview?.();
    disconnectPreview = null;
  };
  const discardStage = (path: string): void => {
    const task = waveTasks.get(path);
    void (task ? task.catch(() => []) : Promise.resolve([]))
      .then(() => ipc.discardEditorAudio(path)).catch(() => {});
  };
  const finishClose = (): void => {
    closeTimer = null;
    modal.hidden = true;
    releaseOverlay(dismissEditor, "ui");
  };
  const forceClose = (animate = true): void => {
    if (modal.hidden || busy) return;
    if (!animate && closeTimer !== null) {
      window.clearTimeout(closeTimer);
      closeTimer = null;
    }
    closeShortcuts(false);
    closeTiming();
    clearPendingSequence();
    groupShiftScope = null;
    editorMode = "normal";
    rangeAnchor = null;
    rangeFixed = false;
    setSelectMode(false);
    if (track && loaded && previewReady) {
      const tab = lower.dataset.tab === "cuts" ? "cuts" : "lyrics";
      if (device() === "desktop" || tab === "lyrics") lyricsScroll = lines.scrollTop;
      if (device() === "desktop" || tab === "cuts") cutsScroll = cutsList.scrollTop;
      views.set(track.id, {
        tab, position: current(), zoom: pixelsPerSecond, followPlayback,
        timelineScroll: scrollPosition(), bodyScroll: body.scrollTop, lyricsScroll, cutsScroll,
      });
    }
    clearFollowOffset();
    if (editorMenuOpen) closeMenu();
    generation += 1;
    waveGeneration += 1;
    clearAudio();
    for (const path of stages) discardStage(path);
    stages = new Set();
    stagedAudio = null;
    track = null;
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    if (!animate || reduceMotionActive()) {
      finishClose();
    } else {
      modal.classList.add("is-closed");
      closeTimer = window.setTimeout(finishClose, 300);
    }
  };
  const dismissEditor = (animate = true): boolean => {
    if (dirty() || busy) return false;
    forceClose(animate);
    return true;
  };
  const requestClose = (): void => {
    if (busy || modal.hidden || confirming) return;
    resetTransport();
    closeTiming();
    clearPendingSequence();
    groupShiftScope = null;
    if (dirty()) {
      confirming = true;
      const currentGeneration = generation;
      void confirmDialog({
        title: "Discard unsaved changes?",
        message: "Your changes to the audio and lyrics will be lost.",
        confirmLabel: "Discard",
        danger: true,
      }).then((confirmed) => {
        confirming = false;
        if (currentGeneration !== generation || modal.hidden) return;
        if (confirmed) forceClose();
      });
    } else {
      forceClose();
    }
  };

  const scrollPosition = (): number => viewport.scrollLeft + followOffset;
  const snapPixel = (value: number, ratio = window.devicePixelRatio || 1): number => Math.round(value * ratio) / ratio;
  const xAt = (ms: number): number => timelineDuration > 0 ? ms / timelineDuration * timelineWidth : 0;
  const timeAt = (clientX: number): number => {
    const x = clientX - inner.getBoundingClientRect().left;
    return Math.round(Math.min(duration(), Math.max(0, x / Math.max(1, timelineWidth) * timelineDuration)));
  };
  const clearFollowOffset = (): void => {
    const left = scrollPosition();
    const wasFollowing = followTarget !== null;
    followOffset = 0;
    followTarget = null;
    inner.style.transform = "";
    waveStatus.style.transform = "";
    viewport.scrollLeft = left;
    if (wasFollowing) playhead.style.transform = `translateX(${xAt(current())}px)`;
  };
  const setFollowOffset = (left: number): void => {
    followTarget = left;
    followOffset = snapPixel(left) - viewport.scrollLeft;
    inner.style.transform = followOffset ? `translateX(${-followOffset}px)` : "";
    waveStatus.style.transform = followOffset ? `translateX(${followOffset}px)` : "";
  };
  const setFollow = (on: boolean): void => {
    followPlayback = on;
    if (!on) clearFollowOffset();
    followButton.setAttribute("aria-pressed", String(on));
  };
  const seekTo = (ms: number, resumeFollow = false): void => {
    if (duration() <= 0) return;
    stopAt = null;
    if (resumeFollow) setFollow(true);
    const target = Math.min(duration(), Math.max(0, ms));
    if (previewReady) {
      pendingSeek = null;
      if (preview) preview.seek(target);
      else audio.currentTime = target / 1000;
    } else {
      pendingSeek = target;
    }
    followPlayhead();
    paintClock();
  };

  const paintWave = (): void => {
    const width = Math.max(1, viewport.clientWidth);
    const height = Math.max(1, waveTrack.clientHeight);
    const ratio = window.devicePixelRatio || 1;
    const unit = Math.max(1, Math.round(3 * ratio)) / ratio;
    const barWidth = Math.max(1, Math.round(2 * ratio)) / ratio;
    const margin = Math.min(width, 512);
    waveStart = Math.max(0, Math.floor((scrollPosition() - margin) / unit) * unit);
    const canvasWidth = Math.ceil(Math.max(1, Math.min(width + margin * 2, timelineWidth - waveStart)) * ratio);
    const canvasHeight = Math.round(height * ratio);
    waveEnd = waveStart + canvasWidth / ratio;
    if (wave.width !== canvasWidth) wave.width = canvasWidth;
    if (wave.height !== canvasHeight) wave.height = canvasHeight;
    wave.style.left = `${waveStart}px`;
    wave.style.width = `${canvasWidth / ratio}px`;
    const ctx = wave.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, canvasWidth / ratio, height);
    ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
    const audioWidth = xAt(duration());
    if (!peaks.length || !audioWidth) return;
    for (let index = Math.floor(waveStart / unit + 1e-9); index * unit < waveEnd && index * unit < audioWidth; index += 1) {
      const at = index * unit;
      const from = Math.floor(at / audioWidth * peaks.length);
      const to = Math.min(peaks.length, Math.max(from + 1, Math.ceil((at + unit) / audioWidth * peaks.length)));
      let peak = 0;
      for (let index = from; index < to; index += 1) peak = Math.max(peak, peaks[index] ?? 0);
      const bar = Math.max(2, Math.min(1, peak) * height * 0.9);
      ctx.fillRect(at - waveStart, (height - bar) / 2, barWidth, bar);
    }
  };

  const ensureWaveVisible = (): void => {
    const left = Math.max(0, scrollPosition());
    const right = Math.min(timelineWidth, left + viewport.clientWidth);
    const buffer = Math.min(64, viewport.clientWidth / 4);
    if ((waveStart > 0 && left < waveStart + buffer) || (waveEnd < timelineWidth && right > waveEnd - buffer)) {
      paintWave();
    }
  };

  const paintRuler = (): void => {
    const length = timelineDuration;
    if (!length || !timelineWidth) { ruler.innerHTML = ""; rulerSignature = ""; return; }
    const intervals = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
    const step = intervals.find((value) => xAt(value) >= 70) ?? 3600000;
    const left = scrollPosition();
    const first = Math.max(0, Math.floor(left / timelineWidth * length / step) * step);
    const last = Math.min(length, (left + viewport.clientWidth) / timelineWidth * length + step);
    const signature = `${timelineWidth}:${length}:${step}:${first}:${Math.floor(last / step)}`;
    if (signature === rulerSignature) return;
    rulerSignature = signature;
    let html = "";
    for (let ms = first; ms <= last; ms += step) {
      html += `<span class="song-editor-tick" style="left:${xAt(ms)}px">${formatEditTime(ms).replace(/\.\d{3}$/, "")}</span>`;
    }
    ruler.innerHTML = html;
  };

  const paintSelection = (): void => {
    clearSelection.disabled = !selectedRange;
    selection.hidden = !selectedRange;
    if (!selectedRange) return;
    selection.style.left = `${xAt(selectedRange.startMs)}px`;
    selection.style.width = `${xAt(selectedRange.endMs - selectedRange.startMs)}px`;
  };

  const syncSelection = (): void => {
    const startMs = parseEditTime(start.value);
    const endMs = parseEditTime(end.value);
    selectedRange = startMs !== null && endMs !== null && startMs < endMs && endMs <= duration()
      ? { startMs, endMs } : null;
    paintSelection();
  };

  const paintCuts = (): void => {
    cutsList.innerHTML = cuts.length ? cuts.map((cut, index) => `
      <div class="song-editor-cut">
        <span>${formatEditTime(cut.startMs)} - ${formatEditTime(cut.endMs)} when cut (${cut.withLyrics ? "audio &amp; lyrics" : "audio only"})</span>
        <button class="pill" type="button" data-remove-cut="${index}" aria-label="Restore cut ${index + 1}"><span class="btn-icon" data-icon="restore"></span>Restore</button>
      </div>`).join("") : `<p class="settings-hint">No cuts added.</p>`;
    fillIcons(cutsList);
    updateSave();
  };

  const positionPreview = (): void => {
    const index = Math.max(0, previewOrder.indexOf(previewActive));
    const line = previewLines.querySelectorAll<HTMLElement>(".song-editor-preview-line")[index];
    previewLines.style.transform = line
      ? `translateY(${-line.offsetTop - line.offsetHeight / 2}px)` : "translateY(-50%)";
  };
  const fitPreview = (): void => {
    const items = [...previewLines.querySelectorAll<HTMLElement>(".song-editor-preview-line")];
    if (!items.length || !previewLines.clientWidth) return;
    previewLines.classList.add("is-fitting-preview");
    const range = document.createRange();
    const wrapped = items.map((line) => {
      range.selectNodeContents(line);
      return range.getClientRects().length > 1;
    });
    items.forEach((line, index) => line.classList.toggle("is-wrapped", wrapped[index]));
    previewLines.classList.remove("is-fitting-preview");
    positionPreview();
  };
  const paintPreview = (): void => {
    const order = lyrics.lines.map((line, index) => ({ line, index }))
      .filter((entry): entry is { line: EditorLyric & { timeMs: number }; index: number } =>
        entry.line.timeMs !== null && !!entry.line.text.trim())
      .sort((a, b) => a.line.timeMs - b.line.timeMs);
    const signature = JSON.stringify(order.map(({ line, index }) => [index, line.text.trim()]));
    const changed = signature !== previewSignature;
    if (changed) {
      previewSignature = signature;
      previewOrder = order.map(({ index }) => index);
      previewLines.innerHTML = order.length
        ? order.map(({ line }) => `<p class="song-editor-preview-line">${escapeHtml(line.text.trim())}</p>`).join("")
        : `<p class="settings-hint">No timed lyrics to preview.</p>`;
    }
    let active = -1;
    for (const entry of order) {
      if (entry.line.timeMs > current()) break;
      active = entry.index;
    }
    if (changed || active !== previewActive) {
      previewActive = active;
      previewLines.querySelectorAll<HTMLElement>(".song-editor-preview-line").forEach((line, index) => {
        line.classList.toggle("is-active", previewOrder[index] === active);
      });
      if (changed) fitPreview();
      else positionPreview();
    }
  };

  const paintChips = (): void => {
    updateShiftFrom();
    for (const row of lines.querySelectorAll<HTMLElement>("[data-line]")) {
      const selected = Number(row.dataset.line) === selectedLine;
      row.classList.toggle("is-selected", selected);
      row.querySelector<HTMLButtonElement>("[data-lyric-select]")?.setAttribute("aria-pressed", String(selected));
    }
    const timed = lyrics.lines.map((line, index) => ({ line, index }))
      .filter((entry): entry is { line: EditorLyric & { timeMs: number }; index: number } => entry.line.timeMs !== null)
      .sort((a, b) => a.line.timeMs - b.line.timeMs);
    lyricTrack.innerHTML = timed.map(({ line, index }, at) => {
      const ms = line.timeMs;
      const next = timed[at + 1]?.line.timeMs ?? timelineDuration;
      return `<button type="button" class="song-editor-chip${index === selectedLine ? " is-selected" : ""}${index === activeLine ? " is-active" : ""}"
        data-chip="${index}" style="left:${xAt(ms)}px;width:${Math.max(32, xAt(next - ms) - 2)}px"
        title="${escapeHtml(line.text)}">${escapeHtml(line.text || "(empty)")}</button>`;
    }).join("");
    paintPreview();
  };

  const paintSelectedLine = (previous: number | null): void => {
    updateShiftFrom();
    for (const [index, selected] of [[previous, false], [selectedLine, true]] as const) {
      if (index === null) continue;
      const row = lines.querySelector<HTMLElement>(`[data-line="${index}"]`);
      row?.classList.toggle("is-selected", selected);
      row?.querySelector<HTMLButtonElement>("[data-lyric-select]")?.setAttribute("aria-pressed", String(selected));
      lyricTrack.querySelector<HTMLElement>(`[data-chip="${index}"]`)?.classList.toggle("is-selected", selected);
    }
  };

  const paintLines = (): void => {
    activeLine = null;
    activeRow = null;
    linesContent.innerHTML = lyrics.lines.length ? lyrics.lines.map((line, index) => `
      <div class="song-editor-line${index === selectedLine ? " is-selected" : ""}" data-line="${index}">
        <input data-lyric-time="${index}" aria-label="Time for line ${index + 1}; leave blank for an untimed line" placeholder="mm:ss.ms" value="${line.timeMs === null ? "" : formatEditTime(line.timeMs)}" />
        <input data-lyric-text="${index}" aria-label="Text for line ${index + 1}" value="${escapeHtml(line.text)}" />
        <button class="pill song-editor-line-toggle" type="button" data-lyric-select="${index}" aria-label="Actions for line ${index + 1}" aria-pressed="${index === selectedLine}"><span class="btn-icon" data-icon="editor-more"></span></button>
        <div class="song-editor-line-actions">
          <button class="pill" type="button" data-lyric-seek="${index}" title="Seek to this line" aria-label="Seek to line ${index + 1}"><span class="btn-icon" data-icon="play"></span>Go</button>
          <button class="pill" type="button" data-lyric-mark="${index}" title="Set to playhead" aria-label="Set line ${index + 1} to playhead"><span class="btn-icon" data-icon="editor-flag"></span>Set</button>
          <button class="pill icon-only" type="button" data-lyric-remove="${index}" title="Remove line" aria-label="Remove line ${index + 1}"><span class="btn-icon" data-icon="editor-trash"></span></button>
        </div>
      </div>`).join("") : `<p class="song-editor-empty">No lyrics yet. Import a file or add a line.</p>`;
    fillIcons(linesContent);
  };

  const paintHighlight = (row: HTMLElement | null): void => paintMovingHighlight(linesContent, row);

  const paintClock = (): void => {
    const ms = current();
    position.textContent = formatEditTime(ms);
    const total = formatEditTime(duration());
    const label = playing() ? "Pause" : "Play";
    if (durationLabel.textContent !== total) durationLabel.textContent = total;
    if (playLabel.textContent !== label) {
      playLabel.textContent = label;
      playIcon.dataset.icon = playing() ? "pause" : "play";
      fillIcons(play);
      play.setAttribute("aria-label", label);
    }
    const x = xAt(ms);
    const playheadX = followTarget === null ? x : scrollPosition() + snapPixel(x - followTarget);
    playhead.style.transform = `translateX(${playheadX}px)`;
    let active = -1;
    let latest = -1;
    lyrics.lines.forEach((line, index) => {
      if (line.timeMs !== null && line.timeMs <= ms && line.timeMs >= latest) {
        active = index;
        latest = line.timeMs;
      }
    });
    if (active !== activeLine) {
      activeLine = active;
      activeRow = null;
      for (const row of lines.querySelectorAll<HTMLElement>("[data-line]")) {
        const on = Number(row.dataset.line) === active;
        row.classList.toggle("is-active", on);
        if (on) activeRow = row;
      }
      for (const chip of lyricTrack.querySelectorAll<HTMLElement>("[data-chip]")) {
        chip.classList.toggle("is-active", Number(chip.dataset.chip) === active);
      }
      paintHighlight(activeRow);
      paintPreview();
      if (activeRow) {
        const bounds = lines.getBoundingClientRect();
        const row = activeRow.getBoundingClientRect();
        const scale = bounds.height / (parseFloat(getComputedStyle(lines).height) || 1) || 1;
        const offset = row.top < bounds.top ? row.top - bounds.top
          : row.bottom > bounds.bottom ? row.bottom - bounds.bottom : 0;
        lines.scrollTo({
          top: lines.scrollTop + offset / scale,
          behavior: reduceMotionActive() ? "instant" : "smooth",
        });
      } else {
        lines.scrollTo({ top: lines.scrollTop, behavior: "instant" });
      }
    }
  };

  const paintTimeline = (): void => {
    const lastLyric = lyrics.lines.reduce((last, line) => Math.max(last, line.timeMs ?? -1), -1);
    timelineDuration = Math.max(duration(), lastLyric >= duration() ? lastLyric + 3200 : lastLyric);
    timelineWidth = Math.max(viewport.clientWidth, Math.min(2_000_000, timelineDuration / 1000 * pixelsPerSecond));
    inner.style.width = `${timelineWidth}px`;
    if (followTarget !== null) setFollowOffset(Math.max(0, Math.min(followTarget, timelineWidth - viewport.clientWidth)));
    paintRuler();
    paintWave();
    paintCuts();
    paintSelection();
    paintChips();
    paintClock();
  };

  const loadWave = (song: Track, staged: string | null): void => {
    const request = ++waveGeneration;
    const key = staged ?? song.path;
    sourcePeaks = [];
    peaks = [];
    waveStatus.textContent = "Loading waveform...";
    let task = waveTasks.get(key);
    if (!task) {
      task = device() === "android"
        ? decodeEditorWaveform(staged ? previewStagedAudioPath(staged) : previewAudioPath(song))
        : ipc.editorWaveform(song.id, staged);
      waveTasks.set(key, task);
    }
    void task.then((result) => {
      if (request !== waveGeneration) return;
      sourcePeaks = result;
      peaks = editedWaveform(sourcePeaks, sourceDuration, cutRanges());
      waveStatus.textContent = "";
      paintWave();
    }).catch((reason: unknown) => {
      if (request !== waveGeneration) return;
      waveStatus.textContent = `Waveform unavailable: ${describe(reason)}`;
      waveTasks.delete(key);
      paintWave();
    });
  };

  const playAudio = (): void => {
    const instance = preview;
    const element = audio;
    if (!previewReady) return;
    const request = ++playRequest;
    wantsPlayback = true;
    void (instance ? instance.play() : element.play()).then(() => {
      if (audio !== element || preview !== instance) return;
      if (frame === null) frame = requestAnimationFrame(tick);
      paintClock();
    }).catch((reason: unknown) => {
      if (audio === element && preview === instance && request === playRequest && wantsPlayback) {
        wantsPlayback = false;
        showError(describe(reason));
        paintClock();
      }
    });
  };

  const createAudio = (withCuts: boolean, cors: boolean, replacement?: HTMLAudioElement): void => {
    clearAudio();
    const element = replacement ?? new Audio();
    audio = element;
    element.preload = "auto";
    if (!replacement) element.crossOrigin = cors ? "anonymous" : null;
    disconnectPreview = connectPreviewAudio(element, track!.id, () => stagedAudio === null, (wanted) => {
      if (!wanted) {
        cancelPreviewReplacement?.();
        cancelPreviewReplacement = null;
        return;
      }
      if (withCuts || !previewReady || cancelPreviewReplacement || audio !== element) return;
      cancelPreviewReplacement = prepareDirectAudio(element, () => current() / 1000, () => audio === element,
        (next) => {
          cancelPreviewReplacement = null;
          const wasPlaying = wantsPlayback;
          createAudio(false, cors, next);
          previewReady = true;
          wantsPlayback = wasPlaying;
          if (!next.paused && frame === null) frame = requestAnimationFrame(tick);
          paintClock();
        },
        () => { cancelPreviewReplacement = null; },
      );
    });
    const ended = (): void => {
      if (audio !== element) return;
      wantsPlayback = false;
      resetTransport();
      paintClock();
    };
    if (withCuts) {
      preview = new CutAudioPreview(element, {
        onEnded: ended,
        onError: (reason) => {
          if (audio === element) showError(describe(reason));
        },
      }, createCutPreviewOutput(element));
    } else {
      element.addEventListener("timeupdate", () => {
        if (audio !== element) return;
        paintClock();
      });
      element.addEventListener("ended", ended);
    }
  };

  const updateAudio = async (positionMs = 0, resume = false, ranges = cutRanges(), cors = true): Promise<boolean> => {
    if (!track) return false;
    try {
      createAudio(ranges.length > 0, cors);
    } catch (reason: unknown) {
      showError(`Could not preview the audio: ${describe(reason)}`);
      updateSave();
      return false;
    }
    const instance = preview;
    const element = audio;
    const request = previewGeneration;
    pendingSeek = positionMs;
    const path = stagedAudio ? previewStagedAudioPath(stagedAudio) : previewAudioPath(track);
    loadWave(track, stagedAudio);
    paintTimeline();
    updateSave();
    try {
      if (instance) {
        await instance.load(path, ranges);
      } else {
        await new Promise<void>((resolve, reject) => {
          element.addEventListener("loadedmetadata", () => resolve(), { once: true });
          element.addEventListener("error", () => reject(new Error("This audio could not be previewed on this device.")), { once: true });
          element.src = assetUrl(path);
          element.load();
        });
      }
      if (request !== previewGeneration || audio !== element || preview !== instance) return false;
      sourceDuration = instance
        ? Math.round(instance.durationMs + ranges.reduce((total, cut) => total + cut.endMs - cut.startMs, 0))
        : Number.isFinite(element.duration) ? Math.floor(element.duration * 1000) : sourceDuration;
      previewReady = true;
      const position = Math.min(duration(), pendingSeek ?? positionMs);
      if (instance) instance.seek(position);
      else element.currentTime = position / 1000;
      pendingSeek = null;
      peaks = editedWaveform(sourcePeaks, sourceDuration, ranges);
      if (!selectedRange) end.value = formatEditTime(duration());
      paintTimeline();
      updateSave();
      if (resume) playAudio();
      return true;
    } catch (reason: unknown) {
      if (request !== previewGeneration || audio !== element || preview !== instance) return false;
      if (!instance && cors) {
        const ready = await updateAudio(positionMs, resume, ranges, false);
        if (ready) showError("The equaliser cannot read this audio, so it is unavailable for this preview.");
        return ready;
      }
      showError(`Could not preview the audio: ${describe(reason)}`);
      updateSave();
      return false;
    }
  };

  const restore = (value: EditorSnapshot | null): void => {
    if (!value) return;
    resetTransport();
    clearPendingSequence();
    groupShiftScope = null;
    exitRangeMode(true);
    stopAt = null;
    const sameSource = stagedAudio === value.stagedAudio;
    const position = sameSource ? editedTime(sourceTime(current(), cutRanges()), cutRanges(value.cuts)) : 0;
    const wasPlaying = wantsPlayback || playing();
    if (preview) preview.pause();
    else audio.pause();
    lyrics = value.lyrics;
    lyricsRemoved = value.lyricsRemoved;
    cuts = value.cuts;
    stagedAudio = value.stagedAudio;
    sourceDuration = value.sourceDuration;
    setSource(value.source);
    selectedLine = null;
    selectedRange = null;
    showError("");
    paintLines();
    if (!sameSource || (!preview && cutRanges().length > 0)) {
      void updateAudio(position, sameSource && wasPlaying);
    } else {
      preview?.setCuts(cutRanges());
      if (preview) preview.seek(position);
      else audio.currentTime = position / 1000;
      peaks = editedWaveform(sourcePeaks, sourceDuration, cutRanges());
      paintTimeline();
      if (wasPlaying) playAudio();
    }
    updateSave();
  };

  const followPlayhead = (): void => {
    if (!followPlayback) return;
    const x = xAt(current());
    const shown = scrollPosition();
    const left = followTarget ?? shown;
    const anchor = viewport.clientWidth / 2;
    if (x > left + anchor || x < shown || x > shown + viewport.clientWidth) {
      const target = Math.max(0, Math.min(timelineWidth - viewport.clientWidth, x - anchor));
      setFollowOffset(target);
      ensureWaveVisible();
      paintRuler();
    }
  };
  const tick = (): void => {
    frame = null;
    if (playing() && stopAt !== null && current() >= stopAt) {
      const endMs = stopAt;
      stopAt = null;
      wantsPlayback = false;
      resetTransport();
      if (preview) {
        preview.pause();
        preview.seek(endMs);
      } else {
        audio.pause();
        audio.currentTime = endMs / 1000;
      }
      paintClock();
    }
    if (playing()) {
      followPlayhead();
      paintClock();
      frame = requestAnimationFrame(tick);
    }
  };
  const togglePlay = (): void => {
    resetTransport();
    stopAt = null;
    if (!playing() && !wantsPlayback) {
      player.pause();
      player.finishTransitions();
      if (current() >= duration()) seekTo(0);
      playAudio();
    } else {
      wantsPlayback = false;
      if (preview) preview.pause();
      else audio.pause();
      paintClock();
    }
  };

  openEditor = (id) => {
    const next = getState().tracksById.get(id);
    if (!next || busy) return;
    if (!modal.hidden && dirty()) { requestClose(); return; }
    const replacingEditor = !modal.hidden || closeTimer !== null;
    if (claimOverlay(dismissEditor, "ui", replacingEditor) === "blocked") return;
    if (closeTimer !== null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    const currentGeneration = ++generation;
    const view = views.get(id);
    track = next;
    lyrics = { metadata: [], lines: [] };
    initialLyrics = JSON.stringify(lyricContent());
    originalLyrics = null;
    lyricsRemoved = false;
    cuts = [];
    initialCuts = JSON.stringify(cuts);
    stagedAudio = null;
    sourceDuration = next.sourceDurationMs ?? next.durationMs;
    history = null;
    stages = new Set();
    waveTasks = new Map();
    selectedLine = null;
    selectedRange = null;
    editorMode = "normal";
    rangeAnchor = null;
    rangeFixed = false;
    rangeEdge = "endMs";
    groupShiftScope = null;
    clearPendingSequence();
    typedJ = null;
    stopAt = null;
    previewSignature = "";
    loaded = false;
    setCutMode(false);
    setTab(view?.tab ?? "lyrics");
    lyricsScroll = view?.lyricsScroll ?? 0;
    cutsScroll = view?.cutsScroll ?? 0;
    setSelectMode(false);
    closeTiming();
    pixelsPerSecond = view?.zoom ?? 10;
    setFollow(view?.followPlayback ?? true);
    showError("");
    title.textContent = [next.title, next.artist].filter(Boolean).join(" - ");
    setSource("Library audio");
    start.value = "00:00.000";
    end.value = formatEditTime(next.durationMs);
    lyricFile.value = "";
    player.pause();
    player.finishTransitions();
    modal.hidden = false;
    modal.classList.add("is-closed");
    void panel.offsetWidth;
    modal.classList.remove("is-closed");
    viewport.scrollLeft = 0;
    paintLines();
    updateSave();
    byId<HTMLButtonElement>("close").focus();
    void Promise.all([ipc.loadLyrics(id), ipc.loadEditorCuts(id)]).then(([raw, saved]) => {
      if (currentGeneration !== generation) return;
      originalLyrics = raw;
      lyrics = numberLyrics(readEditableLyrics(raw ?? ""));
      if (saved.record) {
        const ids = saved.record.savedLyricIds;
        const matching = saved.lyricsMatch && ids.length === lyrics.lines.length;
        cuts = saved.record.cuts.map((cut) => matching ? cut : {
          ...cut, withLyrics: false, lyricRanges: [], removedLyrics: [],
        });
        if (matching) {
          lyrics.lines.forEach((line, index) => { line.id = ids[index]; });
          for (const id of ids) lyricSerial = Math.max(lyricSerial, id + 1);
          for (const cut of cuts) {
            for (const removed of cut.removedLyrics) lyricSerial = Math.max(lyricSerial, removed.line.id + 1);
          }
        } else if (saved.record.cuts.some((cut) => cut.withLyrics)) {
          showError("The lyrics have changed since these cuts were saved, so their removed lines cannot be restored.");
        }
      }
      initialLyrics = JSON.stringify(lyricContent());
      initialCuts = JSON.stringify(cuts);
      history = new EditHistory(snapshot());
      loaded = true;
      paintLines();
      void updateAudio(view?.position ?? 0).then(() => {
        if (!view || currentGeneration !== generation || modal.hidden) return;
        viewport.scrollLeft = view.timelineScroll;
        body.scrollTop = view.bodyScroll;
        if (device() === "desktop" || view.tab === "lyrics") {
          lines.scrollTo({ top: lyricsScroll, behavior: "instant" });
        }
        if (device() === "desktop" || view.tab === "cuts") cutsList.scrollTop = cutsScroll;
      });
      updateSave();
    }).catch((reason: unknown) => {
      if (currentGeneration !== generation) return;
      showError(`Could not load the song editor: ${describe(reason)}`);
    });
  };

  byId("close").addEventListener("click", requestClose);
  shortcutsClose.addEventListener("click", () => closeShortcuts());
  listenForBackdropPress(shortcutsBackdrop, () => closeShortcuts());
  lyricsTab.addEventListener("click", () => setTab("lyrics", true));
  cutsTab.addEventListener("click", () => setTab("cuts", true));
  const swipeTab = (direction: "left" | "right"): void => {
    if (direction === "left" && lower.dataset.tab === "lyrics") setTab("cuts", true);
    if (direction === "right" && lower.dataset.tab === "cuts") setTab("lyrics", true);
  };
  const canSwipeTabs = (): boolean =>
    device() !== "desktop" && !modal.hidden && !body.inert && !confirming && !isOtherOverlayShowing(dismissEditor);
  onHorizontalSwipe(lower, swipeTab, canSwipeTabs);
  onHorizontalSwipe(tabs, swipeTab, canSwipeTabs);
  selectModeButton.addEventListener("click", () => setSelectMode(!selectingRange));
  timingToggle.addEventListener("click", () => {
    if (document.activeElement instanceof HTMLInputElement && lines.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    if (timingOpen) {
      closeTiming();
    } else {
      timingOpen = true;
      timingControls.hidden = false;
      timingToggle.setAttribute("aria-expanded", "true");
      positionTiming();
    }
  });
  clearSelection.addEventListener("click", () => {
    selectedRange = null;
    rangeAnchor = null;
    rangeFixed = false;
    paintSelection();
  });
  undo.addEventListener("click", () => restore(history?.undo() ?? null));
  redo.addEventListener("click", () => restore(history?.redo() ?? null));
  modal.addEventListener("pointerdown", (event) => {
    clearPendingSequence();
    if (!shortcutsBackdrop.hidden) return;
    const target = event.target as Element;
    if (timingOpen && !timingControls.contains(target) && !timingToggle.contains(target)) closeTiming();
    if (selectedLine === null) return;
    if (target.closest("#song-editor-close, [data-shift-from]")) return;
    if (device() !== "desktop" && target.closest(`[data-line="${selectedLine}"] button`)) return;
    const input = target.closest<HTMLInputElement>("[data-lyric-time], [data-lyric-text]");
    if ((input?.dataset.lyricTime ?? input?.dataset.lyricText) === String(selectedLine)) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement && lines.contains(active)) active.blur();
    if (target.closest("[data-chip]")) return;
    selectedLine = null;
    paintChips();
  }, true);
  const selectLine = (index: number): void => {
    if (!lyrics.lines.length) return;
    const previous = selectedLine;
    selectedLine = Math.max(0, Math.min(index, lyrics.lines.length - 1));
    setTab("lyrics");
    history?.endGroup();
    paintSelectedLine(previous);
    lines.querySelector<HTMLElement>(`[data-line="${selectedLine}"]`)?.scrollIntoView?.({ block: "nearest" });
    lyricsPanel.focus({ preventScroll: true });
  };
  const stepLine = (step: number): void => {
    selectLine(selectedLine === null ? (activeLine !== null && activeLine >= 0 ? activeLine : 0) : selectedLine + step);
  };
  const ensureSelectedLine = (): number | null => {
    if (selectedLine === null) stepLine(0);
    return selectedLine;
  };
  const canRepaintLines = (): boolean => {
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (!invalid) return true;
    setTab("lyrics");
    invalid.reportValidity();
    return false;
  };
  const focusLine = (kind: "text" | "time", cursor: "start" | "end" | "select" = "select"): void => {
    ensureSelectedLine();
    const input = lines.querySelector<HTMLInputElement>(`[data-lyric-${kind}="${selectedLine}"]`);
    input?.focus();
    if (input && cursor === "start") input.setSelectionRange?.(0, 0);
    else if (input && cursor === "end") input.setSelectionRange?.(input.value.length, input.value.length);
    else input?.select?.();
  };
  const editLineText = (cursor: "start" | "end"): void => {
    groupShiftScope = null;
    if (ensureSelectedLine() === null) return;
    focusLine("text", cursor);
  };
  const replaceLineText = (): void => {
    groupShiftScope = null;
    const index = ensureSelectedLine();
    if (index === null || !canRepaintLines()) return;
    const line = lyrics.lines[index];
    line.text = "";
    record(`text-${index}`);
    paintLines();
    paintTimeline();
    focusLine("text", "start");
  };
  const deleteSelectedLine = (): void => {
    const index = selectedLine;
    if (index === null || !canRepaintLines()) return;
    lyrics.lines.splice(index, 1);
    selectedLine = lyrics.lines.length ? Math.min(index, lyrics.lines.length - 1) : null;
    updateLines();
  };
  const unsetSelectedLineTime = (): void => {
    const index = selectedLine;
    if (index === null || !canRepaintLines()) return;
    lyrics.lines[index].timeMs = null;
    updateLines();
  };
  const updateLines = (group: string | null = null): void => {
    record(group);
    paintLines();
    paintTimeline();
    if (selectedLine !== null) selectLine(selectedLine);
  };
  const nudgeLine = (amount: number): void => {
    const line = selectedLine === null ? null : lyrics.lines[selectedLine];
    if (!line || line.timeMs === null || lines.querySelector("input:invalid")) return;
    line.timeMs = Math.max(0, line.timeMs + amount);
    updateLines(`nudge-${line.id}`);
  };
  const stampLine = (advance: boolean): void => {
    if (lines.querySelector("input:invalid")) return;
    const index = ensureSelectedLine();
    if (index === null) return;
    lyrics.lines[index].timeMs = current();
    if (advance) selectedLine = Math.min(index + 1, lyrics.lines.length - 1);
    updateLines();
  };
  const playFrom = (ms: number, endMs: number | null = null): void => {
    player.pause();
    player.finishTransitions();
    seekTo(ms);
    stopAt = endMs;
    playAudio();
  };
  const setRange = (range: AudioCut): void => {
    selectedRange = range;
    start.value = formatEditTime(range.startMs);
    end.value = formatEditTime(range.endMs);
    paintSelection();
  };
  const enterRangeMode = (startAtPlayhead: boolean): void => {
    groupShiftScope = null;
    editorMode = "range";
    setSelectMode(true);
    if (startAtPlayhead) {
      rangeAnchor = current();
      rangeFixed = false;
      rangeEdge = "endMs";
      setRange({ startMs: rangeAnchor, endMs: rangeAnchor });
    } else {
      rangeAnchor = null;
      rangeFixed = !!selectedRange;
      rangeEdge = "endMs";
    }
  };
  const exitRangeMode = (cancelRange: boolean): void => {
    editorMode = "normal";
    rangeAnchor = null;
    rangeFixed = false;
    rangeEdge = "endMs";
    setSelectMode(false);
    if (cancelRange) selectedRange = null;
    paintSelection();
  };
  const seekInRange = (ms: number): void => {
    seekTo(ms);
    if (rangeAnchor === null || rangeFixed) return;
    const at = current();
    rangeEdge = at < rangeAnchor ? "startMs" : "endMs";
    setRange({ startMs: Math.min(rangeAnchor, at), endMs: Math.max(rangeAnchor, at) });
  };
  const nudgeActiveRange = (amount: number): void => {
    if (!selectedRange) {
      if (rangeAnchor !== null && !rangeFixed) seekInRange(current() + amount);
      return;
    }
    if (rangeAnchor !== null && !rangeFixed) {
      seekInRange(current() + amount);
      return;
    }
    const range = { ...selectedRange };
    const next = Math.min(duration(), Math.max(0, range[rangeEdge] + amount));
    if ((rangeEdge === "startMs" && next >= range.endMs) || (rangeEdge === "endMs" && next <= range.startMs)) return;
    range[rangeEdge] = next;
    setRange(range);
    seekTo(next);
  };
  const switchRangeEdge = (): void => {
    if (!rangeFixed || !selectedRange) return;
    rangeEdge = rangeEdge === "startMs" ? "endMs" : "startMs";
    seekTo(selectedRange[rangeEdge]);
  };
  const saveChanges = (closeAfterSave: boolean, focusTarget: HTMLElement | null): void => {
    if (!track || busy || !loaded || !previewReady || !dirty()) return;
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) { setTab("lyrics"); invalid.reportValidity(); return; }
    const song = track;
    const stage = stagedAudio;
    const raw = lyricsChanged()
      ? lyrics.lines.length || lyrics.metadata.length ? writeEditableLyrics(lyrics) : ""
      : null;
    const editorCuts: EditorCutRecord = {
      version: 1, sourceHash: "", cuts, savedLyricIds: lyrics.lines.map((line) => line.id), lyricsSnapshot: null,
    };
    const position = current();
    const resume = wantsPlayback || playing();
    const active = closeAfterSave ? null : focusTarget ?? document.activeElement as HTMLElement | null;
    const input = active instanceof HTMLInputElement ? active : null;
    const selectionStart = input?.selectionStart ?? null;
    const selectionEnd = input?.selectionEnd ?? null;
    const selectionDirection = input?.selectionDirection ?? "none";
    clearPendingSequence();
    groupShiftScope = null;
    typedJ = null;
    if (closeAfterSave) clearAudio();
    busy = true;
    updateSave();
    showError("");
    save.textContent = "Saving...";
    save.setAttribute("aria-busy", "true");
    void saveEditedSong(song.id, song.path, originalLyrics, raw, stage, [], editorCuts)
      .then(async () => {
        if (closeAfterSave) {
          busy = false;
          forceClose();
          return;
        }
        track = getState().tracksById.get(song.id) ?? song;
        originalLyrics = raw ?? originalLyrics;
        lyricsRemoved = false;
        initialLyrics = JSON.stringify(lyricContent());
        initialCuts = JSON.stringify(cuts);
        if (stage !== null) {
          stages.delete(stage);
          stagedAudio = null;
          sourceDuration = track.sourceDurationMs ?? track.durationMs;
          setSource("Library audio");
        }
        history = new EditHistory(snapshot());
        if (stage !== null) await updateAudio(position, resume);
      }).catch((reason: unknown) => {
        showError(describe(reason));
        if (closeAfterSave) void updateAudio(position, resume);
      }).finally(() => {
        busy = false;
        save.textContent = "Save changes";
        save.setAttribute("aria-busy", "false");
        if (!closeAfterSave && !modal.hidden && active) {
          active.focus({ preventScroll: true });
          if (input && selectionStart !== null && selectionEnd !== null) {
            input.setSelectionRange?.(selectionStart, selectionEnd, selectionDirection);
          }
        }
        updateSave();
      });
  };

  window.addEventListener("keydown", (event) => {
    if (modal.hidden || confirming || document.documentElement.classList.contains("is-mini-player")) return;
    const consume = (): void => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
    };
    const target = event.target as HTMLElement | null;
    const textInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || target instanceof HTMLSelectElement || target?.isContentEditable === true;
    if (event.isComposing) return;
    if (editorMenuOpen) {
      if (textInput) return;
      if (!["Escape", "ArrowUp", "ArrowDown", "Enter", "Tab"].includes(event.key)) event.stopImmediatePropagation?.();
      return;
    }
    if (isOtherOverlayShowing(dismissEditor)) return;
    const shortcutListKey = event.code === "Backquote" && event.shiftKey
      && !event.ctrlKey && !event.altKey && !event.metaKey;
    if (!shortcutsBackdrop.hidden) {
      const helpPrefix = pendingSequence;
      const plainKey = !event.ctrlKey && !event.altKey && !event.metaKey;
      if (helpPrefix === "help-g" && plainKey && !event.shiftKey && !event.repeat && event.key === "g") {
        consume();
        clearPendingSequence();
        shortcutsContent.scrollTop = 0;
        return;
      }
      clearPendingSequence();
      if (event.key === "Escape" || shortcutListKey) {
        consume();
        if (!event.repeat) closeShortcuts();
      } else if (event.key === "Tab") {
        consume();
        (document.activeElement === shortcutsClose ? shortcutsContent : shortcutsClose).focus();
      } else if (plainKey && !event.shiftKey && !event.repeat
        && (event.key === "j" || event.key === "k")) {
        consume();
        shortcutsContent.scrollTop += event.key === "j" ? 48 : -48;
      } else if (plainKey && event.key === "G") {
        consume();
        shortcutsContent.scrollTop = Number(shortcutsContent.scrollHeight) || 0;
      } else if (plainKey && !event.shiftKey && !event.repeat && event.key === "g") {
        consume();
        setPendingSequence("help-g", 400, () => { shortcutsContent.scrollTop = 0; });
      } else {
        event.stopImmediatePropagation?.();
      }
      return;
    }
    if (shortcutListKey && !textInput) {
      consume();
      clearPendingSequence();
      groupShiftScope = null;
      if (!event.repeat) openShortcuts();
      return;
    }
    const lyricInput = target instanceof HTMLInputElement && target.closest(".song-editor-lines");
    const key = event.key.toLowerCase();
    const comma = event.code === "Comma" || event.key === "," || event.key === "<";
    const period = event.code === "Period" || event.key === "." || event.key === ">";
    const command = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (command && !event.shiftKey && key === "s") {
      consume();
      if (!event.repeat) saveChanges(false, target);
      return;
    }
    if (command && key === "z" && (!textInput || lyricInput)) {
      consume();
      clearPendingSequence();
      groupShiftScope = null;
      typedJ = null;
      if (busy || !loaded || !previewReady) return;
      if (!event.shiftKey && lyricInput && target instanceof HTMLInputElement && !target.validity.valid) {
        const line = lyrics.lines[Number(target.dataset.lyricTime)];
        target.value = line?.timeMs === null || line?.timeMs === undefined ? "" : formatEditTime(line.timeMs);
        target.setCustomValidity("");
        history?.endGroup();
        updateSave();
        return;
      }
      const selector = lyricInput && target instanceof HTMLInputElement
        ? target.dataset.lyricText !== undefined ? `[data-lyric-text="${target.dataset.lyricText}"]`
          : `[data-lyric-time="${target.dataset.lyricTime}"]`
        : null;
      const caret = target instanceof HTMLInputElement ? target.selectionStart : null;
      restore(event.shiftKey ? history?.redo() ?? null : history?.undo() ?? null);
      if (selector) {
        const input = lines.querySelector<HTMLInputElement>(selector);
        input?.focus();
        if (input && caret !== null) {
          const position = Math.min(caret, input.value.length);
          input.setSelectionRange(position, position);
        }
      }
      return;
    }
    if (textInput) {
      clearPendingSequence();
      groupShiftScope = null;
      if (event.key === "Escape") {
        consume();
        if (event.repeat) return;
        typedJ = null;
        target?.blur();
        editorMode = "normal";
        return;
      }
      if (lyricInput && target instanceof HTMLInputElement && !event.ctrlKey && !event.altKey && !event.metaKey) {
        const startAt = target.selectionStart ?? 0;
        const endAt = target.selectionEnd ?? startAt;
        if (key === "k" && typedJ?.input === target && Date.now() - typedJ.time <= 250
          && startAt === endAt && startAt > 0 && target.value.slice(0, startAt).endsWith("j")) {
          consume();
          target.setRangeText("", startAt - 1, startAt, "end");
          target.dispatchEvent(new Event("input", { bubbles: true }));
          target.blur();
          typedJ = null;
          editorMode = "normal";
          return;
        }
        typedJ = key === "j" && !event.repeat ? { input: target, time: Date.now() } : null;
        if (event.key === "Enter") {
          consume();
          if (!target.validity.valid) { target.reportValidity(); return; }
          selectedLine = Number(target.dataset.lyricTime ?? target.dataset.lyricText);
          const next = selectedLine + (event.shiftKey ? -1 : 1);
          stepLine(next - selectedLine);
          focusLine("text", "end");
          return;
        }
      }
      event.stopImmediatePropagation?.();
      return;
    }
    typedJ = null;
    if (event.key === "Escape") {
      consume();
      if (event.repeat) return;
      clearPendingSequence();
      groupShiftScope = null;
      if (timingOpen) closeTiming();
      else if (editorMode === "range") exitRangeMode(true);
      else if (selectedRange) { selectedRange = null; paintSelection(); }
      else requestClose();
      return;
    }
    if (busy || !loaded || !previewReady) { event.stopImmediatePropagation?.(); return; }
    if (event.ctrlKey || event.altKey || event.metaKey) { consume(); return; }
    if (groupShiftScope && (comma || period)) {
      consume();
      shift((comma ? -1 : 1) * (event.shiftKey ? 1000 : 100), groupShiftScope.from);
      return;
    }
    if (groupShiftScope) groupShiftScope = null;

    if (pendingSequence) {
      const prefix = pendingSequence;
      const previousLine = sequenceLine;
      clearPendingSequence();
      if (event.repeat && !(prefix === "normal-j" && key === "j")) { consume(); return; }
      if (prefix === "space") {
        consume();
        if (event.shiftKey && !comma && !period && event.code !== "Slash") return;
        if (comma || period) {
          shift((comma ? -1 : 1) * (event.shiftKey ? 1000 : 100));
          groupShiftScope = { kind: "all", from: 0 };
        } else if (!event.shiftKey && key === "w") saveChanges(false, null);
        else if (!event.shiftKey && key === "q") requestClose();
        else if (!event.shiftKey && key === "o") byId("import-lyrics").click();
        else if (!event.shiftKey && key === "a") byId("import-audio").click();
        else if (!event.shiftKey && key === "s") byId("sort-lines").click();
        else if (!event.shiftKey && key === "r") removeCut(cuts.length - 1);
        else if (!event.shiftKey && key === "l") { setTab("lyrics", true); lyricsPanel.focus(); }
        else if (!event.shiftKey && key === "c") { setTab("cuts", true); cutsPanel.focus(); }
        else if (event.key === "/" || event.code === "Slash") openShortcuts();
        return;
      }
      if (prefix === "normal-g") {
        if (!event.shiftKey && key === "g") { consume(); selectLine(0); return; }
        if (!event.shiftKey && key === "p") { consume(); if (activeLine !== null && activeLine >= 0) selectLine(activeLine); return; }
        if (!event.shiftKey && key === "h") { consume(); seekTo(0); return; }
        if (!event.shiftKey && key === "l") { consume(); seekTo(duration()); return; }
        if (comma || period) {
          consume();
          const from = ensureSelectedLine() ?? 0;
          shift((comma ? -1 : 1) * (event.shiftKey ? 1000 : 100), from);
          groupShiftScope = { kind: "line", from };
          return;
        }
      } else if (prefix === "normal-d" && !event.shiftKey) {
        if (key === "d") { consume(); deleteSelectedLine(); return; }
        if (key === "t") { consume(); unsetSelectedLineTime(); return; }
      } else if (prefix === "normal-z" && !event.shiftKey) {
        if (key === "i") { consume(); zoom(2); return; }
        if (key === "o") { consume(); zoom(0.5); return; }
        if (key === "f") { consume(); zoom(1, true); return; }
        if (key === "z") {
          consume();
          followButton.click();
          return;
        }
      } else if (prefix === "normal-j") {
        if (key === "w" && !event.shiftKey && previousLine) {
          consume();
          const previous = selectedLine;
          selectedLine = previousLine.line;
          paintSelectedLine(previous);
          setTab(previousLine.tab);
          lines.scrollTo({ top: previousLine.scroll, behavior: "instant" });
          enterRangeMode(false);
          return;
        }
      } else if (prefix === "range-j") {
        if (key === "k" && !event.shiftKey) {
          consume();
          exitRangeMode(true);
          return;
        }
        if (key === "q" && !event.shiftKey) {
          consume();
          exitRangeMode(false);
          return;
        }
      }
    }

    if (event.code === "Space") {
      consume();
      if (!event.repeat) setPendingSequence("space", 1000);
      return;
    }
    if (editorMode === "normal" && !event.shiftKey && !event.repeat && key === "g") {
      consume();
      groupShiftScope = null;
      setPendingSequence("normal-g");
      return;
    }
    if (editorMode === "normal" && !event.shiftKey && !event.repeat && key === "d") {
      consume();
      groupShiftScope = null;
      setPendingSequence("normal-d");
      return;
    }
    if (editorMode === "normal" && !event.shiftKey && !event.repeat && key === "z") {
      consume();
      groupShiftScope = null;
      setPendingSequence("normal-z");
      return;
    }
    if (!event.shiftKey && key === "j") {
      consume();
      if (editorMode === "normal") {
        groupShiftScope = null;
        const previous = {
          line: selectedLine, tab: lower.dataset.tab === "cuts" ? "cuts" : "lyrics", scroll: lines.scrollTop,
        } as const;
        stepLine(1);
        if (!event.repeat) {
          setPendingSequence("normal-j");
          sequenceLine = previous;
        }
      } else if (!event.repeat) {
        setPendingSequence("range-j");
      }
      return;
    }

    if (editorMode === "range") {
      if (key === "v" && !event.shiftKey && !event.repeat) {
        consume();
        if (rangeAnchor !== null && !rangeFixed) {
          rangeFixed = true;
          rangeEdge = current() < rangeAnchor ? "startMs" : "endMs";
          rangeAnchor = null;
        } else {
          rangeAnchor = current();
          rangeFixed = false;
          rangeEdge = "endMs";
          setRange({ startMs: rangeAnchor, endMs: rangeAnchor });
        }
      } else if (key === "h" || key === "l") {
        consume();
        seekInRange(current() + (key === "h" ? -1 : 1) * (event.shiftKey ? 200 : 1000));
      } else if (!event.shiftKey && (key === "n" || key === "m")) {
        consume();
        seekInRange(current() + (key === "n" ? -10000 : 10000));
      } else if (comma || period) {
        consume();
        nudgeActiveRange((comma ? -1 : 1) * (event.shiftKey ? 500 : 100));
      } else if (!event.shiftKey && key === "o") {
        consume();
        switchRangeEdge();
      } else if (!event.shiftKey && key === "p" && selectedRange && selectedRange.startMs < selectedRange.endMs) {
        consume();
        if (!event.repeat) playFrom(selectedRange.startMs, selectedRange.endMs);
      } else if (key === "x" && selectedRange && !event.repeat) {
        consume();
        cutSelection(event.shiftKey);
      } else if (event.key === "Escape") {
        consume();
        exitRangeMode(true);
      } else {
        event.stopImmediatePropagation?.();
      }
      return;
    }

    if (key === ";" && !event.shiftKey) {
      consume();
      if (event.repeat || transportDown) return;
      transportDown = true;
      if (playing()) {
        pauseOnTransportRelease = true;
        transportTimer = window.setTimeout(() => {
          transportTimer = null;
          if (!transportDown || !playing() || modal.hidden || confirming || isOtherOverlayShowing(dismissEditor)) return;
          transportFast = true;
          pauseOnTransportRelease = false;
          if (preview) preview.setPlaybackRate(2);
          else audio.playbackRate = 2;
          play.classList.add("is-fast");
        }, 300);
      } else {
        togglePlay();
        transportDown = true;
      }
    } else if (!event.shiftKey && (key === "j" || key === "k")) {
      consume();
      stepLine(key === "j" ? 1 : -1);
    } else if (key === "h" || key === "l") {
      consume();
      seekTo(current() + (key === "h" ? -1 : 1) * (event.shiftKey ? 200 : 1000));
    } else if (!event.shiftKey && (key === "n" || key === "m")) {
      consume();
      seekTo(current() + (key === "n" ? -10000 : 10000));
    } else if (event.key === "f" || event.key === "F") {
      consume();
      if (!event.repeat) stampLine(event.key === "f");
    } else if (comma || period) {
      consume();
      nudgeLine((comma ? -1 : 1) * (event.shiftKey ? 500 : 100));
    } else if (event.key === "p" || event.key === "P") {
      consume();
      if (!event.repeat) {
        const index = ensureSelectedLine();
        const time = index === null ? null : lyrics.lines[index]?.timeMs;
        if (time !== null && time !== undefined) playFrom(time - (event.key === "P" ? 500 : 0));
      }
    } else if (!event.shiftKey && !event.repeat && key === "i") {
      consume();
      editLineText("start");
    } else if (!event.shiftKey && !event.repeat && key === "a") {
      consume();
      editLineText("end");
    } else if (!event.shiftKey && !event.repeat && key === "c") {
      consume();
      replaceLineText();
    } else if (!event.shiftKey && !event.repeat && key === "t") {
      consume();
      if (ensureSelectedLine() !== null) focusLine("time");
    } else if (event.key === "o" || event.key === "O") {
      consume();
      if (!event.repeat) addLine(event.key === "O" ? "before" : "after");
    } else if (!event.shiftKey && !event.repeat && key === "v") {
      consume();
      enterRangeMode(true);
    } else if (event.key === "U" || (!event.shiftKey && key === "u")) {
      consume();
      restore(event.key === "U" ? history?.redo() ?? null : history?.undo() ?? null);
    } else if (event.key === "G") {
      consume();
      selectLine(lyrics.lines.length - 1);
    } else if (key === "z" || key === "d" || key === "g") {
      consume();
    } else {
      event.stopImmediatePropagation?.();
    }
  }, true);

  window.addEventListener("keyup", (event) => {
    if (event.code !== "Semicolon" || !transportDown) return;
    event.preventDefault();
    const pause = pauseOnTransportRelease && playing() && !modal.hidden && !confirming && !isOtherOverlayShowing(dismissEditor);
    resetTransport();
    if (pause) togglePlay();
  }, true);
  window.addEventListener("blur", () => {
    clearPendingSequence();
    typedJ = null;
    resetTransport();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      clearPendingSequence();
      typedJ = null;
      resetTransport();
    }
  });
  play.addEventListener("click", togglePlay);
  viewport.addEventListener("scroll", () => {
    paintRuler();
    ensureWaveVisible();
  });
  viewport.addEventListener("pointerdown", (event) => {
    if (event.button === 1) setFollow(false);
    else if (event.pointerType === "touch" && followOffset) clearFollowOffset();
  }, true);
  viewport.addEventListener("pointercancel", (event) => {
    if (event.pointerType === "touch") setFollow(false);
  });
  viewport.addEventListener("wheel", (event) => {
    if (event.ctrlKey || event.shiftKey || event.deltaX !== 0) setFollow(false);
    if (event.ctrlKey) {
      event.preventDefault();
      event.stopPropagation();
      const length = timelineDuration;
      if (!length) return;
      const cursor = event.clientX - viewport.getBoundingClientRect().left;
      const anchor = (viewport.scrollLeft + cursor) / Math.max(1, timelineWidth) * length;
      const fit = viewport.clientWidth * 1000 / length;
      pixelsPerSecond = Math.max(fit, Math.min(Math.max(200, fit * 40), Math.max(pixelsPerSecond, fit) * Math.exp(-event.deltaY * 0.002)));
      paintTimeline();
      viewport.scrollLeft = xAt(anchor) - cursor;
      paintRuler();
      paintWave();
    } else if (event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      viewport.scrollLeft += event.deltaY || event.deltaX;
    }
  }, { passive: false });
  const zoom = (factor: number, fitAll = false): void => {
    if (!timelineDuration) return;
    const anchor = current();
    const position = xAt(anchor) - scrollPosition();
    const offset = position >= 0 && position <= viewport.clientWidth ? position : viewport.clientWidth / 2;
    const fit = viewport.clientWidth * 1000 / timelineDuration;
    pixelsPerSecond = fitAll ? fit : Math.max(fit, Math.min(Math.max(200, fit * 40), Math.max(pixelsPerSecond, fit) * factor));
    setFollow(false);
    paintTimeline();
    viewport.scrollLeft = fitAll ? 0 : Math.max(0, xAt(anchor) - offset);
    paintRuler();
    paintWave();
  };
  byId("zoom-in").addEventListener("click", () => zoom(2));
  byId("zoom-out").addEventListener("click", () => zoom(0.5));
  byId("zoom-fit").addEventListener("click", () => zoom(1, true));
  const fitLyricActions = (): void => {
    if (device() === "desktop") {
      lyricActions.classList.remove("is-compact");
      return;
    }
    if (!lyricActions.clientWidth) return;
    lyricActions.classList.remove("is-compact");
    lyricActions.classList.toggle("is-compact", lyricActions.scrollWidth > lyricActions.clientWidth);
  };
  followButton.addEventListener("click", () => {
    setFollow(!followPlayback);
    if (followPlayback) followPlayhead();
    paintClock();
  });
  const fitEditor = (): void => {
    if (modal.hidden || document.documentElement.classList.contains("is-mini-player")) return;
    const timelineScroll = scrollPosition();
    const lyricsScrollTop = lines.scrollTop;
    clearFollowOffset();
    paintTimeline();
    paintHighlight(activeRow);
    viewport.scrollLeft = timelineScroll;
    lines.scrollTop = lyricsScrollTop;
  };
  window.addEventListener("resize", fitEditor);
  window.addEventListener("resize", fitLyricActions);
  window.addEventListener("resize", positionTiming);
  window.addEventListener("scroll", positionTiming, true);
  window.addEventListener("wave-mini-player-restored", fitEditor);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(fitLyricActions).observe(lyricActions);
    new ResizeObserver(() => {
      if (activeRow) paintHighlight(activeRow);
    }).observe(linesContent);
    if (previewLines.parentElement) new ResizeObserver(fitPreview).observe(previewLines.parentElement);
  }
  void document.fonts?.ready.then(() => { fitPreview(); fitLyricActions(); });
  ruler.addEventListener("pointerdown", (event) => { if (event.button === 0) seekTo(timeAt(event.clientX), true); });
  waveTrack.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !duration()) return;
    if (event.pointerType === "touch" && !selectingRange) {
      const x = event.clientX;
      const scroll = viewport.scrollLeft;
      const up = (next: PointerEvent): void => {
        if (next.pointerId !== event.pointerId) return;
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        if (Math.abs(next.clientX - x) < 4 && viewport.scrollLeft === scroll) seekTo(timeAt(next.clientX), true);
      };
      const cancel = (next: PointerEvent): void => {
        if (next.pointerId !== event.pointerId) return;
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        setFollow(false);
      };
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
      return;
    }
    event.preventDefault();
    viewport.focus({ preventScroll: true });
    const anchor = timeAt(event.clientX);
    const x = event.clientX;
    let moved = false;
    const move = (next: PointerEvent): void => {
      if (next.pointerId !== event.pointerId) return;
      if (Math.abs(next.clientX - x) >= 4) moved = true;
      if (!moved) return;
      const at = timeAt(next.clientX);
      selectedRange = { startMs: Math.min(anchor, at), endMs: Math.max(anchor, at) };
      rangeAnchor = null;
      rangeFixed = true;
      rangeEdge = "endMs";
      start.value = formatEditTime(selectedRange.startMs);
      end.value = formatEditTime(selectedRange.endMs);
      paintSelection();
    };
    const up = (next: PointerEvent): void => {
      if (next.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!moved) { selectedRange = null; paintSelection(); seekTo(anchor, true); }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
  lyricTrack.addEventListener("pointerdown", (event) => {
    const chip = (event.target as HTMLElement).closest<HTMLElement>("[data-chip]");
    if (!chip || event.button !== 0 || !duration()) return;
    const index = Number(chip.dataset.chip);
    const line = lyrics.lines[index];
    if (!line || line.timeMs === null) return;
    event.preventDefault();
    const x = event.clientX;
    const at = line.timeMs;
    const scale = timelineDuration / Math.max(1, timelineWidth);
    selectedLine = index;
    paintChips();
    paintClock();
    let moved = false;
    let dragFrame: number | null = null;
    const move = (next: PointerEvent): void => {
      if (next.pointerId !== event.pointerId) return;
      if (Math.abs(next.clientX - x) >= 3) moved = true;
      if (!moved) return;
      line.timeMs = Math.round(Math.min(timelineDuration, Math.max(0, at + (next.clientX - x) * scale)));
      if (dragFrame === null) {
        dragFrame = requestAnimationFrame(() => {
          dragFrame = null;
          paintChips();
          paintClock();
        });
      }
    };
    const up = (next: PointerEvent): void => {
      if (next.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (dragFrame !== null) cancelAnimationFrame(dragFrame);
      if (moved) { paintLines(); paintChips(); record(); }
      paintClock();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });

  const setStart = (ms: number): void => { start.value = formatEditTime(ms); syncSelection(); };
  const setEnd = (ms: number): void => { end.value = formatEditTime(Math.min(ms, duration())); syncSelection(); };
  audioOnly.addEventListener("click", () => setCutMode(false));
  audioLyrics.addEventListener("click", () => setCutMode(true));
  byId("mark-start").addEventListener("click", () => setStart(current()));
  byId("mark-end").addEventListener("click", () => setEnd(current()));
  start.addEventListener("input", syncSelection);
  end.addEventListener("input", syncSelection);
  const changeCuts = (next: EditorCut[], nextLyrics: EditorLyrics = lyrics): void => {
    if (!track || busy || !loaded || !previewReady) return;
    resetTransport();
    clearPendingSequence();
    groupShiftScope = null;
    const ranges = cutRanges(next);
    if (ranges.length > 100) { showError("A song cannot have more than 100 cut ranges."); return; }
    stopAt = null;
    const oldPosition = current();
    const position = editedTime(sourceTime(oldPosition, cutRanges()), ranges);
    const wasPlaying = wantsPlayback || playing();
    wantsPlayback = false;
    if (preview) preview.pause();
    else audio.pause();
    showError("");
    const commit = (): void => {
      cuts = next;
      selectedRange = null;
      rangeAnchor = null;
      rangeFixed = false;
      rangeEdge = "endMs";
      if (editorMode === "range") exitRangeMode(false);
      if (nextLyrics !== lyrics) {
        lyrics = nextLyrics;
        selectedLine = null;
        paintLines();
      }
      peaks = editedWaveform(sourcePeaks, sourceDuration, ranges);
      record();
      paintTimeline();
      if (wasPlaying) playAudio();
    };
    if (!preview && ranges.length) {
      busy = true;
      updateSave();
      void updateAudio(position, false, ranges).then((ready) => {
        if (ready) commit();
        else void updateAudio(oldPosition, wasPlaying);
      }).finally(() => {
        busy = false;
        updateSave();
      });
      return;
    }
    try {
      preview?.setCuts(ranges);
      if (preview) preview.seek(position);
      else audio.currentTime = position / 1000;
      commit();
    } catch (reason: unknown) {
      showError(describe(reason));
      if (wasPlaying) playAudio();
    }
  };
  const applyCut = (range: AudioCut, withLyrics = cutWithLyrics): void => {
    if (busy || !loaded) return;
    const problem = validateCuts([range], duration());
    if (problem) { showError(problem); return; }
    const previousRanges = cutRanges();
    const previousLyricRanges = lyricCutRanges();
    const removedLyrics: EditorCut["removedLyrics"] = [];
    let nextLyrics = lyrics;
    if (withLyrics) {
      const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
      if (invalid) { setTab("lyrics"); invalid.reportValidity(); return; }
      nextLyrics = {
        ...lyrics,
        lines: lyrics.lines.flatMap((line) => {
          if (line.timeMs === null) return [line];
          if (line.timeMs >= range.startMs && line.timeMs < range.endMs) {
            removedLyrics.push({ line, sourceMs: sourceTime(line.timeMs, previousLyricRanges) });
            return [];
          }
          return [{ ...line, timeMs: editedTime(line.timeMs, [range]) }];
        }),
      };
    }
    const next = [...cuts, {
      ...range, ranges: sourceCutRanges(range, previousRanges),
      lyricRanges: withLyrics ? sourceCutRanges(range, previousLyricRanges) : [],
      withLyrics, removedLyrics,
    }];
    changeCuts(next, nextLyrics);
  };
  const cutSelection = (withLyrics = cutWithLyrics): void => {
    if (selectedRange) applyCut(selectedRange, withLyrics);
  };
  byId("add-cut").addEventListener("click", () => {
    const startMs = parseEditTime(start.value);
    const endMs = parseEditTime(end.value);
    if (startMs === null || endMs === null) { showError("Enter cut times as mm:ss or mm:ss.mmm."); return; }
    applyCut({ startMs, endMs });
  });
  const removeCut = (index: number): void => {
    if (index < 0 || index >= cuts.length) return;
    const cut = cuts[index];
    const next = cuts.filter((_, at) => at !== index);
    let nextLyrics = lyrics;
    if (cut.withLyrics) {
      const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
      if (invalid) { setTab("lyrics"); invalid.reportValidity(); return; }
      const before = lyricCutRanges();
      const after = lyricCutRanges(next);
      const kept = lyrics.lines.map((line) => line.timeMs === null ? line : {
        ...line, timeMs: editedTime(sourceTime(line.timeMs, before), after),
      });
      const restored = cut.removedLyrics.map(({ line, sourceMs }) => ({
        ...line, timeMs: editedTime(sourceMs, after),
      }));
      nextLyrics = { ...lyrics, lines: [...kept, ...restored].sort((a, b) => a.id - b.id) };
    }
    changeCuts(next, nextLyrics);
  };
  cutsList.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-remove-cut]");
    if (!button) return;
    removeCut(Number(button.dataset.removeCut));
  });

  modal.addEventListener("contextmenu", (event) => {
    if (!shortcutsBackdrop.hidden) { event.preventDefault(); return; }
    if (busy || !loaded || confirming || (isOtherOverlayShowing(dismissEditor) && !editorMenuOpen)) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    resetTransport();
    closeTiming();
    clearPendingSequence();
    groupShiftScope = null;
    if (editorMenuOpen) closeMenu();
    const items: MenuItem[] = [
      { label: cutWithLyrics ? "Cut selected audio and lyrics" : "Cut selected audio",
        disabled: !selectedRange || !!validateCuts([selectedRange], duration()), action: () => cutSelection() },
      { label: "Undo", disabled: !history?.canUndo, action: () => restore(history?.undo() ?? null) },
      { label: "Redo", disabled: !history?.canRedo, action: () => restore(history?.redo() ?? null) },
      {
        label: "Clear selection", disabled: !selectedRange,
        action: () => { selectedRange = null; paintSelection(); },
      },
    ];
    if (viewport.contains(target)) {
      const at = timeAt(event.clientX);
      items.push(
        { label: "Seek here", action: () => seekTo(at) },
        { label: "Set cut start here", action: () => setStart(at) },
        { label: "Set cut end here", action: () => setEnd(at) },
      );
    }
    editorMenuOpen = true;
    openMenu(modal, items, { x: event.clientX, y: event.clientY }, {
      onClose: () => {
        editorMenuOpen = false;
      },
    });
  });

  byId("import-audio").addEventListener("click", () => {
    if (busy) return;
    busy = true;
    updateSave();
    void (async () => {
      const path = await ipc.pickEditorAudio();
      if (!path) return;
      const staged = await ipc.stageEditorAudio(path);
      exitRangeMode(true);
      clearPendingSequence();
      groupShiftScope = null;
      stages.add(staged);
      stagedAudio = staged;
      cuts = [];
      sourceDuration = 0;
      selectedRange = null;
      setSource(`Replacement: ${path.split(/[\\/]/).pop() ?? path}`);
      showError("");
      record();
      void updateAudio();
    })().catch((reason: unknown) => showError(describe(reason))).finally(() => {
      busy = false;
      updateSave();
    });
  });
  byId("import-audio-phone").addEventListener("click", () => byId<HTMLButtonElement>("import-audio").click());
  byId("import-lyrics").addEventListener("click", () => lyricFile.click());
  removeLyrics.addEventListener("click", () => {
    if (busy || !loaded || !hasLyrics() || !canRepaintLines()) return;
    lyrics = { metadata: [], lines: [] };
    cuts = cuts.map((cut) => ({ ...cut, removedLyrics: [] }));
    lyricsRemoved = true;
    selectedLine = null;
    record();
    paintLines();
    paintTimeline();
  });
  lyricFile.addEventListener("change", () => {
    const file = lyricFile.files?.[0];
    if (!file || busy) return;
    resetTransport();
    clearPendingSequence();
    groupShiftScope = null;
    typedJ = null;
    exitRangeMode(true);
    const currentGeneration = generation;
    busy = true;
    updateSave();
    void file.text().then((text) => {
      if (currentGeneration !== generation) return;
      lyrics = numberLyrics(readEditableLyrics(text));
      cuts = cuts.map((cut) => ({ ...cut, removedLyrics: [] }));
      selectedLine = null;
      showError("");
      record();
      paintLines();
      paintTimeline();
    }).catch((reason: unknown) => showError(describe(reason))).finally(() => {
      lyricFile.value = "";
      busy = false;
      updateSave();
    });
  });
  const addLine = (placement: "before" | "after" | "by-time" = "by-time"): void => {
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) { invalid.reportValidity(); return; }
    const timeMs = current();
    const adjacent = selectedLine === null ? null : selectedLine + (placement === "after" ? 1 : 0);
    const next = placement === "by-time" || selectedLine === null
      ? lyrics.lines.findIndex((line) => line.timeMs !== null && line.timeMs > timeMs)
      : adjacent;
    selectedLine = next === null || next < 0 ? lyrics.lines.length : next;
    // Lyric IDs also preserve the order of lines hidden by cuts.
    const previousId = lyrics.lines[selectedLine - 1]?.id ?? -1;
    let id = lyrics.lines[selectedLine]?.id ?? Infinity;
    const sourceMs = sourceTime(timeMs, lyricCutRanges());
    for (const cut of cuts) {
      for (const removed of cut.removedLyrics) {
        if (removed.line.id > previousId && removed.line.id < id && removed.sourceMs > sourceMs) {
          id = removed.line.id;
        }
      }
    }
    if (id === Infinity) {
      id = lyricSerial;
    } else {
      for (const line of lyrics.lines) if (line.id >= id) line.id += 1;
      for (const cut of cuts) {
        for (const removed of cut.removedLyrics) if (removed.line.id >= id) removed.line.id += 1;
      }
    }
    lyricSerial = Math.max(lyricSerial + 1, id + 1);
    lyrics.lines.splice(selectedLine, 0, { timeMs, text: "", id });
    record();
    paintLines();
    paintTimeline();
    focusLine("text", "start");
  };
  byId("add-line").addEventListener("click", () => addLine());
  byId("sort-lines").addEventListener("click", () => {
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) { invalid.reportValidity(); return; }
    const ranges = lyricCutRanges();
    const entries = [
      ...lyrics.lines.map((line) => ({
        line, visible: true, timeMs: line.timeMs === null ? null : sourceTime(line.timeMs, ranges),
      })),
      ...cuts.flatMap((cut) => cut.removedLyrics.map(({ line, sourceMs }) => ({
        line, visible: false, timeMs: sourceMs,
      }))),
    ].sort((a, b) => a.line.id - b.line.id);
    const timed = entries.filter((entry) => entry.timeMs !== null)
      .sort((a, b) => a.timeMs! - b.timeMs!);
    let index = 0;
    const sorted = entries.map((entry) => entry.timeMs === null ? entry : timed[index++]);
    if (sorted.every((entry, at) => entry === entries[at])) return;
    for (const entry of sorted) entry.line.id = lyricSerial++;
    lyrics.lines = sorted.filter((entry) => entry.visible).map((entry) => entry.line);
    selectedLine = null;
    record();
    paintLines();
    paintTimeline();
  });
  const shift = (amount: number, from = 0): void => {
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) { setTab("lyrics"); invalid.reportValidity(); return; }
    for (const line of lyrics.lines.slice(from)) {
      if (line.timeMs !== null) line.timeMs = Math.max(0, line.timeMs + amount);
    }
    record();
    paintLines();
    paintTimeline();
  };
  byId("shift-back").addEventListener("click", (e) => shift(e.shiftKey ? -500 : -100));
  byId("shift-forward").addEventListener("click", (e) => shift(e.shiftKey ? 500 : 100));
  byId("shift-back-large").addEventListener("click", () => shift(-500));
  byId("shift-forward-large").addEventListener("click", () => shift(500));
  shiftFromBack.addEventListener("click", (e) => {
    if (selectedLine !== null) shift(e.shiftKey ? -500 : -100, selectedLine);
  });
  shiftFromForward.addEventListener("click", (e) => {
    if (selectedLine !== null) shift(e.shiftKey ? 500 : 100, selectedLine);
  });
  shiftFromBackLarge.addEventListener("click", () => {
    if (selectedLine !== null) shift(-500, selectedLine);
  });
  shiftFromForwardLarge.addEventListener("click", () => {
    if (selectedLine !== null) shift(500, selectedLine);
  });
  lines.addEventListener("focusin", (event) => {
    const input = event.target as HTMLInputElement;
    const index = input.dataset.lyricTime ?? input.dataset.lyricText;
    if (index !== undefined) {
      clearPendingSequence();
      groupShiftScope = null;
      typedJ = null;
      if (editorMode === "range") exitRangeMode(false);
      selectedLine = Number(index);
      history?.endGroup();
      paintChips();
      paintClock();
    }
  });
  lines.addEventListener("focusout", () => history?.endGroup());
  lines.addEventListener("input", (event) => {
    const input = event.target as HTMLInputElement;
    if (input.dataset.lyricTime !== undefined) {
      const line = lyrics.lines[Number(input.dataset.lyricTime)];
      const value = input.value.trim();
      const time = value ? parseEditTime(value) : null;
      input.setCustomValidity(value && time === null ? "Enter a time as mm:ss or mm:ss.mmm." : "");
      if (line && (!value || time !== null)) {
        line.timeMs = time;
        record(`time-${input.dataset.lyricTime}`);
      }
    } else if (input.dataset.lyricText !== undefined) {
      const line = lyrics.lines[Number(input.dataset.lyricText)];
      if (line) {
        line.text = input.value;
        record(`text-${input.dataset.lyricText}`);
      }
    }
    paintTimeline();
    updateSave();
  });
  lines.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("button");
    if (!button) return;
    if (button.dataset.lyricSelect !== undefined) {
      const index = Number(button.dataset.lyricSelect);
      selectedLine = selectedLine === index ? null : index;
      paintChips();
      paintClock();
    } else if (button.dataset.lyricSeek !== undefined) {
      const time = lyrics.lines[Number(button.dataset.lyricSeek)]?.timeMs;
      if (time !== null && time !== undefined) seekTo(time, true);
    } else if (button.dataset.lyricMark !== undefined) {
      if (!canRepaintLines()) return;
      const line = lyrics.lines[Number(button.dataset.lyricMark)];
      if (line) line.timeMs = current();
      record();
      paintLines();
      paintTimeline();
    } else if (button.dataset.lyricRemove !== undefined) {
      if (!canRepaintLines()) return;
      lyrics.lines.splice(Number(button.dataset.lyricRemove), 1);
      selectedLine = null;
      record();
      paintLines();
      paintTimeline();
    }
  });

  save.addEventListener("click", () => saveChanges(true, null));
}
