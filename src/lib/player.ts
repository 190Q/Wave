import type { AudioCut, AutomixFadeCurve, MediaType, Playback, RepeatMode, ShuffleMode, Track } from "../types";
import { subscribeActivity, uiActive } from "./activity";
import type { AudioEngine } from "./audio";
import { automixCurve, automixFadeOutCurve, type ResolvedTransition } from "./automix";
import { isAndroidPlatform } from "./device";
import { FADE_MS } from "./fade";
import { shuffledOrder, shuffleInPlace } from "./shuffle";

export interface PlayerSnapshot {
  sourceId: string | null;
  sourceName: string;
  sourceOrder: readonly string[];
  order: readonly string[];
  queueRevision: number;
  cursor: number;
  travel: number;
  currentId: string | null;
  positionMs: number;
  durationMs: number;
  playing: boolean;
  shuffle: boolean;
  repeat: RepeatMode;
  volume: number;
  muted: boolean;
}

/** What the player needs to know about a track to play it. */
export interface PlayerSource {
  path: string;
  durationMs: number;
  sourceDurationMs?: number;
  audioCuts?: readonly AudioCut[];
  audioCutError?: string | null;
  mediaType?: MediaType;
  /** The loudness gain, `1` for a song that has not been measured. */
  gain: number;
}

type PlayerChange = "state" | "volume";
type ChangeListener = (snapshot: PlayerSnapshot, change: PlayerChange) => void;
type ProgressListener = (positionMs: number, durationMs: number) => void;
type ListeningListener = (elapsedMs: number) => void;
type SeekListener = () => void;

export const MIN_VOLUME = 0;
export const MAX_VOLUME = 100;
export const MAX_GAIN = 0.7;
export const SEEK_STEP_MS = 10_000;

/** How close to the end counts as the end, for restarting a finished track. */
const END_SLACK_MS = 200;

const CLOCK_LEAD_MS = 400;
const MEDIA_CLOCK_SLACK_MS = 250;

export class Player {
  private readonly engine: AudioEngine;
  private readonly sourceOf: (trackId: string) => PlayerSource | undefined;

  /** The collection as it was handed to us, before shuffling. */
  private sourceOrder: string[] = [];
  private sourceId: string | null = null;
  private sourceName = "";

  /** The order tracks are actually played in. */
  private order: string[] = [];
  private cursor = 0;

  /** Bumped whenever the queue moves. */
  private orderRevision = 0;

  private travel = 0;

  /** The track the element is holding, so it is only loaded once. */
  private loadedId: string | null = null;
  private trimmedEnd: { trackId: string; positionMs: number } | null = null;

  /** The position the element last reported, and the moment it did. */
  private reportedMs = 0;
  private reportedAt = 0;
  private listenedPositionMs = 0;
  private listenedAt = 0;

  private playing = false;
  private pendingNativeState: boolean | null = null;
  private resumeAfterInterruption = false;
  private pauseRewindPosition: number | null = null;
  private shuffle = false;
  private repeat: RepeatMode = "off";

  /** What the user asked for, `0` to `100`. */
  private volume = 70;
  private muted = false;
  /** What the element is actually at, `0` to `1`, while the transport fades. */
  private level = 0;

  private fade: { from: number; to: number; startedAt: number; durationMs: number; curve: AutomixFadeCurve } | null = null;
  private fadeFrame: number | null = null;
  private progressFrame: number | null = null;
  private transitionTimer: number | null = null;
  private automaticTransitionKey: string | null = null;

  private readonly changeListeners = new Set<ChangeListener>();
  private readonly progressListeners = new Set<ProgressListener>();
  private readonly listeningListeners = new Set<ListeningListener>();
  private readonly seekListeners = new Set<SeekListener>();
  private readonly queueListeners = new Set<() => void>();

  constructor(
    engine: AudioEngine,
    sourceOf: (trackId: string) => PlayerSource | undefined,
    private readonly sourceError?: (message: string) => void,
    private readonly rewindOnPause?: (trackId: string, durationMs: number) => number,
    private readonly stepChapter?: (direction: number) => boolean,
    private readonly allowPlaybackModes?: (trackId: string) => boolean,
    private readonly shuffleMode: () => ShuffleMode = () => "no-repeats",
    private readonly trackOf: (trackId: string) => Track | undefined = () => undefined,
    private readonly transitionPolicy?: (
      fromId: string,
      toId: string,
      trigger: "automatic" | "manual" | "queue",
      shuffled: boolean,
    ) => ResolvedTransition | undefined,
    private readonly onTrimmedEnd?: () => void,
  ) {
    this.engine = engine;
    this.sourceOf = sourceOf;
    this.applyLevel();
    document.addEventListener("visibilitychange", this.settleLevelIfHidden);
    subscribeActivity(this.settleLevelIfHidden);
    this.engine.onTimeUpdate(() => {
      if (this.maybeEndAtTrim()) return;
      if (uiActive()) {
        this.maybeStartAutomaticTransition();
        this.emitProgress();
      }
    });
  }

