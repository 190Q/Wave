import { convertFileSrc } from "@tauri-apps/api/core";

import type { AudioCut, AutomixFadeCurve, MediaType } from "../types";
import { subscribeActivity, uiActive } from "./activity";
import { automixFadeOutCurve } from "./automix";
import { FADE_MS, smoothstep } from "./fade";
import { editedTime, sourceTime, validateCuts } from "./song-edit";

export interface AudioEngineHandlers {
  /** The track ran to its end. */
  onEnded?: () => void;
  onBeforeLoad?: () => void;
  /** Metadata arrived, so the duration and the seekable range are known. */
  onLoaded?: () => void;
  /** The file could not be read or decoded. */
  onError?: () => void;
  onCorsRefused?: () => void;
  /** A fresh element, or one on its way out, for the equaliser to follow. */
  onElement?: (element: HTMLAudioElement, phase: "created" | "retired") => void;
  shouldReplace?: (element: HTMLAudioElement) => boolean;
  onBuffering?: (durationMs: number, element: HTMLAudioElement) => void;
  onPlaying?: () => void;
  onPause?: () => void;
  onCutOutput?: (element: HTMLAudioElement) => CutAudioOutput;
}

const REPORT_BUFFERING_MS = 250;
const CUT_TIME_UPDATE_MS = 250;

export interface LoadOptions {
  /** Start as soon as there is enough buffered to play. */
  autoplay?: boolean;
  /** Where the playhead should sit, in milliseconds. */
  positionMs?: number;
  audioCuts?: readonly AudioCut[];
  sourceDurationMs?: number;
  audioCutError?: string | null;
  mediaType?: MediaType;
  queueCursor?: number;
  overlap?: boolean;
  fadeOutMs?: number;
  fadeCurve?: AutomixFadeCurve;
}

export interface CutPreviewHandlers {
  onLoaded?: () => void;
  onTimeUpdate?: () => void;
  onEnded?: () => void;
  onError?: (error: Error) => void;
}

export interface CutAudioOutput {
  context: AudioContext;
  input: AudioNode;
  release: () => void;
}

export class CutAudioPreview {
  private readonly context: AudioContext;
  private readonly output: GainNode;
  private readonly releaseOutput: () => void;
  private readonly handlers: CutPreviewHandlers;
  private buffer: AudioBuffer | null = null;
  private cuts: AudioCut[] = [];
  private nodes: AudioBufferSourceNode[] = [];
  private position = 0;
  private playbackRate = 1;
  private startedAt: number | null = null;
  private wanted = false;
  private timeUpdateTimer: number | null = null;
  private revision = 0;
  private loadRevision = 0;
  private loading: Promise<void> = Promise.resolve();
  private abort: AbortController | null = null;
  private disposed = false;
  private endedNaturally = false;

  constructor(
    private readonly element: HTMLAudioElement,
    handlers: CutPreviewHandlers = {},
    destination?: CutAudioOutput,
  ) {
    this.handlers = handlers;
    this.element.pause();
    this.element.removeAttribute("src");
    this.context = destination?.context ?? new AudioContext({ latencyHint: "playback" });
    this.output = this.context.createGain();
    this.output.connect(destination?.input ?? this.context.destination);
    this.releaseOutput = destination?.release ?? (() => { void this.context.close().catch(() => {}); });
    this.element.addEventListener?.("volumechange", this.syncVolume);
    this.syncVolume();
  }

  syncVolume = (): void => {
    this.output.gain.value = this.element.muted ? 0
      : Number.isFinite(this.element.volume) ? this.element.volume : 1;
  };

  get durationMs(): number {
    if (!this.buffer) return 0;
    return this.buffer.duration * 1000 - this.cuts.reduce((total, cut) => total + cut.endMs - cut.startMs, 0);
  }

  get positionMs(): number {
    const elapsed = this.startedAt === null ? 0 : (this.context.currentTime - this.startedAt) * 1000 * this.playbackRate;
    const position = Math.max(0, this.position + elapsed);
    return this.buffer ? Math.min(position, this.durationMs) : position;
  }

