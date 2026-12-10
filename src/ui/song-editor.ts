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
import { confirmDialog } from "./confirm";
import { fillIcons } from "./icons";
import { closeMenu, openMenu, type MenuItem } from "./menu";
import { animateNavigation, onHorizontalSwipe } from "./modal-navigation";
import { claimPopup, claimPopupIfFree, isOtherPopupShowing, releasePopup } from "./popups";
import { createSongEditor } from "./song-editor-markup";

interface EditorSnapshot {
  lyrics: EditorLyrics;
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
  const cutsPanel = byId("cuts-panel");
  const tabs = modal.querySelector<HTMLElement>(".song-editor-tabs")!;
  const lyricsTab = byId<HTMLButtonElement>("tab-lyrics");
  const cutsTab = byId<HTMLButtonElement>("tab-cuts");
  const selectModeButton = byId<HTMLButtonElement>("select-mode");
  const clearSelection = byId<HTMLButtonElement>("clear-selection");
  const timingToggle = byId<HTMLButtonElement>("timing-toggle");
  const timelineHint = modal.querySelector<HTMLElement>(".song-editor-timeline-hint")!;
  const title = byId("song");
  const source = byId("source");
  const phoneSource = byId("phone-source");
  const error = byId("error");
  const save = byId<HTMLButtonElement>("save");
  const undo = byId<HTMLButtonElement>("undo");
  const redo = byId<HTMLButtonElement>("redo");
  const play = byId<HTMLButtonElement>("play");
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
  const lyricFile = byId<HTMLInputElement>("lyrics-file");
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
  let followPlayback = true;
  let selectedLine: number | null = null;
  let selectedRange: AudioCut | null = null;
  let activeLine: number | null = null;
  let activeRow: HTMLElement | null = null;
  let selectingRange = false;
  let lyricsScroll = 0;
  let cutsScroll = 0;
  const views = new Map<string, EditorView>();