  refreshCurrentSource(positionMs?: number): void {
    if (!this.currentId) {
      return;
    }
    const position = Math.min(positionMs ?? this.engine.positionMs, this.sourceOf(this.currentId)?.durationMs ?? 0);
    this.loadCurrent(this.playing, position);
    this.emitChange();
    this.emitProgress();
  }

  followNative(trackId: string, playing: boolean, cursor?: number): void {
    const index = cursor !== undefined && this.order[cursor] === trackId ? cursor : this.order.indexOf(trackId);
    if (index < 0) return;
    const error = this.sourceOf(trackId)?.audioCutError;
    if (error != null) {
      if (!playing && !this.playing && this.loadedId === null) return;
      this.engine.unload();
      this.loadedId = null;
      this.playing = false;
      this.pendingNativeState = null;
      this.stopFade();
      this.level = 0;
      this.sourceError?.(error);
      this.emitChange();
      this.emitProgress();
      return;
    }
    if (this.pendingNativeState !== null) {
      if (trackId !== this.currentId || this.pendingNativeState !== playing) return;
      this.pendingNativeState = null;
    }
    const changed = this.cursor !== index || this.playing !== playing;
    if (!changed) return;
    this.moveCursor(index);
    this.loadedId = trackId;
    this.playing = playing;
    this.resumeAfterInterruption = false;
    this.stopFade();
    this.level = this.targetLevel();
    this.startClock();
    this.emitChange();
    this.emitProgress();
  }

  onChange(listener: ChangeListener): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  onProgress(listener: ProgressListener): () => void {
    this.progressListeners.add(listener);
    this.syncProgressClock();
    return () => {
      this.progressListeners.delete(listener);
      this.syncProgressClock();
    };
  }

  onSeek(listener: SeekListener): () => void {
    this.seekListeners.add(listener);
    return () => this.seekListeners.delete(listener);
  }

  onBeforeQueueChange(listener: () => void): () => void {
    this.queueListeners.add(listener);
    return () => this.queueListeners.delete(listener);
  }

  setTrimmedEndMs(trackId: string, positionMs: number | null): void {
    if (this.currentId !== trackId) return;
    if (positionMs === null) {
      if (this.trimmedEnd?.trackId !== trackId) return;
      this.trimmedEnd = null;
    } else {
      const duration = this.engine.durationMs || this.sourceOf(trackId)?.durationMs || positionMs;
      const end = Math.min(Math.max(positionMs, 0), duration);
      if (!Number.isFinite(end) || end <= 0 || end >= duration) return;
      if (this.trimmedEnd?.trackId === trackId && this.trimmedEnd.positionMs === end) return;
      this.trimmedEnd = { trackId, positionMs: end };
    }
    if (this.maybeEndAtTrim()) return;
    this.emitChange();
    this.emitProgress();
  }

  get currentId(): string | null {
    return this.order[this.cursor] ?? null;
  }

  get currentDurationMs(): number {
    const measured = this.engine.durationMs;
    const id = this.currentId;
    const duration = measured > 0 ? measured : id ? (this.sourceOf(id)?.durationMs ?? 0) : 0;
    return this.trimmedEnd?.trackId === id
      ? Math.min(duration || this.trimmedEnd.positionMs, this.trimmedEnd.positionMs)
      : duration;
  }

  get positionMs(): number {
    if (!this.currentId) {
      return 0;
    }
    return this.followedPosition(performance.now());
  }

  get hasQueue(): boolean {
    return this.order.length > 0;
  }

  snapshot(): PlayerSnapshot {
    return {
      sourceId: this.sourceId,
      sourceName: this.sourceName,
      sourceOrder: this.sourceOrder,
      order: this.order,
      queueRevision: this.orderRevision,
      cursor: this.cursor,
      travel: this.travel,
      currentId: this.currentId,
      positionMs: this.positionMs,
      durationMs: this.currentDurationMs,
      playing: this.playing,
      shuffle: this.shuffle,
      repeat: this.repeat,
      volume: Math.round(this.volume),
      muted: this.muted,
    };
  }

  /** Replaces the queue, keeping playback unless a state is requested. */
  setQueue(
    sourceId: string | null, sourceName: string, trackIds: string[], startTrackId?: string,
    playing = this.playing,
  ): void {
    for (const listener of this.queueListeners) listener();
    this.sourceId = sourceId;
    this.sourceName = sourceName;
    this.sourceOrder = [...trackIds];

    const keep = startTrackId && trackIds.includes(startTrackId) ? startTrackId : (trackIds[0] ?? null);
    this.rebuildOrder(keep);

    this.playing = playing;
    this.loadCurrent(this.playing);
    this.emitChange();
    this.emitProgress();
  }