  get playing(): boolean {
    return this.wanted;
  }

  load(path: string, cuts: readonly AudioCut[]): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("The audio preview has been closed."));
    this.pause();
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    const revision = ++this.loadRevision;
    this.buffer = null;
    this.endedNaturally = false;
    this.position = 0;
    this.cuts = cuts.map((cut) => ({ ...cut })).sort((a, b) => a.startMs - b.startMs);
    this.loading = (async () => {
      try {
        const response = await fetch(sourceUrl(path), { signal: controller.signal });
        if (!response.ok) throw new Error(`Audio could not be loaded (${response.status}).`);
        const buffer = await this.context.decodeAudioData(await response.arrayBuffer());
        if (this.disposed || revision !== this.loadRevision) return;
        const error = validateCuts(this.cuts, buffer.duration * 1000);
        if (error) throw new Error(error);
        this.buffer = buffer;
        this.position = Math.min(this.position, this.durationMs);
        this.handlers.onLoaded?.();
      } catch (reason) {
        if (this.disposed || revision !== this.loadRevision) return;
        const error = reason instanceof Error ? reason : new Error(String(reason));
        this.pause();
        this.handlers.onError?.(error);
        throw error;
      }
    })();
    return this.loading;
  }

  setCuts(cuts: readonly AudioCut[]): void {
    if (this.disposed) return;
    const next = cuts.map((cut) => ({ ...cut })).sort((a, b) => a.startMs - b.startMs);
    if (this.buffer) {
      const error = validateCuts(next, this.buffer.duration * 1000);
      if (error) throw new Error(error);
    }
    const source = sourceTime(this.positionMs, this.cuts);
    this.cuts = next;
    this.position = editedTime(source, next);
    if (this.buffer) this.position = Math.min(this.position, this.durationMs);
    if (this.wanted && this.startedAt !== null) this.schedule();
  }

  async play(): Promise<void> {
    if (this.disposed) throw new Error("The audio preview has been closed.");
    if (this.wanted) return;
    this.endedNaturally = false;
    this.wanted = true;
    const revision = ++this.revision;
    try {
      const resume = this.context.resume();
      await Promise.all([this.loading, resume]);
      if (!this.wanted || revision !== this.revision || this.disposed) return;
      if (!this.buffer) throw new Error("The audio preview is not loaded.");
      if (this.position >= this.durationMs) this.position = 0;
      this.schedule();
      this.startTimeUpdates();
    } catch (reason) {
      if (revision === this.revision) this.pause();
      throw reason;
    }
  }

  pause(): void {
    this.position = this.positionMs;
    this.wanted = false;
    this.stopTimeUpdates();
    this.stopNodes();
  }

  seek(positionMs: number): void {
    if (this.disposed || !Number.isFinite(positionMs)) return;
    this.position = Math.max(0, positionMs);
    if (this.buffer) this.position = Math.min(this.position, this.durationMs);
    if (this.wanted && this.startedAt !== null) this.schedule();
  }

  setPlaybackRate(rate: number): void {
    if (this.disposed || !Number.isFinite(rate) || rate <= 0 || rate === this.playbackRate) return;
    this.position = this.positionMs;
    this.playbackRate = rate;
    if (this.wanted && this.startedAt !== null) this.schedule();
  }

  private startTimeUpdates(): void {
    if (!this.handlers.onTimeUpdate || this.timeUpdateTimer !== null) return;
    this.timeUpdateTimer = window.setInterval(() => {
      if (this.wanted) this.handlers.onTimeUpdate?.();
    }, CUT_TIME_UPDATE_MS);
  }

  private stopTimeUpdates(): void {
    if (this.timeUpdateTimer === null) return;
    window.clearInterval(this.timeUpdateTimer);
    this.timeUpdateTimer = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.pause();
    this.disposed = true;
    this.loadRevision += 1;
    this.abort?.abort();
    this.abort = null;
    this.buffer = null;
    this.element.removeEventListener?.("volumechange", this.syncVolume);
    this.output.disconnect();
    if (this.endedNaturally) {
      const latency = (this.context.baseLatency || 0) + (this.context.outputLatency || 0);
      setTimeout(this.releaseOutput, Math.max(300, Math.ceil(latency * 1000) + 50));
    } else {
      this.releaseOutput();
    }
  }

  private stopNodes(): void {
    this.revision += 1;
    this.startedAt = null;
    for (const node of this.nodes) {
      node.onended = null;
      node.stop();
      node.disconnect();
    }
    this.nodes = [];
  }

  private schedule(): void {
    const buffer = this.buffer;
    if (!buffer) return;
    this.stopNodes();
    const revision = this.revision;
    const startAt = this.context.currentTime;
    this.startedAt = startAt;
    let source = sourceTime(this.position, this.cuts);
    let elapsed = 0;
    const append = (end: number): void => {
      if (end <= source) return;
      const node = this.context.createBufferSource();
      node.buffer = buffer;
      if (this.playbackRate !== 1) node.playbackRate.value = this.playbackRate;
      node.connect(this.output);
      const length = (end - source) / 1000;
      node.start(startAt + elapsed, source / 1000, length);
      this.nodes.push(node);
      elapsed += length / this.playbackRate;
    };
    for (const cut of this.cuts) {
      if (cut.endMs <= source) continue;
      append(cut.startMs);
      source = Math.max(source, cut.endMs);
    }
    append(buffer.duration * 1000);
    const last = this.nodes[this.nodes.length - 1];
    const ended = (): void => {
      if (revision !== this.revision || !this.wanted) return;
      this.position = this.durationMs;
      this.wanted = false;
      this.endedNaturally = true;
      this.stopTimeUpdates();
      this.stopNodes();
      this.handlers.onEnded?.();
    };
    if (last) last.onended = ended;
    else queueMicrotask(ended);
  }
}

