import type {
  AnalyticsEvent,
  AnalyticsEventKind,
  Collection,
  PlayReason,
  PlayRecord,
  Settings,
  Track,
  TrackSnapshot,
} from "../types";
import { mediaTypeOf } from "./audiobook-identification";
import * as ipc from "./ipc";
import type { Player, PlayerSnapshot } from "./player";

export { mediaTypeOf } from "./audiobook-identification";

/** What the capture needs from the app, handed over at mount. */
export interface AnalyticsContext {
  player: Player;
  trackById(id: string | null): Track | undefined;
  collectionById(id: string): Collection | undefined;
  /** Whether the user has the record switched on. */
  enabled(): boolean;
  settings?(): Settings;
  /** False while another playback backend writes listening history. */
  ownsPlayback?(): boolean;
}

/** A listen that is still running. */
interface ListenDraft {
  listenId: string;
  trackId: string;
  /** Epoch milliseconds. */
  startedAt: number;
  /** Wall-clock milliseconds actually heard, which is not the playhead. */
  msPlayed: number;
  /** Set when the song ran to its end, which is what makes it a stream. */
  ended: boolean;
  sourceId: string | null;
  sourceName: string | null;
  sourceKind: string | null;
  shuffle: boolean;
  repeat: string | null;
}

/** What `recordEvent` can be told beyond the kind. */
export interface EventOptions {
  trackIds?: string[];
  playlistId?: string | null;
  value?: string | null;
}

/** How long a burst of writes is left to settle before they are sent. */
const FLUSH_DELAY_MS = 2_000;

/** How often a listen still running is written down, so a crash costs little. */
const CHECKPOINT_MS = 30_000;

/** Below this, nothing was really heard and no record is worth keeping. */
const MIN_LISTEN_MS = 1_000;

/** Selections larger than this are recorded as one summary row, not one each. */
const BULK_EVENT_LIMIT = 100;

let context: AnalyticsContext | null = null;
let draft: ListenDraft | null = null;
let queued: PlayRecord[] = [];
let lastId: string | null = null;
let lastCursor: number | null = null;
let lastQueueRevision: number | null = null;
let flushTimer: number | null = null;
let checkpointTimer: number | null = null;
let counter = 0;
let playbackOwned = true;
let suspended = false;
const pendingWrites = new Set<Promise<void>>();
let failedWrites: (() => Promise<void>)[] = [];

function trackWrite(write: Promise<void>): Promise<void> {
  pendingWrites.add(write);
  void write.then(() => pendingWrites.delete(write), () => pendingWrites.delete(write));
  return write;
}

function retryableWrite(write: () => Promise<void>): Promise<void> {
  return trackWrite(write().catch(() => { failedWrites.push(write); }));
}

/** Starts following the player. Does nothing if it is already following one. */
export function mountAnalytics(next: AnalyticsContext): void {
  if (context) {
    return;
  }
  context = next;
  playbackOwned = next.ownsPlayback?.() !== false;
  next.player.onChange(handleChange);
  next.player.onListening(handleProgress);
  lastId = next.player.currentId;
  // A window that is going away may never see another change event.
  window.addEventListener("pagehide", () => void flushAnalytics());
}

/** Snapshots the library, so a song that is deleted later still has a name. */
export function rememberTracks(tracks: Track[]): Promise<void> {
  if (suspended || !context?.enabled() || tracks.length === 0) {
    return Promise.resolve();
  }
  const snapshots = tracks.map(snapshotOf);
  return retryableWrite(() => ipc.rememberTracks(snapshots));
}

/** Records a signal that is not a play: a like, a playlist edit, and so on. */
export function recordEvent(kind: AnalyticsEventKind, options: EventOptions = {}): void {
  if (suspended || !context?.enabled()) {
    return;
  }

  const { trackIds = [], playlistId = null, value = null } = options;
  const at = now();
  // A handful of songs get a row each; a bulk edit gets one row that says so.
  const events: AnalyticsEvent[] =
    trackIds.length === 0 || trackIds.length > BULK_EVENT_LIMIT
      ? [{ at, kind, trackId: null, playlistId, value }]
      : trackIds.map((trackId) => ({ at, kind, trackId, playlistId, value }));

  void retryableWrite(() => ipc.recordAnalyticsEvents(events));
}