  adoptSource(trackIds: string[]): void {
    const held = new Set(this.sourceOrder);
    const arrived = trackIds.filter((id) => !held.has(id));
    if (arrived.length === 0) {
      return;
    }

    // Anything queued by hand that the collection does not hold stays on the end.
    const extra = this.sourceOrder.filter((id) => !trackIds.includes(id));
    this.sourceOrder = [...trackIds, ...extra];

    const current = this.currentId;
    if (this.shuffle && this.modesAllowed()) {
      if (this.shuffleMode() === "no-repeats") {
        const fresh = [...arrived];
        shuffleInPlace(fresh);
        this.order = [...this.order, ...fresh];
      } else {
        this.rebuildOrder(current);
      }
    } else {
      this.order = [...this.sourceOrder];
    }

    const found = current ? this.order.indexOf(current) : -1;
    this.cursor = found >= 0 ? found : 0;

    this.orderRevision += 1;
    this.emitChange();
    this.emitProgress();
  }

  restore(playback: Playback, native?: { playing: boolean }, preserveCurrent = false): void {
    const order = playback.order.length > 0 ? playback.order : playback.sourceOrder;
    if (order.length === 0) {
      return;
    }

    const cursor = Math.min(Math.max(playback.cursor, 0), order.length - 1);
    const keepCurrent = preserveCurrent && this.loadedId !== null &&
      this.loadedId === this.currentId && this.loadedId === order[cursor];
    for (const listener of this.queueListeners) listener();
    this.sourceId = playback.sourceId;
    this.sourceName = playback.sourceName;
    this.sourceOrder = [...playback.sourceOrder];
    this.order = [...order];
    this.cursor = cursor;
    this.shuffle = playback.shuffle;
    this.repeat = playback.repeat === "all" ? "all" : "off";
    this.muted = playback.muted;
    if (this.shuffle && this.sourceOrder.length > 0 && !this.modesAllowed()) this.rebuildOrder(this.currentId);
    this.sampleListening();
    if (!keepCurrent) {
      this.playing = native?.playing ?? false;
      this.pendingNativeState = null;
      this.resumeAfterInterruption = false;
      this.stopFade();
      const error = this.currentId ? this.sourceOf(this.currentId)?.audioCutError : null;
      if (native && error != null) {
        this.loadedId = null;
        this.playing = false;
        this.level = 0;
        this.engine.unload();
        this.sourceError?.(error);
      } else if (native) {
        this.loadedId = this.currentId;
        this.level = this.targetLevel();
        this.startClock();
      } else {
        this.level = 0;
        this.applyLevel();
        this.loadCurrent(false, Math.max(playback.positionMs, 0));
      }
    }
    this.orderRevision += 1;
    this.emitChange();
    this.emitProgress();
  }

  /** Jumps to a track that is already in the queue and starts playing it. */
  playTrack(trackId: string): void {
    const index = this.order.indexOf(trackId);
    this.playAt(index);
  }

  playAt(index: number): void {
    if (index < 0 || index >= this.order.length) return;
    const transition = this.transitionTo(this.order[index], "queue");
    this.switchTo(index, transition, 0, true);
  }

  moveTo(trackId: string): void {
    const index = this.order.indexOf(trackId);
    this.moveToIndex(index);
  }

  moveToIndex(index: number): void {
    if (index < 0 || index >= this.order.length) return;
    const transition = this.transitionTo(this.order[index], "queue");
    this.switchTo(index, transition, 0, this.playing);
  }

  play(): void {
    if (!this.hasQueue || this.playing) {
      return;
    }
    this.engine.retimeRetiringFades?.(FADE_MS);
    this.finishPauseRewind();
    if (this.pendingNativeState === false && this.engine.isPlaying) this.engine.pause();
    this.resumeAfterInterruption = false;
    this.playing = true;
    this.pendingNativeState = true;

    if (this.loadedId !== this.currentId) {
      this.loadCurrent(true);
    } else {
      if (this.atEnd()) {
        this.engine.seek(0);
      }
      void this.engine.play();
      this.startClock();
      this.startFade(this.targetLevel(), FADE_MS, "smoothstep");
    }

    this.emitChange();
  }

  refreshShuffle(): void {
    if (!this.shuffle || !this.hasQueue || !this.modesAllowed()) return;
    this.rebuildOrder(this.currentId);
    this.emitChange();
  }

  onListening(listener: ListeningListener): () => void {
    this.listeningListeners.add(listener);
    return () => this.listeningListeners.delete(listener);
  }