export class AudioEngine {
  private el: HTMLAudioElement;
  private readonly handlers: AudioEngineHandlers;

  private requestedMs: number | null = null;

  /** The file the element is holding, so a reload can ask for it again. */
  private loadedPath: string | null = null;
  private loadedCuts: readonly AudioCut[] = [];
  private loadedSourceDurationMs: number | undefined;
  private readonly previews = new Map<HTMLAudioElement, { preview: CutAudioPreview; path: string }>();

  private cors = true;

  /** Whether the element in hand got as far as reporting its metadata. */
  private elementLoaded = false;
  private elementPlayed = false;
  private waitingAt: number | null = null;

  private readonly retiring = new Map<HTMLAudioElement, number>();
  private readonly timeListeners = new Set<() => void>();
  private readonly releaseListeners = new Set<() => void>();
  private cancelReplacement: (() => void) | null = null;
  private incoming: { element: HTMLAudioElement; frame: number; factor: number } | null = null;
  private volume = 0;

  constructor(handlers: AudioEngineHandlers = {}) {
    this.handlers = handlers;
    this.el = this.create();
    document.addEventListener("visibilitychange", this.releaseIfHidden);
    subscribeActivity(this.releaseIfHidden);
  }

  private readonly releaseIfHidden = (): void => {
    if (!uiActive()) {
      this.finishTransitions();
    }
  };

  uses(path: string): boolean {
    const url = sourceUrl(path);
    return this.el.src === url || [...this.retiring.keys()].some((element) => element.src === url) ||
      [...this.previews.values()].some((entry) => entry.path === path);
  }

  onRelease(listener: () => void): () => void {
    this.releaseListeners.add(listener);
    return () => this.releaseListeners.delete(listener);
  }

  /** Asks for files in a way the equaliser can read. */
  enableCors(): void {
    this.cors = true;
  }

  /** Stops asking for files in a way the equaliser can read. */
  disableCors(): void {
    this.cors = false;
  }

  /** The media clock, which is what everything on screen is timed against. */
  get positionMs(): number {
    const preview = this.previews.get(this.el)?.preview;
    if (preview) return preview.positionMs;
    if (this.requestedMs !== null) {
      return this.requestedMs;
    }
    const seconds = this.el.currentTime;
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }

