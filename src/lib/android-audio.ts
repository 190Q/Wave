import type { AudioCut, MediaType, NativePlaybackTrack, Playback } from "../types";
import { subscribeActivity, uiActive } from "./activity";
import { AudioEngine, type AudioEngineHandlers, type LoadOptions } from "./audio";

export interface NativeSnapshot {
  type: string;
  available: boolean;
  live: boolean;
  currentId: string | null;
  cursor?: number;
  path: string | null;
  positionMs: number;
  durationMs: number;
  playing: boolean;
  playback?: Playback;
  eqActive?: boolean;
  eqPreampDb?: number;
  commandId?: number;
}

export function nextForegroundCut(
  playback: { order: readonly string[]; cursor: number; repeat: string },
  findTrack: (id: string) => { audioCuts?: readonly AudioCut[]; audioCutError?: string | null } | undefined,
): boolean {
  const next = playback.cursor + 1 < playback.order.length
    ? playback.order[playback.cursor + 1]
    : playback.repeat === "all" ? playback.order[0] : undefined;
  const track = next ? findTrack(next) : undefined;
  return (track?.audioCuts?.length ?? 0) > 0 && track?.audioCutError == null;
}

declare global {
  interface Window {
    waveNativePlayback?: {
      postMessage(message: string): void;
      onmessage: ((event: MessageEvent<string>) => void) | null;
    };
  }
}

export class AndroidAudioEngine extends AudioEngine {
  private current: NativeSnapshot | null = null;
  private receivedAt = 0;
  private readonly nativeTimeListeners = new Set<() => void>();
  private readonly nativeReleaseListeners = new Set<() => void>();
  private readonly stateListeners = new Set<(state: NativeSnapshot) => void>();
  private connected: Promise<NativeSnapshot | null> | null = null;
  private commandId = 0;
  private readonly tracksByPath = new Map<string, {
    audioCuts: readonly AudioCut[]; sourceDurationMs?: number; audioCutError?: string | null; mediaType?: MediaType;
  }>();
  private nativeLoadedCuts: readonly AudioCut[] = [];
  private nativeLoadedSourceDurationMs: number | undefined;
  private cutEngine: AudioEngine | null = null;
  private cutPath: string | null = null;
  private cutSourcePath: string | null = null;
  private nativeQueue: object | null = null;
  private nativeNeedsQueue = false;
  private cutStart: { id: number; autoplay: boolean; timeout: number } | null = null;
  private pending: { id: number; path: string | null; positionMs: number; durationMs: number; playing: boolean; at: number } | null = null;

  constructor(
    private readonly nativeHandlers: AudioEngineHandlers,
    private readonly onNativeEnded: () => void,
    private readonly cutSource: (path: string) => string | null = (path) => path,
    private readonly onCutBackground: () => void = () => {},
  ) {
    super();
    document.addEventListener("visibilitychange", this.pauseCutIfHidden);
    subscribeActivity(this.pauseCutIfHidden);
  }