  sampleListening(): void {
    const at = performance.now();
    const position = this.engine.positionMs;
    const elapsed = Math.max(0, at - this.listenedAt);
    const advanced = position - this.listenedPositionMs;
    const element = this.engine.element;
    const heard = this.playing && !element.seeking && (this.engine.isPlaying || element.ended) &&
      advanced > 0 && advanced <= elapsed + MEDIA_CLOCK_SLACK_MS ? advanced : 0;
    this.listenedPositionMs = position;
    this.listenedAt = at;
    for (const listener of this.listeningListeners) {
      listener(heard);
    }
  }

  private resetListeningClock(): void {
    this.listenedPositionMs = this.engine.positionMs;
    this.listenedAt = performance.now();
  }

  pause(rewindOnPause = true): void {
    this.cancelScheduledTransition(true);
    const interrupted = this.resumeAfterInterruption || (this.playing && !this.engine.isPlaying);
    this.resumeAfterInterruption = false;
    if (!this.playing) {
      if (interrupted) this.cancelInterruptedPlayback();
      return;
    }
    this.engine.retimeRetiringFades?.(FADE_MS);
    this.sampleListening();
    const rewind = rewindOnPause && this.currentId ? this.rewindOnPause?.(this.currentId, this.currentDurationMs) ?? 0 : 0;
    this.pauseRewindPosition = rewind > 0 ? Math.max(0, this.engine.positionMs - rewind) : null;
    this.playing = false;
    this.pendingNativeState = false;
    if (interrupted) {
      this.cancelInterruptedPlayback();
      this.finishPauseRewind();
    } else {
      this.startFade(0, FADE_MS, "smoothstep");
    }
    this.emitChange();
  }

  pauseForInterruption(): void {
    if (!this.playing) {
      return;
    }
    this.cancelScheduledTransition(true);
    this.sampleListening();
    this.playing = false;
    this.resumeAfterInterruption = true;
    this.stopFade();
    this.level = this.targetLevel();
    this.applyLevel();
    this.emitChange();
    this.emitProgress();
  }

  handlePaused(): void {
    if (!this.engine.isPlaying && !this.engine.element.ended) {
      this.pauseForInterruption();
    }
  }

  private cancelInterruptedPlayback(): void {
    const position = this.engine.positionMs;
    this.stopFade();
    this.level = 0;
    this.engine.reload(false, position);
    this.resetListeningClock();
  }

  handlePlaying(): void {
    if (this.playing || !this.engine.isPlaying) {
      return;
    }
    if (!this.resumeAfterInterruption) {
      if (this.fade === null) this.engine.pause();
      return;
    }
    this.resumeAfterInterruption = false;
    this.playing = true;
    this.startClock();
    this.stopFade();
    this.level = this.targetLevel();
    this.applyLevel();
    this.emitChange();
  }

  toggle(): void {
    if (this.playing) {
      this.pause();
    } else {
      this.play();
    }
  }

  finishTransitions(): void {
    this.cancelScheduledTransition(true);
    this.engine.finishTransitions();
    this.stopFade();
    this.level = this.targetLevel();
    this.applyLevel();
    this.settleFade();
  }

  next(): void {
    if (!this.hasQueue) {
      return;
    }
    if (this.stepChapter?.(1)) return;
    this.advance("manual");
  }

  private modesAllowed(): boolean {
    return !this.currentId || (this.allowPlaybackModes?.(this.currentId) ?? true);
  }

  reconcilePlaybackModes(previouslyAllowed: boolean): void {
    if (this.shuffle && this.hasQueue && previouslyAllowed !== this.modesAllowed()) {
      this.rebuildOrder(this.currentId);
      this.emitChange();
    }
  }

  private advance(trigger: "automatic" | "manual" = "manual"): void {
    if (this.cursor + 1 < this.order.length) {
      const index = this.cursor + 1;
      const transition = this.transitionTo(this.order[index], trigger);
      this.switchTo(index, transition, 1, true);
    } else if (this.repeat === "all" && this.modesAllowed()) {
      const transition = this.transitionTo(this.order[0], trigger);
      this.switchTo(0, transition, 1, true);
    }
  }

  previous(): void {
    if (!this.hasQueue) {
      return;
    }
    if (this.stepChapter?.(-1)) return;
    if (this.cursor > 0) {
      const index = this.cursor - 1;
      const transition = this.transitionTo(this.order[index], "manual");
      this.switchTo(index, transition, -1, true);
    } else if (this.repeat === "all" && this.modesAllowed()) {
      const index = this.order.length - 1;
      const transition = this.transitionTo(this.order[index], "manual");
      this.switchTo(index, transition, -1, true);
    }
  }