  /** The decoded length, or `0` until it is known. */
  get durationMs(): number {
    const preview = this.previews.get(this.el)?.preview;
    if (preview) return preview.durationMs;
    const seconds = this.el.duration;
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  }

  get isPlaying(): boolean {
    const preview = this.previews.get(this.el)?.preview;
    if (preview) return preview.playing;
    return !this.el.paused && !this.el.ended;
  }

  /** The element in hand, for a report when the sound goes missing. */
  get element(): HTMLAudioElement {
    return this.el;
  }

  onTimeUpdate(listener: () => void): () => void {
    this.timeListeners.add(listener);
    return () => this.timeListeners.delete(listener);
  }

  /** Points the element at a file, crossing over from whatever was playing. */
  load(path: string, options: LoadOptions = {}): void {
    const { autoplay = false, positionMs = 0, audioCuts = [], sourceDurationMs } = options;

    this.cancelBypass();
    this.finishTransitions();
    if (options.audioCutError != null) {
      this.unload();
      this.handlers.onError?.();
      return;
    }
    this.handlers.onBeforeLoad?.();
    this.requestedMs = null;
    this.loadedPath = path;
    this.loadedCuts = audioCuts.map((cut) => ({ ...cut }));
    this.loadedSourceDurationMs = sourceDurationMs;
    this.swap(options.fadeOutMs ?? FADE_MS, options.fadeCurve ?? "smoothstep");
    this.elementLoaded = false;
    this.elementPlayed = false;
    this.waitingAt = null;
    // `preload` is read when the load starts, so it has to be set first.
    this.el.preload = autoplay ? "auto" : "metadata";
    const crossOrigin = this.cors ? "anonymous" : null;
    if (this.el.crossOrigin !== crossOrigin) {
      this.el.crossOrigin = crossOrigin;
    }
    if (audioCuts.length > 0) {
      const element = this.el;
      try {
        const preview = new CutAudioPreview(element, {
          onTimeUpdate: () => {
            if (this.el === element) this.handleTimeUpdate();
          },
          onLoaded: () => {
            if (this.el !== element) return;
            this.elementLoaded = true;
            this.handlers.onLoaded?.();
          },
          onEnded: () => {
            if (this.el === element) this.handlers.onEnded?.();
          },
          onError: () => {
            if (this.el === element) this.handlers.onError?.();
          },
        }, this.handlers.onCutOutput?.(element));
        this.previews.set(element, { preview, path });
        void preview.load(path, audioCuts).catch(() => {});
        preview.seek(positionMs);
        if (autoplay) {
          void preview.play().catch(() => {
            if (this.el === element && this.previews.get(element)?.preview === preview) this.handlers.onError?.();
          });
        }
      } catch {
        this.handlers.onError?.();
      }
      this.notifyRelease();
      return;
    }
    this.el.src = sourceUrl(path);
    this.notifyRelease();

    this.seek(positionMs);
    if (autoplay) {
      void this.play();
    }
  }

  /**
   * Loads the same file again on a brand new element. The cross-origin mode is
   * read when a load starts, so changing it only takes effect this way.
   */
  reload(autoplay: boolean, positionMs: number): void {
    const path = this.loadedPath;
    if (path === null) {
      return;
    }
    if (this.loadedCuts.length > 0) {
      this.load(path, {
        autoplay, positionMs, audioCuts: this.loadedCuts, sourceDurationMs: this.loadedSourceDurationMs,
      });
      return;
    }

    this.cancelBypass();
    this.finishIncoming();
    this.requestedMs = null;
    this.forget(this.el);
    this.release(this.el);
    this.el = this.create();
    this.el.preload = autoplay ? "auto" : "metadata";
    this.el.src = sourceUrl(path);

    this.seek(positionMs);
    if (autoplay) {
      void this.play();
    }
  }

  /** Releases the file, so the window does not hold a handle to it. */
  unload(): void {
    this.cancelBypass();
    this.finishIncoming();
    this.requestedMs = null;
    this.loadedPath = null;
    this.loadedCuts = [];
    this.loadedSourceDurationMs = undefined;
    this.retire(this.el);
    this.el = this.create();
  }