  const setTab = (tab: "lyrics" | "cuts", animate = false): void => {
    const changed = lower.dataset.tab !== tab;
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
      timelineHint.textContent = on
        ? "Drag the waveform to select a range."
        : "Swipe to scroll · Tap to seek · Drag lyrics";
      viewport.setAttribute("aria-label", on
        ? "Timeline. Drag the waveform to select a cut."
        : "Timeline. Swipe to scroll or tap the waveform to seek.");
    }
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
    lyrics, cuts, stagedAudio, sourceDuration, source: source.textContent ?? "",
  });
  const lyricContent = (): EditableLyrics => ({
    metadata: lyrics.metadata, lines: lyrics.lines.map(({ timeMs, text }) => ({ timeMs, text })),
  });
  const numberLyrics = (value: EditableLyrics): EditorLyrics => ({
    ...value, lines: value.lines.map((line) => ({ ...line, id: lyricSerial++ })),
  });
  const lyricsChanged = (): boolean => JSON.stringify(lyricContent()) !== initialLyrics;
  const dirty = (): boolean => lyricsChanged() || JSON.stringify(cuts) !== initialCuts || stagedAudio !== null
    || lines.querySelector("input:invalid") !== null;
  const updateShiftFrom = (): void => {
    shiftFromBack.disabled = shiftFromForward.disabled = shiftFromBackLarge.disabled = shiftFromForwardLarge.disabled =
      busy || !loaded || !previewReady || selectedLine === null;
  };
  const updateSave = (): void => {
    save.disabled = busy || !loaded || !previewReady || !dirty();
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
  const clearAudio = (): void => {
    if (!audio) return;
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
    releasePopup(dismissEditor);
  };
  const forceClose = (): void => {
    if (modal.hidden || busy) return;
    if (track && loaded && previewReady) {
      const tab = lower.dataset.tab === "cuts" ? "cuts" : "lyrics";
      if (device() === "desktop" || tab === "lyrics") lyricsScroll = lines.scrollTop;
      if (device() === "desktop" || tab === "cuts") cutsScroll = cutsList.scrollTop;
      views.set(track.id, {
        tab, position: current(), zoom: pixelsPerSecond, followPlayback,
        timelineScroll: viewport.scrollLeft, bodyScroll: body.scrollTop, lyricsScroll, cutsScroll,
      });
    }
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
    if (reduceMotionActive()) {
      finishClose();
    } else {
      modal.classList.add("is-closed");
      closeTimer = window.setTimeout(finishClose, 300);
    }
  };
  const dismissEditor = (): void => {
    if (!dirty()) forceClose();
  };
  const requestClose = (): void => {
    if (busy || modal.hidden || confirming) return;
    if (dirty()) {
      confirming = true;
      const currentGeneration = generation;
      releasePopup(dismissEditor);
      void confirmDialog({
        title: "Discard unsaved changes?",
        message: "Your changes to the audio and lyrics will be lost.",
        confirmLabel: "Discard",
        danger: true,
      }).then((confirmed) => {
        confirming = false;
        if (currentGeneration !== generation || modal.hidden) return;
        if (confirmed) forceClose();
        else claimPopupIfFree(dismissEditor);
      });
    } else {
      forceClose();
    }
  };

  const xAt = (ms: number): number => timelineDuration > 0 ? ms / timelineDuration * timelineWidth : 0;
  const timeAt = (clientX: number): number => {
    const x = clientX - inner.getBoundingClientRect().left;
    return Math.round(Math.min(duration(), Math.max(0, x / Math.max(1, timelineWidth) * timelineDuration)));
  };
  const seekTo = (ms: number): void => {
    if (duration() <= 0) return;
    followPlayback = true;
    const target = Math.min(duration(), Math.max(0, ms));
    if (previewReady) {
      pendingSeek = null;
      if (preview) preview.seek(target);
      else audio.currentTime = target / 1000;
    } else {
      pendingSeek = target;
    }
    paintClock();
    followPlayhead();
  };

  const paintWave = (): void => {
    const width = Math.max(1, viewport.clientWidth);
    const height = Math.max(1, waveTrack.clientHeight);
    const ratio = window.devicePixelRatio || 1;
    wave.width = Math.round(width * ratio);
    wave.height = Math.round(height * ratio);
    wave.style.width = `${width}px`;
    const ctx = wave.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
    const audioWidth = xAt(duration());
    if (!peaks.length || !audioWidth) return;
    const scroll = viewport.scrollLeft;
    for (let at = Math.max(0, Math.floor(scroll / 3) * 3); at < scroll + width && at < audioWidth; at += 3) {
      const from = Math.floor(at / audioWidth * peaks.length);
      const to = Math.min(peaks.length, Math.max(from + 1, Math.ceil((at + 3) / audioWidth * peaks.length)));
      let peak = 0;
      for (let index = from; index < to; index += 1) peak = Math.max(peak, peaks[index] ?? 0);
      const bar = Math.max(2, Math.min(1, peak) * height * 0.9);
      ctx.fillRect(at - scroll, (height - bar) / 2, 2, bar);
    }
  };

  const paintRuler = (): void => {
    const length = timelineDuration;
    if (!length || !timelineWidth) { ruler.innerHTML = ""; return; }
    const intervals = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000];
    const step = intervals.find((value) => xAt(value) >= 70) ?? 3600000;
    const first = Math.max(0, Math.floor(viewport.scrollLeft / timelineWidth * length / step) * step);
    const last = Math.min(length, (viewport.scrollLeft + viewport.clientWidth) / timelineWidth * length + step);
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
        <button class="pill" type="button" data-remove-cut="${index}" aria-label="Restore cut ${index + 1}">Restore</button>
      </div>`).join("") : `<p class="settings-hint">No cuts added.</p>`;
    updateSave();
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
  };

  const paintLines = (): void => {
    activeLine = null;
    activeRow = null;
    linesContent.innerHTML = lyrics.lines.length ? lyrics.lines.map((line, index) => `
      <div class="song-editor-line${index === selectedLine ? " is-selected" : ""}" data-line="${index}">
        <input data-lyric-time="${index}" aria-label="Time for line ${index + 1}; leave blank for an untimed line" placeholder="mm:ss.ms" value="${line.timeMs === null ? "" : formatEditTime(line.timeMs)}" />
        <input data-lyric-text="${index}" aria-label="Text for line ${index + 1}" value="${escapeHtml(line.text)}" />
        <button class="pill song-editor-line-toggle" type="button" data-lyric-select="${index}" aria-label="Actions for line ${index + 1}" aria-pressed="${index === selectedLine}">...</button>
        <div class="song-editor-line-actions">
          <button class="pill" type="button" data-lyric-seek="${index}" title="Seek to this line" aria-label="Seek to line ${index + 1}">Go</button>
          <button class="pill" type="button" data-lyric-mark="${index}" title="Set to playhead" aria-label="Set line ${index + 1} to playhead">Set</button>
          <button class="pill icon-only" type="button" data-lyric-remove="${index}" title="Remove line" aria-label="Remove line ${index + 1}"><span class="btn-icon" data-icon="close"></span></button>
        </div>
      </div>`).join("") : `<p class="song-editor-empty">No lyrics yet. Import a file or add a line.</p>`;
    fillIcons(linesContent);
  };

  const paintHighlight = (row: HTMLElement | null): void => {
    if (!row) {
      linesContent.classList.remove("is-highlighted");
      linesContent.style.removeProperty("--lyric-highlight-top");
      linesContent.style.removeProperty("--lyric-highlight-height");
      return;
    }
    linesContent.style.setProperty("--lyric-highlight-top", `${row.offsetTop}px`);
    linesContent.style.setProperty("--lyric-highlight-height", `${row.offsetHeight}px`);
    if (!linesContent.classList.contains("is-highlighted")) {
      void linesContent.offsetWidth;
      linesContent.classList.add("is-highlighted");
    }
  };

  const paintClock = (): void => {
    const ms = current();
    position.textContent = formatEditTime(ms);
    const total = formatEditTime(duration());
    const label = playing() ? "Pause" : "Play";
    if (durationLabel.textContent !== total) durationLabel.textContent = total;
    if (play.textContent !== label) {
      play.textContent = label;
      play.setAttribute("aria-label", label);
    }
    playhead.style.transform = `translateX(${xAt(ms)}px)`;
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
    const sameSource = stagedAudio === value.stagedAudio;
    const position = sameSource ? editedTime(sourceTime(current(), cutRanges()), cutRanges(value.cuts)) : 0;
    const wasPlaying = wantsPlayback || playing();
    if (preview) preview.pause();
    else audio.pause();
    lyrics = value.lyrics;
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
    if (x > viewport.scrollLeft + viewport.clientWidth * 0.85 || x < viewport.scrollLeft) {
      viewport.scrollLeft = Math.max(0, x - viewport.clientWidth * 0.2);
    }
  };
  const tick = (): void => {
    frame = null;
    if (playing()) {
      paintClock();
      followPlayhead();
      frame = requestAnimationFrame(tick);
    }
  };
  const togglePlay = (): void => {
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
    if (!modal.hidden) {
      if (dirty()) { requestClose(); return; }
      forceClose();
    }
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
    cuts = [];
    initialCuts = JSON.stringify(cuts);
    stagedAudio = null;
    sourceDuration = next.sourceDurationMs ?? next.durationMs;
    history = null;
    stages = new Set();
    waveTasks = new Map();
    selectedLine = null;
    selectedRange = null;
    loaded = false;
    setCutMode(false);
    setTab(view?.tab ?? "lyrics");
    lyricsScroll = view?.lyricsScroll ?? 0;
    cutsScroll = view?.cutsScroll ?? 0;
    setSelectMode(false);
    timingToggle.setAttribute("aria-expanded", "false");
    pixelsPerSecond = view?.zoom ?? 10;
    followPlayback = view?.followPlayback ?? true;
    showError("");
    title.textContent = [next.title, next.artist].filter(Boolean).join(" - ");
    setSource("Library audio");
    start.value = "00:00.000";
    end.value = formatEditTime(next.durationMs);
    lyricFile.value = "";
    player.pause();
    player.finishTransitions();
    claimPopup(dismissEditor);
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
  lyricsTab.addEventListener("click", () => setTab("lyrics", true));
  cutsTab.addEventListener("click", () => setTab("cuts", true));
  const swipeTab = (direction: "left" | "right"): void => {
    if (direction === "left" && lower.dataset.tab === "lyrics") setTab("cuts", true);
    if (direction === "right" && lower.dataset.tab === "cuts") setTab("lyrics", true);
  };
  const canSwipeTabs = (): boolean =>
    device() !== "desktop" && !modal.hidden && !body.inert && !confirming && !isOtherPopupShowing(dismissEditor);
  onHorizontalSwipe(lower, swipeTab, canSwipeTabs);
  onHorizontalSwipe(tabs, swipeTab, canSwipeTabs);
  selectModeButton.addEventListener("click", () => setSelectMode(!selectingRange));
  clearSelection.addEventListener("click", () => { selectedRange = null; paintSelection(); });
  timingToggle.addEventListener("click", () => {
    if (document.activeElement instanceof HTMLInputElement && lines.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    timingToggle.setAttribute("aria-expanded", String(timingToggle.getAttribute("aria-expanded") !== "true"));
  });
  undo.addEventListener("click", () => restore(history?.undo() ?? null));
  redo.addEventListener("click", () => restore(history?.redo() ?? null));
  modal.addEventListener("pointerdown", (event) => {
    if (selectedLine === null) return;
    const target = event.target as Element;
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
  window.addEventListener("keydown", (event) => {
    if (modal.hidden || confirming || document.documentElement.classList.contains("is-mini-player")) return;
    const target = event.target as HTMLElement | null;
    const textInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
      || target instanceof HTMLSelectElement || target?.isContentEditable === true;
    if (editorMenuOpen) {
      if (textInput) return;
      if (!event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && !event.repeat
        && (event.key.toLowerCase() === "x" || event.key === "Delete" || event.key === "Backspace") && selectedRange) {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeMenu();
        cutSelection();
        return;
      }
      if (!["Escape", "ArrowUp", "ArrowDown", "Enter", "Tab"].includes(event.key)) {
        event.stopImmediatePropagation();
      }
      return;
    }
    if (isOtherPopupShowing(dismissEditor)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      requestClose();
      return;
    }
    if (busy || !loaded || !previewReady) { event.stopPropagation(); return; }
    const lyricInput = target instanceof HTMLInputElement && target.closest(".song-editor-lines");
    if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "s") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) save.click();
      return;
    }
    if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "z"
      && (!textInput || lyricInput)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (busy || !loaded) return;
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
        if (input && caret !== null) input.setSelectionRange(Math.min(caret, input.value.length), Math.min(caret, input.value.length));
      }
      return;
    }
    if (!textInput && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const shiftButton = target instanceof HTMLButtonElement && target.hasAttribute("data-lyric-shift");
      if (event.code === "Enter" && target instanceof HTMLButtonElement) {
        event.preventDefault();
        if (!target.disabled && !(event.repeat && target === play)) {
          if (shiftButton && event.shiftKey) {
            target.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
          } else target.click();
        }
      }
      else if (event.code === "Space") {
        event.preventDefault();
        if (!event.repeat && !busy && loaded) togglePlay();
      }
      else if (!event.shiftKey && !event.repeat && (event.key.toLowerCase() === "x" || event.key === "Delete" || event.key === "Backspace")) {
        if (selectedRange) { event.preventDefault(); cutSelection(); }
      }
      else if (!event.shiftKey && !event.repeat && event.key.toLowerCase() === "i") {
        event.preventDefault(); setStart(current());
      }
      else if (!event.shiftKey && !event.repeat && event.key.toLowerCase() === "o") {
        event.preventDefault(); setEnd(current());
      }
      else if (!event.shiftKey && event.key === "Home") { event.preventDefault(); seekTo(0); }
      else if (!event.shiftKey && event.key === "End") { event.preventDefault(); seekTo(duration()); }
      else if (event.code === "ArrowLeft") { event.preventDefault(); seekTo(current() - (event.shiftKey ? 100 : 2000)); }
      else if (event.code === "ArrowRight") { event.preventDefault(); seekTo(current() + (event.shiftKey ? 100 : 2000)); }
    }
    if (!textInput) event.stopPropagation();
  }, true);

  play.addEventListener("click", togglePlay);
  viewport.addEventListener("scroll", () => { paintRuler(); paintWave(); });
  viewport.addEventListener("pointerdown", (event) => {
    if (event.button === 1) followPlayback = false;
  });
  viewport.addEventListener("wheel", (event) => {
    if (event.ctrlKey || event.shiftKey || event.deltaX !== 0) followPlayback = false;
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
  const zoom = (factor: number): void => {
    if (!timelineDuration) return;
    const anchor = current();
    const position = xAt(anchor) - viewport.scrollLeft;
    const offset = position >= 0 && position <= viewport.clientWidth ? position : viewport.clientWidth / 2;
    const fit = viewport.clientWidth * 1000 / timelineDuration;
    pixelsPerSecond = Math.max(fit, Math.min(Math.max(200, fit * 40), Math.max(pixelsPerSecond, fit) * factor));
    followPlayback = false;
    paintTimeline();
    viewport.scrollLeft = Math.max(0, xAt(anchor) - offset);
    paintRuler();
    paintWave();
  };
  byId("zoom-in").addEventListener("click", () => zoom(2));
  byId("zoom-out").addEventListener("click", () => zoom(0.5));
  const fitEditor = (): void => {
    if (modal.hidden || document.documentElement.classList.contains("is-mini-player")) return;
    const timelineScroll = viewport.scrollLeft;
    const lyricsScrollTop = lines.scrollTop;
    paintTimeline();
    paintHighlight(activeRow);
    viewport.scrollLeft = timelineScroll;
    lines.scrollTop = lyricsScrollTop;
  };
  window.addEventListener("resize", fitEditor);
  window.addEventListener("wave-mini-player-restored", fitEditor);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (activeRow) paintHighlight(activeRow);
    }).observe(linesContent);
  }
  ruler.addEventListener("pointerdown", (event) => { if (event.button === 0) seekTo(timeAt(event.clientX)); });
  waveTrack.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !duration()) return;
    if (event.pointerType === "touch" && !selectingRange) {
      const x = event.clientX;
      const scroll = viewport.scrollLeft;
      const up = (next: PointerEvent): void => {
        if (next.pointerId !== event.pointerId) return;
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        if (Math.abs(next.clientX - x) < 4 && viewport.scrollLeft === scroll) seekTo(timeAt(next.clientX));
      };
      const cancel = (next: PointerEvent): void => {
        if (next.pointerId !== event.pointerId) return;
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        followPlayback = false;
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
      start.value = formatEditTime(selectedRange.startMs);
      end.value = formatEditTime(selectedRange.endMs);
      paintSelection();
    };
    const up = (next: PointerEvent): void => {
      if (next.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (!moved) { selectedRange = null; paintSelection(); seekTo(anchor); }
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
    const ranges = cutRanges(next);
    if (ranges.length > 100) { showError("A song cannot have more than 100 cut ranges."); return; }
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
  const applyCut = (range: AudioCut): void => {
    if (busy || !loaded) return;
    const problem = validateCuts([range], duration());
    if (problem) { showError(problem); return; }
    const previousRanges = cutRanges();
    const previousLyricRanges = lyricCutRanges();
    const removedLyrics: EditorCut["removedLyrics"] = [];
    let nextLyrics = lyrics;
    if (cutWithLyrics) {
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
      lyricRanges: cutWithLyrics ? sourceCutRanges(range, previousLyricRanges) : [],
      withLyrics: cutWithLyrics, removedLyrics,
    }];
    changeCuts(next, nextLyrics);
  };
  const cutSelection = (): void => {
    if (selectedRange) applyCut(selectedRange);
  };
  byId("add-cut").addEventListener("click", () => {
    const startMs = parseEditTime(start.value);
    const endMs = parseEditTime(end.value);
    if (startMs === null || endMs === null) { showError("Enter cut times as mm:ss or mm:ss.mmm."); return; }
    applyCut({ startMs, endMs });
  });
  cutsList.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-remove-cut]");
    if (!button) return;
    const index = Number(button.dataset.removeCut);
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
  });

  modal.addEventListener("contextmenu", (event) => {
    if (busy || !loaded || confirming || (isOtherPopupShowing(dismissEditor) && !editorMenuOpen)) return;
    const target = event.target as HTMLElement;
    if (target.closest("input, textarea, select, [contenteditable]")) return;
    event.preventDefault();
    if (editorMenuOpen) closeMenu();
    const items: MenuItem[] = [
      { label: cutWithLyrics ? "Cut selected audio and lyrics" : "Cut selected audio",
        disabled: !selectedRange || !!validateCuts([selectedRange], duration()), action: cutSelection },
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
    releasePopup(dismissEditor);
    editorMenuOpen = true;
    openMenu(modal, items, { x: event.clientX, y: event.clientY }, {
      onClose: () => {
        editorMenuOpen = false;
        if (!modal.hidden && !confirming) claimPopupIfFree(dismissEditor);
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
  lyricFile.addEventListener("change", () => {
    const file = lyricFile.files?.[0];
    if (!file || busy) return;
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
  byId("add-line").addEventListener("click", () => {
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) { invalid.reportValidity(); return; }
    const timeMs = current();
    const next = lyrics.lines.findIndex((line) => line.timeMs !== null && line.timeMs > timeMs);
    selectedLine = next < 0 ? lyrics.lines.length : next;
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
    lines.querySelector<HTMLInputElement>(`[data-lyric-text="${selectedLine}"]`)?.focus();
  });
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
      if (time !== null && time !== undefined) seekTo(time);
    } else if (button.dataset.lyricMark !== undefined) {
      const line = lyrics.lines[Number(button.dataset.lyricMark)];
      if (line) line.timeMs = current();
      record();
      paintLines();
      paintTimeline();
    } else if (button.dataset.lyricRemove !== undefined) {
      lyrics.lines.splice(Number(button.dataset.lyricRemove), 1);
      selectedLine = null;
      record();
      paintLines();
      paintTimeline();
    }
  });

  save.addEventListener("click", () => {
    if (!track || busy || !loaded || !previewReady || !dirty()) return;
    const invalid = lines.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) { setTab("lyrics"); invalid.reportValidity(); return; }
    const song = track;
    const raw = lyricsChanged() ? writeEditableLyrics(lyrics) : null;
    const editorCuts: EditorCutRecord = {
      version: 1, sourceHash: "", cuts, savedLyricIds: lyrics.lines.map((line) => line.id), lyricsSnapshot: null,
    };
    clearAudio();
    busy = true;
    updateSave();
    showError("");
    save.textContent = "Saving...";
    save.setAttribute("aria-busy", "true");
    void saveEditedSong(song.id, song.path, originalLyrics, raw, stagedAudio, [], editorCuts)
      .then(() => {
        busy = false;
        forceClose();
      }).catch((reason: unknown) => {
        showError(describe(reason));
        void updateAudio();
      }).finally(() => {
        busy = false;
        save.textContent = "Save changes";
        save.setAttribute("aria-busy", "false");
        updateSave();
      });
  });
}