  seek(positionMs: number): void {
    this.cancelScheduledTransition(true);
    this.pauseRewindPosition = null;
    if (!this.playing && this.engine.isPlaying) this.engine.pause();
    this.sampleListening();
    const duration = this.currentDurationMs;
    const limit = duration > 0 ? duration : positionMs;
    this.engine.seek(Math.min(Math.max(positionMs, 0), limit));
    this.resetListeningClock();
    this.emitProgress();
    for (const listener of this.seekListeners) {
      listener();
    }
  }

  seekFraction(fraction: number): void {
    const duration = this.currentDurationMs;
    if (duration <= 0) {
      return;
    }
    this.seek(duration * Math.min(Math.max(fraction, 0), 1));
  }

  setShuffle(on: boolean): void {
    if (this.shuffle === on || !this.modesAllowed()) {
      return;
    }
    const keep = this.currentId;
    this.shuffle = on;
    this.rebuildOrder(keep);
    this.emitChange();
  }

  /** Sets repeat to an exact mode, which is what the API asks for. */
  setRepeat(mode: RepeatMode): void {
    if (this.repeat === mode || !this.modesAllowed()) {
      return;
    }
    this.repeat = mode;
    this.emitChange();
  }

  cycleRepeat(): void {
    this.setRepeat(this.repeat === "off" ? "all" : "off");
  }

  setVolume(volume: number): void {
    const wasMuted = this.muted;
    this.volume = Math.min(Math.max(volume, MIN_VOLUME), MAX_VOLUME);
    if (this.volume > 0) {
      this.muted = false;
    }
    this.retarget();
    this.emitChange(this.muted === wasMuted ? "volume" : "state");
  }

  /** Re-reads the current song's gain, for a reading that arrived mid-song. */
  refreshGain(): void {
    this.retarget();
  }

  toggleMute(): void {
    this.muted = !this.muted;
    if (this.resumeAfterInterruption) {
      this.retarget();
    } else {
      this.startFade(this.targetLevel());
    }
    this.emitChange();
  }

  /** Adds a track to the end of the queue, e.g. "play next" from a card menu. */
  appendToQueue(trackId: string): void {
    if (this.order.includes(trackId)) {
      return;
    }
    this.cancelScheduledTransition(true);
    this.order.push(trackId);
    if (!this.sourceOrder.includes(trackId)) this.sourceOrder.push(trackId);
    this.orderRevision += 1;
    this.emitChange();
  }

  /** Inserts a track after the current one, moving it there if it is already queued. */
  insertAfterCurrent(trackId: string): void {
    if (trackId === this.currentId || this.order[this.cursor + 1] === trackId) {
      return;
    }
    this.cancelScheduledTransition(true);
    const nextOccurrence = this.order.indexOf(trackId, this.cursor + 1);
    const existingIndex = nextOccurrence >= 0 ? nextOccurrence : this.order.indexOf(trackId);
    if (existingIndex >= 0) {
      this.order.splice(existingIndex, 1);
      if (existingIndex < this.cursor) this.cursor -= 1;
    } else if (!this.sourceOrder.includes(trackId)) {
      this.sourceOrder.push(trackId);
    }
    this.order.splice(this.cursor + 1, 0, trackId);
    this.orderRevision += 1;
    this.emitChange();
  }

  removeFromQueue(trackId: string): void {
    if (!this.order.includes(trackId) && !this.sourceOrder.includes(trackId)) {
      return;
    }
    this.cancelScheduledTransition(true);
    const previouslyAllowed = this.modesAllowed();
    const wasCurrent = this.currentId === trackId;
    if (wasCurrent) {
      this.sampleListening();
    }
    const remainingBefore = this.order.slice(0, this.cursor).filter((id) => id !== trackId).length;
    this.order = this.order.filter((id) => id !== trackId);
    this.sourceOrder = this.sourceOrder.filter((id) => id !== trackId);

    if (this.order.length === 0) {
      this.cursor = 0;
      this.playing = false;
      this.loadCurrent(false);
    } else {
      this.cursor = Math.min(remainingBefore, this.order.length - 1);
      if (wasCurrent) {
        if (this.shuffle && previouslyAllowed !== this.modesAllowed()) this.rebuildOrder(this.currentId);
        this.loadCurrent(this.playing);
      }
    }
    this.orderRevision += 1;
    this.emitChange();
    this.emitProgress();
  }

  /** The track ran out: move on, or stop at the end of the queue. */
  handleEnded(): void {
    if (this.cursor + 1 < this.order.length || (this.repeat === "all" && this.modesAllowed())) {
      this.advance("automatic");
    } else {
      this.finish();
    }
  }

  /**
   * Asks for the current track again, for a change that only takes effect when
   * a load starts. The playing state comes from the player rather than from the
   * element, so a load that failed still comes back playing.
   */
  reloadCurrent(): void {
    if (!this.currentId) {
      return;
    }

    this.cancelScheduledTransition(true);
    const position = this.engine.positionMs;
    this.sampleListening();
    this.resumeAfterInterruption = false;
    this.stopFade();
    this.level = 0;
    this.engine.reload(this.playing, position);
    this.resetListeningClock();

    if (this.playing) {
      this.startClock();
      this.startFade(this.targetLevel());
    }
  }