  play(): Promise<void> {
    const preview = this.previews.get(this.el)?.preview;
    if (preview) return preview.play().catch(() => {
      if (this.previews.get(this.el)?.preview === preview) this.handlers.onError?.();
    });
    return this.el.play().catch(() => {
      // A load that interrupted an earlier `play()` rejects; a file that truly
      // cannot be played reports through `onError` instead.
    });
  }

  pause(): void {
    const preview = this.previews.get(this.el)?.preview;
    if (preview) preview.pause();
    else this.el.pause();
  }

  finishTransitions(): void {
    this.finishIncoming();
    for (const [el, frame] of this.retiring) {
      window.cancelAnimationFrame(frame);
      this.release(el);
    }
    this.retiring.clear();
  }

  retimeRetiringFades(durationMs: number): void {
    const retiring = [...this.retiring];
    for (const [el, frame] of retiring) {
      window.cancelAnimationFrame(frame);
      this.retiring.delete(el);
    }
    for (const [el] of retiring) {
      this.retire(el, durationMs);
    }
  }

  /** Moves the playhead, now or as soon as the element can be moved. */
  seek(positionMs: number): void {
    const preview = this.previews.get(this.el)?.preview;
    if (preview) {
      preview.seek(positionMs);
      return;
    }
    const ms = Math.max(positionMs, 0);
    if (this.el.readyState >= HTMLMediaElement.HAVE_METADATA) {
      this.el.currentTime = ms / 1000;
      this.requestedMs = null;
      return;
    }
    this.requestedMs = ms;
  }

  /** `0` to `1`, straight onto the element. */
  setVolume(level: number): void {
    this.volume = Math.min(Math.max(level, 0), 1);
    this.el.volume = this.volume * (this.incoming?.factor ?? 1);
    this.previews.get(this.el)?.preview.syncVolume();
  }

  bypass(): void {
    if (this.previews.has(this.el)) return;
    if (this.cancelReplacement) return;
    const old = this.el;
    this.cancelReplacement = prepareDirectAudio(old, () => this.positionMs / 1000, () => {
      return this.el === old;
    }, (next) => {
      this.cancelReplacement = null;
      this.finishIncoming();
      const playing = !old.paused;
      const wasLoaded = this.elementLoaded;
      this.retire(old);
      this.el = next;
      this.listen(next);
      this.requestedMs = null;
      this.elementLoaded = next.readyState >= HTMLMediaElement.HAVE_METADATA;
      this.elementPlayed = playing;
      this.waitingAt = null;
      this.handlers.onElement?.(next, "created");
      if (playing && uiActive() && this.volume > 0) {
        const startedAt = performance.now();
        const incoming = { element: next, frame: 0, factor: 0 };
        this.incoming = incoming;
        const step = (now: number): void => {
          if (this.incoming !== incoming) return;
          incoming.factor = smoothstep(Math.min((now - startedAt) / FADE_MS, 1));
          next.volume = this.volume * incoming.factor;
          if (incoming.factor < 1) {
            incoming.frame = requestAnimationFrame(step);
          } else {
            this.incoming = null;
          }
        };
        incoming.frame = requestAnimationFrame(step);
      } else {
        next.volume = this.volume;
      }
      if (!wasLoaded && this.elementLoaded) this.handlers.onLoaded?.();
    }, () => { this.cancelReplacement = null; });
  }

  cancelBypass(): void {
    this.cancelReplacement?.();
    this.cancelReplacement = null;
  }

  private finishIncoming(): void {
    const incoming = this.incoming;
    if (!incoming) return;
    window.cancelAnimationFrame(incoming.frame);
    incoming.element.volume = this.volume;
    this.incoming = null;
  }

  /** A fresh, silent element, already listening. */
  private create(): HTMLAudioElement {
    const el = new Audio();
    el.preload = "metadata";
    el.volume = 0;
    el.crossOrigin = this.cors ? "anonymous" : null;

    this.listen(el);

    this.elementLoaded = false;
    this.elementPlayed = false;
    this.waitingAt = null;
    this.handlers.onElement?.(el, "created");
    return el;
  }