/** The current song ran to its end, so its listen is finished. */
export function noteTrackEnded(): void {
  if (!ownsPlayback()) {
    return;
  }
  context?.player.sampleListening();
  if (!draft) {
    return;
  }
  draft.ended = true;
  close("ended");
}

/** The current song could not be played. */
export function notePlaybackError(): void {
  if (!ownsPlayback()) {
    return;
  }
  context?.player.sampleListening();
  close("error");
}

export function forgetCaptured(): void {
  draft = null;
  queued = [];
  failedWrites = [];
  stopCheckpoint();
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
}

/** Stops WebKit listen capture before native playback starts its own records. */
export function handoffPlaybackToNative(): void {
  if (!playbackOwned) {
    return;
  }
  context?.player.sampleListening();
  close("stopped");
  playbackOwned = false;
  lastId = context?.player.currentId ?? null;
}

/** Starts a new WebKit listen after native playback releases the queue. */
export function reclaimPlaybackOwnership(): void {
  if (playbackOwned) {
    return;
  }
  playbackOwned = true;
  lastId = null;
}

export async function prepareAnalyticsTransfer(): Promise<void> {
  context?.player.sampleListening();
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  await Promise.all([...pendingWrites]);
  const batch = queued;
  queued = [];
  const retry = failedWrites;
  failedWrites = [];
  for (let index = 0; index < retry.length; index += 1) {
    try {
      await retry[index]();
    } catch (error) {
      failedWrites = [...retry.slice(index), ...failedWrites];
      queued = [...batch, ...queued];
      throw error;
    }
  }
  for (let index = 0; index < batch.length; index += 1) {
    try {
      await ipc.recordPlay(batch[index]);
    } catch (error) {
      queued = [...batch.slice(index), ...queued];
      scheduleFlush();
      throw error;
    }
  }
  await checkpoint(true);
}

export function suspendAnalytics(value: boolean): void {
  suspended = value;
  if (value) {
    stopCheckpoint();
    if (flushTimer !== null) window.clearTimeout(flushTimer);
    flushTimer = null;
  } else if (context) {
    handleChange(context.player.snapshot());
    if (queued.length > 0) scheduleFlush();
  }
}

/** Writes everything outstanding. Awaited before the window is allowed to go. */
export async function flushAnalytics(): Promise<void> {
  if (suspended) return;
  if (context?.enabled() && ownsPlayback()) {
    context.player.sampleListening();
    // Whatever was still running is written as it stands.
    close("stopped");
  } else {
    draft = null;
  }
  stopCheckpoint();
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }

  const batch = queued;
  queued = [];
  await Promise.all([...pendingWrites]);
  await writeBatch(batch);
}

function handleChange(snapshot: PlayerSnapshot): void {
  if (suspended) return;
  const changedOccurrence = lastQueueRevision !== null && snapshot.queueRevision === lastQueueRevision &&
    snapshot.cursor !== lastCursor;
  lastCursor = snapshot.cursor;
  lastQueueRevision = snapshot.queueRevision;
  if (!ownsPlayback()) {
    lastId = snapshot.currentId;
    return;
  }
  if (snapshot.currentId !== lastId || changedOccurrence) {
    close("skipped");
    lastId = snapshot.currentId;
  }

  if (snapshot.playing && snapshot.currentId && context?.enabled()) {
    if (!draft) {
      open(snapshot);
    } else if (checkpointTimer === null) {
      startCheckpoint();
    }
  } else if (!snapshot.playing && checkpointTimer !== null) {
    stopCheckpoint();
    if (draft && draft.msPlayed >= MIN_LISTEN_MS) {
      void trackWrite(checkpoint());
    }
  }
}

function handleProgress(elapsedMs: number): void {
  if (suspended) return;
  if (!draft) {
    return;
  }
  if (!ownsPlayback()) {
    return;
  }
  if (!context?.enabled()) {
    // Switched off mid-song: the open listen is dropped, not written.
    draft = null;
    stopCheckpoint();
    scheduleFlush();
    return;
  }
  draft.msPlayed += elapsedMs;
}