  /** Metadata arrived, so the duration and the seeked position are real now. */
  handleLoaded(): void {
    this.emitChange();
    this.emitProgress();
  }

  /** The current track could not be played. */
  handleError(): void {
    this.cancelScheduledTransition(false);
    this.sampleListening();
    this.stopFade();
    this.playing = false;
    this.pendingNativeState = null;
    this.resumeAfterInterruption = false;
    this.level = 0;
    this.applyLevel();
    this.loadedId = null;
    this.emitChange();
  }

  private moveCursor(index: number): void {
    this.automaticTransitionKey = null;
    const previouslyAllowed = this.modesAllowed();
    this.cursor = index;
    if (this.trimmedEnd?.trackId !== this.currentId) this.trimmedEnd = null;
    if (this.shuffle && previouslyAllowed !== this.modesAllowed()) {
      this.rebuildOrder(this.currentId);
    }
  }

  private rebuildOrder(keepId: string | null): void {
    if (this.shuffle && (!keepId || (this.allowPlaybackModes?.(keepId) ?? true))) {
      this.order = shuffledOrder(this.sourceOrder, keepId, this.shuffleMode(), this.trackOf);
    } else {
      this.order = [...this.sourceOrder];
    }

    const found = keepId ? this.order.indexOf(keepId) : 0;
    this.cursor = found >= 0 ? found : 0;
    this.orderRevision += 1;
  }

  private loadCurrent(autoplay: boolean, positionMs = 0, transition?: ResolvedTransition): void {
    this.cancelScheduledTransition(false);
    this.automaticTransitionKey = null;
    this.sampleListening();
    this.pauseRewindPosition = null;
    const id = this.currentId;
    const source = id ? this.sourceOf(id) : undefined;

    this.stopFade();
    this.level = 0;
    this.resumeAfterInterruption = false;

    if (!id || !source) {
      this.loadedId = null;
      this.playing = false;
      this.engine.unload();
      this.resetListeningClock();
      return;
    }

    if (source.audioCutError != null) {
      this.loadedId = null;
      this.pendingNativeState = null;
      this.playing = false;
      this.engine.unload();
      this.resetListeningClock();
      this.sourceError?.(source.audioCutError);
      return;
    }

    this.loadedId = id;
    this.pendingNativeState = autoplay;
    const transitionFadeOutMs = transition?.mode === "none" ? 0
      : transition?.enabled ? transition.fadeOutMs : FADE_MS;
    const transitionCurve = transition?.enabled ? transition.curve : "smoothstep";
    this.engine.load(source.path, {
      autoplay, positionMs, audioCuts: source.audioCuts,
      sourceDurationMs: source.sourceDurationMs, audioCutError: source.audioCutError,
      mediaType: source.mediaType, queueCursor: this.cursor,
      ...(transition ? {
        overlap: transition.enabled && transition.type !== "fade-then-cut",
        fadeOutMs: transitionFadeOutMs,
        fadeCurve: transitionCurve,
      } : {}),
    });
    this.resetListeningClock();

    if (autoplay) {
      this.startClock();
      this.startFade(
        this.targetLevel(),
        transition?.mode === "none" ? 0 : transition?.enabled ? transition.fadeInMs : FADE_MS,
        transitionCurve,
      );
    }
  }

  /** Starts the current track from its head, keeping the playing state. */
  private startCurrent(transition?: ResolvedTransition): void {
    this.playing = true;
    this.pendingNativeState = true;
    this.loadCurrent(true, 0, transition);
    this.emitChange();
    this.emitProgress();
  }

  private switchTo(index: number, transition: ResolvedTransition | undefined, travel: number, autoplay: boolean): void {
    this.sampleFadeLevel();
    const fromId = this.currentId;
    const toId = this.order[index];
    const activeTransition = autoplay && this.playing && this.engine.isPlaying && fromId !== toId
      ? transition
      : undefined;
    const remainingMs = Math.max(0, this.currentDurationMs - this.positionMs);
    const fadeOutMs = activeTransition ? Math.min(activeTransition.fadeOutMs, remainingMs) : 0;
    if (
      activeTransition?.enabled && this.level > 0 &&
      activeTransition.type === "fade-then-cut" && fadeOutMs > 0 &&
      fromId && fromId !== toId
    ) {
      this.cancelScheduledTransition(true);
      const fromCursor = this.cursor;
      const revision = this.orderRevision;
      this.startFade(0, fadeOutMs, activeTransition.curve);
      let timer: number;
      timer = window.setTimeout(() => {
        if (this.transitionTimer !== timer) return;
        this.transitionTimer = null;
        const stillCurrent = this.currentId === fromId && this.cursor === fromCursor &&
          this.orderRevision === revision && this.order[index] === toId && this.playing;
        if (!stillCurrent) {
          this.automaticTransitionKey = null;
          if (this.currentId === fromId && this.playing) this.startFade(this.targetLevel());
          return;
        }

        this.automaticTransitionKey = null;
        this.stopFade();
        this.level = 0;
        this.applyLevel();
        this.moveCursor(index);
        this.travel += travel;
        this.startCurrent(activeTransition);
      }, fadeOutMs);
      this.transitionTimer = timer;
      return;
    }

    this.cancelScheduledTransition(true);
    this.moveCursor(index);
    this.travel += travel;
    if (autoplay) {
      this.startCurrent(activeTransition);
    } else {
      this.loadCurrent(false, 0, activeTransition);
      this.emitChange();
      this.emitProgress();
    }
  }