  private listen(el: HTMLAudioElement): void {
    el.addEventListener("ended", this.handleEnded);
    el.addEventListener("loadedmetadata", this.handleMetadata);
    el.addEventListener("durationchange", this.handleDuration);
    el.addEventListener("error", this.handleError);
    el.addEventListener("waiting", this.handleWaiting);
    el.addEventListener("playing", this.handlePlaying);
    el.addEventListener("pause", this.handlePause);
    el.addEventListener("seeking", this.handleInterrupted);
    el.addEventListener("timeupdate", this.handleTimeUpdate);
  }

  /** Takes a silent element, handing an audible one over to the cross-fade. */
  private swap(fadeOutMs = FADE_MS, fadeCurve: AutomixFadeCurve = "smoothstep"): void {
    if (!this.el.paused || this.previews.has(this.el) || this.handlers.shouldReplace?.(this.el)) {
      this.retire(this.el, fadeOutMs, fadeCurve);
      this.el = this.create();
      return;
    }
    this.el.volume = 0;
  }

  /** Fades an element out, then lets go of the file behind it. */
  private retire(el: HTMLAudioElement, durationMs = FADE_MS, fadeCurve: AutomixFadeCurve = "smoothstep"): void {
    this.forget(el);

    const from = el.volume;
    if ((el.paused && !this.previews.get(el)?.preview.playing) || from <= 0 || durationMs <= 0 || !uiActive()) {
      this.release(el);
      return;
    }

    const startedAt = performance.now();
    const step = (now: number): void => {
      const progress = Math.min((now - startedAt) / durationMs, 1);
      el.volume = from * automixFadeOutCurve(progress, fadeCurve);
      this.previews.get(el)?.preview.syncVolume();

      if (progress < 1) {
        this.retiring.set(el, requestAnimationFrame(step));
        return;
      }
      this.retiring.delete(el);
      this.release(el);
    };
    this.retiring.set(el, requestAnimationFrame(step));
  }

  /** Stops listening to an element that is on its way out. */
  private forget(el: HTMLAudioElement): void {
    el.removeEventListener("ended", this.handleEnded);
    el.removeEventListener("loadedmetadata", this.handleMetadata);
    el.removeEventListener("durationchange", this.handleDuration);
    el.removeEventListener("error", this.handleError);
    el.removeEventListener("waiting", this.handleWaiting);
    el.removeEventListener("playing", this.handlePlaying);
    el.removeEventListener("pause", this.handlePause);
    el.removeEventListener("seeking", this.handleInterrupted);
    el.removeEventListener("timeupdate", this.handleTimeUpdate);
  }

  private release(el: HTMLAudioElement): void {
    this.handlers.onElement?.(el, "retired");
    this.releasePreview(el);
    el.pause();
    el.removeAttribute("src");
    el.load();
    this.notifyRelease();
  }

  private releasePreview(el: HTMLAudioElement): void {
    const entry = this.previews.get(el);
    if (!entry) return;
    this.previews.delete(el);
    entry.preview.dispose();
  }

  private notifyRelease(): void {
    queueMicrotask(() => {
      for (const listener of this.releaseListeners) listener();
    });
  }

  private readonly handleMetadata = (): void => {
    this.elementLoaded = true;
    const requested = this.requestedMs;
    this.requestedMs = null;
    if (requested !== null && requested > 0) {
      this.el.currentTime = requested / 1000;
    }
    this.handlers.onLoaded?.();
  };

  private readonly handleDuration = (): void => {
    this.handlers.onLoaded?.();
  };

  private readonly handleEnded = (): void => {
    this.handlers.onEnded?.();
  };

  private readonly handleWaiting = (): void => {
    if (this.elementPlayed && !this.el.paused && !this.el.seeking && this.waitingAt === null) {
      this.waitingAt = performance.now();
    }
  };