  connect(): Promise<NativeSnapshot | null> {
    if (this.connected) return this.connected;
    this.connected = new Promise((resolve) => {
      const bridge = window.waveNativePlayback;
      if (!bridge) {
        resolve(null);
        return;
      }
      let settled = false;
      const timeout = window.setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 5000);
      bridge.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data) as NativeSnapshot;
          if (message.type === "error") {
            if (this.cutPath !== null) return;
            this.pending = null;
            this.nativeHandlers.onError?.();
            return;
          }
          if (message.type === "ended") {
            if (this.cutPath !== null) return;
            this.onNativeEnded();
            return;
          }
          if (message.type !== "snapshot" && message.type !== "state") return;
          if (this.cutStart && message.commandId === this.cutStart.id) {
            const autoplay = this.cutStart.autoplay;
            this.cancelCutStart();
            if (autoplay && uiActive()) {
              void this.cutEngine?.play();
            } else if (autoplay) {
              this.nativeHandlers.onPause?.();
              this.onCutBackground();
            }
            return;
          }
          if (message.type === "snapshot" && !settled) {
            settled = true;
            window.clearTimeout(timeout);
            resolve(message);
          }
          if (this.cutPath !== null) return;
          if (this.pending) {
            if (message.commandId !== this.pending.id) return;
            this.pending = null;
          } else if (message.commandId !== undefined) {
            return;
          }
          this.current = message;
          this.receivedAt = performance.now();
          for (const listener of this.nativeTimeListeners) listener();
          if (message.type === "state") {
            for (const listener of this.stateListeners) listener(message);
          }
        } catch {
          // Ignore malformed messages from a disconnected bridge.
        }
      };
      this.send({ type: "connect" });
    });
    return this.connected;
  }

  onState(listener: (state: NativeSnapshot) => void): void {
    this.stateListeners.add(listener);
  }

  get usesNativePlayer(): boolean {
    return this.cutPath === null;
  }

  get positionPath(): string | null {
    return this.cutPath ?? this.pending?.path ?? this.current?.path ?? null;
  }

  send(message: object): void {
    if ((message as { type?: string }).type === "queue") {
      this.nativeQueue = message;
      if (this.cutPath !== null) return;
      this.nativeNeedsQueue = false;
    }
    window.waveNativePlayback?.postMessage(JSON.stringify(message));
  }

  rememberTracks(tracks: readonly NativePlaybackTrack[]): void {
    for (const track of tracks) {
      this.tracksByPath.set(track.path, {
        audioCuts: track.audioCuts ?? [],
        sourceDurationMs: track.sourceDurationMs,
        audioCutError: track.audioCutError,
        mediaType: track.mediaType,
      });
    }
  }

  override uses(path: string): boolean {
    if (this.cutPath !== null) return path === this.cutPath || path === this.cutSourcePath;
    return this.current?.path === path;
  }

  override onRelease(listener: () => void): () => void {
    this.nativeReleaseListeners.add(listener);
    return () => this.nativeReleaseListeners.delete(listener);
  }

  override get positionMs(): number {
    if (this.cutPath !== null) return this.cutEngine?.positionMs ?? 0;
    if (this.pending) {
      const elapsed = this.pending.playing ? Math.max(0, performance.now() - this.pending.at) : 0;
      const position = this.pending.positionMs + elapsed;
      return this.pending.durationMs > 0 ? Math.min(position, this.pending.durationMs) : position;
    }
    if (!this.current) return 0;
    const elapsed = this.current.playing ? Math.max(0, performance.now() - this.receivedAt) : 0;
    const position = this.current.positionMs + elapsed;
    return this.current.durationMs > 0 ? Math.min(position, this.current.durationMs) : position;
  }

  override get durationMs(): number {
    if (this.cutPath !== null) return this.cutEngine?.durationMs ?? 0;
    return this.pending?.durationMs ?? this.current?.durationMs ?? 0;
  }

  override get isPlaying(): boolean {
    if (this.cutPath !== null) return this.cutStart?.autoplay ?? this.cutEngine?.isPlaying ?? false;
    return this.pending?.playing ?? this.current?.playing ?? false;
  }

  override get element(): HTMLAudioElement {
    return this.cutPath !== null && this.cutEngine ? this.cutEngine.element : super.element;
  }

  override onTimeUpdate(listener: () => void): () => void {
    this.nativeTimeListeners.add(listener);
    return () => this.nativeTimeListeners.delete(listener);
  }

  override load(path: string, options: LoadOptions = {}): void {
    this.cancelCutStart();
    const hadCutPath = this.cutPath !== null;
    this.nativeLoadedCuts = options.audioCuts?.map((cut) => ({ ...cut })) ?? [];
    this.nativeLoadedSourceDurationMs = options.sourceDurationMs;
    this.tracksByPath.set(path, {
      audioCuts: this.nativeLoadedCuts, sourceDurationMs: this.nativeLoadedSourceDurationMs,
      audioCutError: options.audioCutError, mediaType: options.mediaType,
    });
    if (options.audioCutError == null && this.nativeLoadedCuts.length > 0) {
      const source = this.cutSource(path);
      this.cutEngine?.pause();
      this.cutEngine?.finishTransitions();
      this.cutPath = path;
      this.cutSourcePath = source;
      this.pending = null;
      this.current = null;
      this.nativeNeedsQueue = true;
      if (!source) {
        this.cutEngine?.unload();
        this.send({ type: "clear" });
        this.nativeHandlers.onError?.();
        return;
      }
      if (!this.cutEngine) {
        this.cutEngine = new AudioEngine(this.nativeHandlers);
        this.cutEngine.onRelease(() => {
          for (const listener of this.nativeReleaseListeners) listener();
        });
        this.cutEngine.onTimeUpdate(() => {
          for (const listener of this.nativeTimeListeners) listener();
        });
      }
      const autoplay = options.autoplay === true && uiActive();
      this.cutEngine.load(source, { ...options, autoplay: false });
      const id = ++this.commandId;
      const timeout = window.setTimeout(() => {
        if (this.cutStart?.id !== id) return;
        this.cancelCutStart();
        this.cutEngine?.unload();
        this.nativeHandlers.onError?.();
      }, 5000);
      this.cutStart = { id, autoplay, timeout };
      this.send({ type: "clear", commandId: id });
      if (options.autoplay && !autoplay) queueMicrotask(() => {
        if (this.cutPath !== path || uiActive()) return;
        this.nativeHandlers.onPause?.();
        this.onCutBackground();
      });
      return;
    }
    if (this.cutPath !== null) {
      this.cutEngine?.pause();
      this.cutEngine?.finishTransitions();
      this.cutEngine?.unload();
      this.cutPath = null;
      this.cutSourcePath = null;
    }
    const overlap = !hadCutPath && options.autoplay === true && options.overlap === true &&
      (options.fadeOutMs ?? 0) > 0 && this.pending === null && this.current?.playing === true;
    this.syncNativeQueue(path, options.positionMs ?? 0);
    this.nativeHandlers.onBeforeLoad?.();
    if (options.autoplay && !overlap) this.send({ type: "volume", volume: 0 });
    const positionMs = Math.round(Math.max(0, options.positionMs ?? 0));
    const commandId = ++this.commandId;
    this.pending = { id: commandId, path, positionMs, durationMs: 0, playing: options.autoplay ?? false, at: performance.now() };
    this.send({
      type: overlap ? "transition" : "load",
      path,
      positionMs,
      autoplay: options.autoplay ?? false,
      audioCuts: this.nativeLoadedCuts,
      sourceDurationMs: this.nativeLoadedSourceDurationMs,
      audioCutError: options.audioCutError,
      mediaType: options.mediaType,
      queueCursor: options.queueCursor,
      fadeOutMs: options.fadeOutMs,
      fadeCurve: options.fadeCurve,
      commandId,
    });
    for (const listener of this.nativeReleaseListeners) listener();
  }

  override reload(autoplay: boolean, positionMs: number): void {
    if (this.cutPath !== null) {
      if (this.cutStart) {
        this.cutStart.autoplay = autoplay && uiActive();
        this.cutEngine?.seek(positionMs);
        return;
      }
      this.cutEngine?.reload(autoplay && uiActive(), positionMs);
      return;
    }
    if (!autoplay) {
      this.pause();
      if (this.current?.path) this.seek(positionMs);
      return;
    }
    if (this.current?.path) {
      const track = this.tracksByPath.get(this.current.path);
      if (!track) {
        this.nativeHandlers.onError?.();
        return;
      }
      this.load(this.current.path, { autoplay, positionMs, ...track });
    }
  }

  override unload(): void {
    this.cancelCutStart();
    if (this.cutPath !== null) {
      this.cutEngine?.pause();
      this.cutEngine?.finishTransitions();
      this.cutEngine?.unload();
      this.cutPath = null;
      this.cutSourcePath = null;
    }
    this.pending = null;
    this.nativeLoadedCuts = [];
    this.nativeLoadedSourceDurationMs = undefined;
    this.send({ type: "clear" });
    this.nativeNeedsQueue = true;
    this.current = null;
    for (const listener of this.nativeReleaseListeners) listener();
  }

  override play(): Promise<void> {
    if (this.cutPath !== null) {
      if (!uiActive()) {
        this.nativeHandlers.onPause?.();
        this.onCutBackground();
        return Promise.resolve();
      }
      if (this.cutStart) {
        this.cutStart.autoplay = true;
        return Promise.resolve();
      }
      return this.cutEngine?.play() ?? Promise.resolve();
    }
    this.setPendingPlaying(true);
    this.send({ type: "play" });
    return Promise.resolve();
  }

  override pause(): void {
    if (this.cutPath !== null) {
      if (this.cutStart) this.cutStart.autoplay = false;
      this.cutEngine?.pause();
      return;
    }
    this.setPendingPlaying(false);
    this.send({ type: "pause" });
  }

  pauseForProfileSwitch(): void {
    if (this.cutPath === null) this.send({ type: "pause", rewind: false });
  }

  override seek(positionMs: number): void {
    if (this.cutPath !== null) {
      this.cutEngine?.seek(positionMs);
      for (const listener of this.nativeTimeListeners) listener();
      return;
    }
    const durationMs = this.durationMs;
    const playing = this.isPlaying;
    const commandId = ++this.commandId;
    const position = Math.round(Math.max(0, positionMs));
    this.pending = {
      id: commandId, path: this.positionPath, positionMs: position, durationMs, playing, at: performance.now(),
    };
    this.send({ type: "seek", positionMs: position, commandId });
  }

  private setPendingPlaying(playing: boolean): void {
    if (!this.pending) return;
    this.pending.positionMs = this.positionMs;
    this.pending.playing = playing;
    this.pending.at = performance.now();
  }

  override setVolume(level: number): void {
    if (this.cutPath !== null) {
      this.cutEngine?.setVolume(level);
      return;
    }
    if (this.current || this.pending) this.send({ type: "volume", volume: Math.min(Math.max(level, 0), 1) });
  }

  override finishTransitions(): void {
    this.cutEngine?.finishTransitions();
    if (this.cutPath === null) this.send({ type: "finishTransition" });
  }
  override enableCors(): void { this.cutEngine?.enableCors(); }
  override disableCors(): void { this.cutEngine?.disableCors(); }
  override bypass(): void { this.cutEngine?.bypass(); }
  override cancelBypass(): void { this.cutEngine?.cancelBypass(); }

  private readonly pauseCutIfHidden = (): void => {
    if (this.cutPath === null || uiActive() || !this.isPlaying) return;
    if (this.cutStart) this.cutStart.autoplay = false;
    this.cutEngine?.pause();
    this.nativeHandlers.onPause?.();
    this.onCutBackground();
  };

  private cancelCutStart(): void {
    if (!this.cutStart) return;
    window.clearTimeout(this.cutStart.timeout);
    this.cutStart = null;
  }

  private syncNativeQueue(path: string, positionMs: number): void {
    if (!this.nativeNeedsQueue || !this.nativeQueue) return;
    const queue = this.nativeQueue as {
      tracks?: { id: string; path: string }[];
      playback?: { order?: string[]; cursor?: number; positionMs?: number };
    };
    const id = queue.tracks?.find((track) => track.path === path)?.id;
    const savedCursor = queue.playback?.cursor;
    const cursor = id === undefined ? -1 : savedCursor !== undefined && queue.playback?.order?.[savedCursor] === id
      ? savedCursor : queue.playback?.order?.indexOf(id) ?? -1;
    this.send(cursor < 0 ? this.nativeQueue : {
      ...this.nativeQueue,
      playback: { ...queue.playback, cursor, positionMs },
    });
  }
}