  private finish(): void {
    this.stopFade();
    this.playing = false;
    this.pendingNativeState = false;
    this.resumeAfterInterruption = false;
    this.level = 0;
    this.applyLevel();
    this.engine.pause();
    this.emitChange();
    this.emitProgress();
  }

  private atEnd(): boolean {
    const duration = this.currentDurationMs;
    return duration > 0 && this.engine.positionMs >= duration - END_SLACK_MS;
  }

  private transitionTo(
    toId: string,
    trigger: "automatic" | "manual" | "queue",
  ): ResolvedTransition | undefined {
    const fromId = this.currentId;
    return fromId && fromId !== toId
      ? this.transitionPolicy?.(fromId, toId, trigger, this.shuffle)
      : undefined;
  }

  private maybeStartAutomaticTransition(): void {
    const fromId = this.currentId;
    if (!this.playing || !fromId || this.transitionTimer !== null) return;
    const toId = this.cursor + 1 < this.order.length
      ? this.order[this.cursor + 1]
      : this.repeat === "all" && this.modesAllowed() ? this.order[0] : undefined;
    if (!toId) return;
    const transition = this.transitionTo(toId, "automatic");
    if (!transition?.enabled) return;
    const duration = this.currentDurationMs;
    const fadeLead = transition.type === "fade-then-cut"
      ? transition.fadeOutMs : Math.max(transition.fadeInMs, transition.fadeOutMs);
    if (duration <= 0 || duration - this.positionMs > Math.max(fadeLead, transition.leadMs)) return;
    const key = `${fromId}:${toId}:${this.orderRevision}`;
    if (this.automaticTransitionKey === key) return;
    this.automaticTransitionKey = key;
    this.advance("automatic");
  }

  private maybeEndAtTrim(): boolean {
    const end = this.trimmedEnd;
    if (!end || end.trackId !== this.currentId || !this.playing || this.engine.positionMs < end.positionMs) {
      return false;
    }
    this.onTrimmedEnd?.();
    this.handleEnded();
    return true;
  }

  private cancelScheduledTransition(restoreLevel: boolean): void {
    if (this.transitionTimer === null) return;
    window.clearTimeout(this.transitionTimer);
    this.transitionTimer = null;
    this.automaticTransitionKey = null;
    if (restoreLevel) {
      this.stopFade();
      this.level = this.targetLevel();
      this.applyLevel();
    }
  }

  /** The level the element settles at: silent while manually paused or muted. */
  private targetLevel(): number {
    if (!this.playing && !this.resumeAfterInterruption) {
      return 0;
    }
    const id = this.currentId;
    const gain = id ? (this.sourceOf(id)?.gain ?? 1) : 1;
    return this.levelForGain(gain);
  }

  levelForGain(gain: number): number {
    if (isAndroidPlatform) {
      return Math.min(1, gain);
    }
    if (this.muted) {
      return 0;
    }
    return (this.volume / MAX_VOLUME) * MAX_GAIN * gain;
  }

  /** Moves the level to whatever the current song and settings call for. */
  private retarget(): void {
    if (this.fade !== null) {
      this.startFade(this.targetLevel());
      return;
    }
    this.level = this.targetLevel();
    this.applyLevel();
  }

  private applyLevel(): void {
    this.engine.setVolume(this.level);
  }

  /** Moves the level to its target over a moment, rather than in one step. */
  private startFade(to: number, durationMs = FADE_MS, curve: AutomixFadeCurve = "smoothstep"): void {
    const from = this.level;
    if (from === to || durationMs <= 0 || !uiActive()) {
      this.stopFade();
      this.level = to;
      this.applyLevel();
      this.settleFade();
      return;
    }

    this.fade = {
      from,
      to,
      startedAt: performance.now(),
      durationMs,
      curve,
    };
    if (this.fadeFrame === null) {
      this.fadeFrame = requestAnimationFrame(this.stepFade);
    }
  }