  private readonly handlePlaying = (): void => {
    const waitingAt = this.waitingAt;
    this.waitingAt = null;
    this.elementPlayed = true;
    this.handlers.onPlaying?.();
    if (waitingAt !== null) {
      const elapsed = performance.now() - waitingAt;
      if (elapsed >= REPORT_BUFFERING_MS) {
        this.handlers.onBuffering?.(elapsed, this.el);
      }
    }
  };

  private readonly handleInterrupted = (): void => {
    this.waitingAt = null;
  };

  private readonly handlePause = (): void => {
    this.handleInterrupted();
    this.handlers.onPause?.();
  };

  private readonly handleTimeUpdate = (): void => {
    for (const listener of this.timeListeners) {
      listener();
    }
  };

  private readonly handleError = (): void => {
    if (this.cors && !this.elementLoaded) {
      this.handlers.onCorsRefused?.();
      return;
    }
    this.handlers.onError?.();
  };
}

/** Prepares a separate element while the original continues to play. */
export function prepareDirectAudio(
  original: HTMLAudioElement,
  position: () => number,
  valid: () => boolean,
  ready: (element: HTMLAudioElement) => void,
  failed: () => void,
): () => void {
  const element = new Audio();
  const controller = new AbortController();
  let finished = false;
  element.preload = "auto";
  element.crossOrigin = original.crossOrigin;
  element.volume = 0;

  const release = (): void => {
    element.pause();
    element.removeAttribute("src");
    element.load();
  };
  const cancel = (): void => {
    if (finished) return;
    finished = true;
    controller.abort();
    release();
  };
  const wait = (event: string): Promise<void> => new Promise((resolve, reject) => {
    const cleanup = (): void => {
      element.removeEventListener(event, success);
      element.removeEventListener("error", failure);
      controller.signal.removeEventListener("abort", failure);
    };
    const success = (): void => { cleanup(); resolve(); };
    const failure = (): void => { cleanup(); reject(new Error("Audio replacement cancelled")); };
    element.addEventListener(event, success);
    element.addEventListener("error", failure);
    controller.signal.addEventListener("abort", failure);
    if (controller.signal.aborted) failure();
  });
  const seek = async (): Promise<void> => {
    const seconds = Math.max(0, position());
    if (Number.isFinite(seconds) && Math.abs(element.currentTime - seconds) > 0.01) {
      element.currentTime = seconds;
      if (element.seeking) await wait("seeked");
    }
  };
  const run = async (): Promise<void> => {
    await Promise.resolve();
    if (finished || !valid()) throw new Error("Audio replacement cancelled");
    const source = original.currentSrc || original.src;
    if (source) {
      element.src = source;
      if (element.readyState < HTMLMediaElement.HAVE_METADATA) await wait("loadedmetadata");
      await seek();
      if (!original.paused && !original.ended) {
        await element.play();
        await seek();
      }
    }
    if (finished || !valid()) throw new Error("Audio replacement cancelled");
    if (original.paused && !element.paused) element.pause();
    if (!original.paused && element.paused && source) {
      await element.play();
      await seek();
    }
    if (finished || !valid()) throw new Error("Audio replacement cancelled");
    finished = true;
    ready(element);
  };
  void run().catch(() => {
    if (finished) return;
    cancel();
    failed();
  });
  return cancel;
}

/** The asset URL for a library file, for anything outside the engine. */
export function assetUrl(path: string): string {
  return sourceUrl(path);
}

export function trackAudioPath(path: string, id: string, streamBase: string | null): string {
  if (!streamBase) return path;
  if (path.startsWith("content://")) return `${streamBase}/${encodeURIComponent(id)}`;
  const file = path.split(/[\\/]/).pop() ?? "";
  return `${streamBase}/${encodeURIComponent(id)}?file=${encodeURIComponent(file)}`;
}

/** The asset URL for a library file, or the bare path outside Tauri. */
function sourceUrl(path: string): string {
  if (path.startsWith("http://127.0.0.1:")) {
    return path;
  }
  try {
    return convertFileSrc(path);
  } catch {
    // `npm run dev` in a plain browser has no asset protocol.
    return path;
  }
}