function open(snapshot: PlayerSnapshot): void {
  if (!ownsPlayback()) {
    return;
  }
  const track = context?.trackById(snapshot.currentId);
  if (!track) {
    return;
  }

  const at = now();
  draft = {
    listenId: nextListenId(),
    trackId: track.id,
    startedAt: at,
    msPlayed: 0,
    ended: false,
    sourceId: snapshot.sourceId,
    sourceName: snapshot.sourceName || null,
    sourceKind: sourceKind(snapshot.sourceId),
    shuffle: snapshot.shuffle,
    repeat: snapshot.repeat,
  };
  startCheckpoint();
}

/** Ends the open listen, keeping it only if something was actually heard. */
function close(fallback: PlayReason): void {
  const current = draft;
  draft = null;
  stopCheckpoint();
  if (!current) {
    return;
  }
  if (!current.ended && current.msPlayed < MIN_LISTEN_MS) {
    // A mis-tap or a click-through: nothing was heard, so there is no listen.
    return;
  }
  if (!context?.enabled()) {
    return;
  }

  queued.push(toRecord(current, current.ended, current.ended ? "ended" : fallback));
  scheduleFlush();
}

function toRecord(current: ListenDraft, ended: boolean, reason: PlayReason): PlayRecord {
  return {
    listenId: current.listenId,
    trackId: current.trackId,
    startedAt: current.startedAt,
    endedAt: reason === "open" ? null : now(),
    msPlayed: Math.round(current.msPlayed),
    durationMs: durationOf(current.trackId),
    completed: ended,
    reason,
    sourceId: current.sourceId,
    sourceName: current.sourceName,
    sourceKind: current.sourceKind,
    shuffle: current.shuffle,
    repeat: current.repeat,
  };
}

function startCheckpoint(): void {
  stopCheckpoint();
  checkpointTimer = window.setInterval(() => void trackWrite(checkpoint()), CHECKPOINT_MS);
}

function stopCheckpoint(): void {
  if (checkpointTimer !== null) {
    window.clearInterval(checkpointTimer);
    checkpointTimer = null;
  }
}

/** Writes the listen in progress as it stands, so a crash loses little of it. */
async function checkpoint(strict = false): Promise<void> {
  if (!ownsPlayback()) {
    return;
  }
  context?.player.sampleListening();
  const current = draft;
  if (!current || !context?.enabled()) {
    return;
  }
  try {
    await ipc.recordPlay(toRecord(current, false, "open"));
  } catch (error) {
    if (strict) throw error;
    // Best effort; the next checkpoint tries again.
  }
}

function scheduleFlush(): void {
  if (suspended || flushTimer !== null) {
    return;
  }
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    const batch = queued;
    queued = [];
    void trackWrite(writeBatch(batch));
  }, FLUSH_DELAY_MS);
}

async function writeBatch(batch: PlayRecord[]): Promise<void> {
  for (let index = 0; index < batch.length; index += 1) {
    try {
      await ipc.recordPlay(batch[index]);
    } catch {
      queued = [...batch.slice(index), ...queued];
      scheduleFlush();
      break;
    }
  }
}

function sourceKind(sourceId: string | null): string | null {
  if (!sourceId || !context) {
    return null;
  }
  return context.collectionById(sourceId)?.kind ?? null;
}

function durationOf(trackId: string): number {
  return context?.trackById(trackId)?.durationMs ?? 0;
}

function ownsPlayback(): boolean {
  return playbackOwned && context?.ownsPlayback?.() !== false;
}

function snapshotOf(track: Track): TrackSnapshot {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    albumArtist: track.albumArtist,
    genre: track.genre,
    year: track.year,
    durationMs: track.durationMs,
    mediaType: mediaTypeOf(track, context?.settings?.()),
    codec: track.codec,
  };
}

function nextListenId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  counter += 1;
  return `${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function now(): number {
  return Date.now();
}