  private readonly stepFade = (now: number): void => {
    this.fadeFrame = null;
    const fade = this.fade;
    if (!fade) {
      return;
    }

    const progress = Math.min((now - fade.startedAt) / fade.durationMs, 1);
    this.level = this.fadeLevel(fade, progress);
    this.applyLevel();

    if (progress < 1) {
      this.fadeFrame = requestAnimationFrame(this.stepFade);
      return;
    }

    this.fade = null;
    this.settleFade();
  };

  private sampleFadeLevel(): void {
    const fade = this.fade;
    if (!fade) return;
    const progress = Math.max(0, Math.min((performance.now() - fade.startedAt) / fade.durationMs, 1));
    this.level = this.fadeLevel(fade, progress);
    this.applyLevel();
    if (progress >= 1) this.stopFade();
  }

  private fadeLevel(fade: NonNullable<Player["fade"]>, progress: number): number {
    return fade.to < fade.from
      ? fade.to + (fade.from - fade.to) * automixFadeOutCurve(progress, fade.curve)
      : fade.from + (fade.to - fade.from) * automixCurve(progress, fade.curve);
  }

  /** The page went away, so a fade that is still running is finished here. */
  private readonly settleLevelIfHidden = (): void => {
    if (uiActive()) {
      if (this.playing) {
        this.emitProgress();
        this.startClock();
      }
      this.syncProgressClock();
      return;
    }
    this.cancelScheduledTransition(true);
    this.syncProgressClock();
    this.sampleListening();
    const to = this.fade?.to ?? this.targetLevel();
    this.stopFade();
    this.level = to;
    this.applyLevel();
    this.settleFade();
  };

  /** Lets go of a fade without stopping the element. */
  private stopFade(): void {
    this.fade = null;
    if (this.fadeFrame !== null) {
      window.cancelAnimationFrame(this.fadeFrame);
      this.fadeFrame = null;
    }
  }

  /** A pause is only complete once the fade has taken the sound away. */
  private settleFade(): void {
    if (!this.playing && !this.resumeAfterInterruption && this.engine.isPlaying) {
      this.engine.pause();
      this.emitProgress();
    }
    if (!this.playing && !this.resumeAfterInterruption) this.finishPauseRewind();
  }

  private finishPauseRewind(): void {
    if (this.pauseRewindPosition === null) return;
    const position = this.pauseRewindPosition;
    this.pauseRewindPosition = null;
    this.seek(position);
  }

  private followedPosition(now: number): number {
    const reported = this.engine.positionMs;
    if (reported !== this.reportedMs || !this.playing || !this.engine.isPlaying) {
      this.reportedMs = reported;
      this.reportedAt = now;
      return this.trimmedEnd?.trackId === this.currentId
        ? Math.min(reported, this.trimmedEnd.positionMs)
        : reported;
    }

    const lead = Math.min(now - this.reportedAt, CLOCK_LEAD_MS);
    const position = reported + Math.max(lead, 0);
    const duration = this.currentDurationMs;
    const followed = duration > 0 ? Math.min(position, duration) : position;
    return this.trimmedEnd?.trackId === this.currentId
      ? Math.min(followed, this.trimmedEnd.positionMs)
      : followed;
  }

  private startClock(): void {
    // Playback starts here, so the reading picked up next is measured from now.
    this.reportedMs = this.engine.positionMs;
    this.reportedAt = performance.now();
    this.resetListeningClock();
  }

  private syncProgressClock(): void {
    if (this.playing && this.currentId && uiActive() && this.progressListeners.size > 0) {
      if (this.progressFrame === null) this.progressFrame = requestAnimationFrame(this.stepProgress);
    } else if (this.progressFrame !== null) {
      window.cancelAnimationFrame(this.progressFrame);
      this.progressFrame = null;
    }
  }

  private readonly stepProgress = (): void => {
    this.progressFrame = null;
    if (!this.playing || !this.currentId || !uiActive()) return;
    if (this.maybeEndAtTrim()) return;
    this.notifyProgress();
    this.syncProgressClock();
  };

  private emitChange(change: PlayerChange = "state"): void {
    this.syncProgressClock();
    const snapshot = this.snapshot();
    for (const listener of this.changeListeners) {
      listener(snapshot, change);
    }
  }

  private emitProgress(): void {
    this.sampleListening();
    this.notifyProgress();
  }

  private notifyProgress(): void {
    const duration = this.currentDurationMs;
    const position = this.positionMs;
    for (const listener of this.progressListeners) {
      listener(position, duration);
    }
  }
}

/** Quick off the mark, gentle into the finish, which suits a volume step. */
export function easeOutCubic(t: number): number {
  return 1 - (1 - t) ** 3;
}
